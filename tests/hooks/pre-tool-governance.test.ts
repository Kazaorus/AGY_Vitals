import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluatePreToolGovernance,
  readGovernanceStrictPrefSync,
  scanPowerShellCommand,
} from "../../src/hooks/pre-tool-governance";
import {
  ACTIVE_RULES_FILENAME,
  MAX_DENY_REASON_CHARS,
  UI_PREFS_FILENAME,
} from "../../src/shared/constants";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRunCommandPayload(
  cmd: string,
  cmdKey: "CommandLine" | "commandLine" | "command" = "CommandLine",
  toolName = "run_command",
): Record<string, unknown> {
  return {
    hookEventName: "PreToolUse",
    stepIdx: 1,
    toolCall: {
      id: "toolu_test_01",
      name: toolName,
      args: {
        [cmdKey]: cmd,
        WaitMsBeforeAsync: 5000,
      },
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("scanPowerShellCommand lexical boundaries", () => {
  it("strips single-quoted strings with escaped '' and double-quoted strings with backtick escapes", () => {
    const scan = scanPowerShellCommand(
      `Write-Host 'Start-Process ''escaped'' # agy-vitals:allow' "cmd /c \`"start\`" # agy-vitals:allow"`,
    );
    expect(scan.stripped).toBe(`Write-Host '' ""`);
    expect(scan.comments).toEqual([]);
    expect(scan.hasAllowMarker).toBe(false);
    expect(scan.isMultiLine).toBe(false);
    expect(scan.hasHereString).toBe(false);
  });

  it("extracts real unquoted line and block comments and detects allow marker", () => {
    const lineScan = scanPowerShellCommand("Start-Process node.exe # agy-vitals:allow intentional");
    expect(lineScan.hasAllowMarker).toBe(true);
    expect(lineScan.comments).toEqual(["# agy-vitals:allow intentional"]);
    expect(lineScan.stripped).toBe("Start-Process node.exe ");

    const blockScan = scanPowerShellCommand("Start-Process node.exe <# agy-vitals:allow #>");
    expect(blockScan.hasAllowMarker).toBe(true);
    expect(blockScan.comments).toEqual(["<# agy-vitals:allow #>"]);
  });

  it("treats here-strings as multi-line opaque blocks", () => {
    const cmd = '$body = @"\nStart-Process foo.exe\n# agy-vitals:allow\n"@\nWrite-Output $body';
    const scan = scanPowerShellCommand(cmd);
    expect(scan.hasHereString).toBe(true);
    expect(scan.isMultiLine).toBe(true);
    expect(scan.hasAllowMarker).toBe(false);
    expect(scan.stripped).not.toContain("Start-Process");
  });

  it("does not treat # inside bareword tokens or backtick-escaped # as comments", () => {
    const bareScan = scanPowerShellCommand("Start-Process node.exe#agy-vitals:allow");
    expect(bareScan.hasAllowMarker).toBe(false);

    const escapedScan = scanPowerShellCommand("Start-Process node.exe `# agy-vitals:allow");
    expect(escapedScan.hasAllowMarker).toBe(false);
  });
});

describe("Group 1: D-01 single-line Python whitelist safe hardening", () => {
  it.each([
    ["python script.py", "CommandLine"],
    ["python3 -m http.server 8000", "CommandLine"],
    ["py -m unittest", "commandLine"],
    ["pytest tests/", "command"],
    [".\\.venv\\Scripts\\python.exe app.py", "CommandLine"],
    ['"C:\\Python312\\python.exe" train.py --epochs 3', "CommandLine"],
  ] as const)("rewrites safe single-line Python command %s preserving key %s", (cmd, cmdKey) => {
    const outcome = evaluatePreToolGovernance(makeRunCommandPayload(cmd, cmdKey));
    expect(outcome.decision).toBe("rewritten");
    expect(outcome.matchedRule).toBe("python_unbuffered");
    expect(outcome.overwrittenKey).toBe(cmdKey);
    expect(outcome.stdoutObj).toEqual({
      decision: "allow",
      overwrite: {
        [cmdKey]: `$env:PYTHONUNBUFFERED='1'; ${cmd}`,
      },
    });
  });

  it("does not rewrite multi-line Python scripts or here-strings", () => {
    const multiLine = evaluatePreToolGovernance(makeRunCommandPayload("python a.py\npython b.py"));
    expect(multiLine.decision).toBe("allow");
    expect(multiLine.stdoutObj.overwrite).toBeUndefined();

    const hereString = evaluatePreToolGovernance(
      makeRunCommandPayload("python - << '@'\nprint(1)\n'@"),
    );
    expect(hereString.decision).toBe("allow");
    expect(hereString.stdoutObj.overwrite).toBeUndefined();
  });

  it.each([
    "python a.py | Tee-Object out.log",
    "python a.py > out.txt",
    "cd app; python a.py",
    "python -u script.py",
    "$env:PYTHONUNBUFFERED='1'; python script.py",
    "PYTHONUNBUFFERED=1 python script.py",
    "python --version",
    "python -V",
    "pytest --help",
    "pytest -h",
    "python script.py # inline comment",
    "python $(Get-Item app.py)",
  ])("allows %s without overwrite", (cmd) => {
    const outcome = evaluatePreToolGovernance(makeRunCommandPayload(cmd));
    expect(outcome.decision).toBe("allow");
    expect(outcome.stdoutObj).toEqual({ decision: "allow" });
  });
});

describe("Group 2: D-02 high-confidence handle-leak deny and D-04 English guidance", () => {
  it.each([
    ["Start-Process node.exe", "start_process_detached"],
    ["Start-Process -NoNewWindow python.exe", "start_process_detached"],
    ["saps notepad.exe", "start_process_detached"],
    ["start calc.exe", "start_process_detached"],
    ["$p = Start-Process worker.exe -PassThru", "start_process_detached"],
    ["Start-Process app.exe -RedirectStandardOutput a.log", "start_process_detached"],
    ["Start-Process app.exe -RedirectStandardError b.log", "start_process_detached"],
    ["cmd /c start foo.exe", "cmd_c_start"],
    ['cmd.exe /c "start /b worker.exe"', "cmd_c_start"],
    ["cmd /k 'start helper.exe'", "cmd_c_start"],
    ['[System.Diagnostics.Process]::Start("foo.exe")', "dotnet_detached_start"],
    ['[Diagnostics.Process]::Start("foo.exe")', "dotnet_detached_start"],
    ["wscript.exe job.vbs", "wscript_detached"],
    ["wscript job.vbs", "wscript_detached"],
  ] as const)("hard denies %s as %s with concise English D-04 guidance", (cmd, expectedRule) => {
    const outcome = evaluatePreToolGovernance(makeRunCommandPayload(cmd));
    expect(outcome.decision).toBe("deny");
    expect(outcome.matchedRule).toBe(expectedRule);
    expect(outcome.stdoutObj.decision).toBe("deny");
    const reason = outcome.stdoutObj.reason ?? "";
    expect(reason.length).toBeGreaterThan(40);
    expect(reason.length).toBeLessThan(MAX_DENY_REASON_CHARS);
    expect(reason).toContain("Fix:");
    expect(reason).toContain("# agy-vitals:allow");
  });

  it.each([
    "Start-Process -Wait -FilePath node.exe",
    "Start-Process app.exe -RedirectStandardOutput a.log -RedirectStandardError b.log",
    '[System.Diagnostics.Process]::Start("foo.exe").WaitForExit()',
    "cscript.exe //NoLogo job.vbs",
    "npm start",
    "pnpm start",
    "yarn start",
    "docker start app",
    "git start",
    "service.start()",
    ".start",
    "cmd /c echo hello",
    'cmd /c "echo start"',
    'git commit -m "fix Start-Process and cmd /c start"',
    "Select-String 'Start-Process' src/a.ts",
    "ssh user@host",
    "git status",
  ])("allows compliant or non-matching command: %s", (cmd) => {
    const outcome = evaluatePreToolGovernance(makeRunCommandPayload(cmd));
    expect(outcome.decision).toBe("allow");
    expect(outcome.stdoutObj).toEqual({ decision: "allow" });
  });

  it("isolates cmd /c echo from sibling quoted cmd /c start in compound commands", () => {
    const outcome = evaluatePreToolGovernance(
      makeRunCommandPayload('cmd /c "echo ok"; echo "cmd /c start"'),
    );
    expect(outcome.decision).toBe("allow");
    expect(outcome.stdoutObj).toEqual({ decision: "allow" });
  });
});

describe("Group 3: D-03 dual-channel escape hatch and anti-bypass", () => {
  it("allows and records bypassed when real trailing # agy-vitals:allow comment is present", () => {
    const outcome = evaluatePreToolGovernance(
      makeRunCommandPayload("Start-Process node.exe # agy-vitals:allow"),
    );
    expect(outcome.decision).toBe("bypassed");
    expect(outcome.matchedRule).toBe("start_process_detached");
    expect(outcome.stdoutObj).toEqual({ decision: "allow" });
  });

  it("allows and records bypassed when block comment <# agy-vitals:allow #> is present", () => {
    const outcome = evaluatePreToolGovernance(
      makeRunCommandPayload("cmd /c start foo.exe <# agy-vitals:allow #>"),
    );
    expect(outcome.decision).toBe("bypassed");
    expect(outcome.matchedRule).toBe("cmd_c_start");
    expect(outcome.stdoutObj).toEqual({ decision: "allow" });
  });

  it("never allows forged # agy-vitals:allow inside double or single quotes", () => {
    const doubleQuoted = evaluatePreToolGovernance(
      makeRunCommandPayload('Start-Process node.exe -ArgumentList "# agy-vitals:allow"'),
    );
    expect(doubleQuoted.decision).toBe("deny");
    expect(doubleQuoted.stdoutObj.decision).toBe("deny");

    const singleQuoted = evaluatePreToolGovernance(
      makeRunCommandPayload("Start-Process node.exe -ArgumentList 'foo''# agy-vitals:allow'"),
    );
    expect(singleQuoted.decision).toBe("deny");
    expect(singleQuoted.stdoutObj.decision).toBe("deny");

    const backtickEscaped = evaluatePreToolGovernance(
      makeRunCommandPayload('Start-Process node.exe -ArgumentList "foo`"# agy-vitals:allow"'),
    );
    expect(backtickEscaped.decision).toBe("deny");
    expect(backtickEscaped.stdoutObj.decision).toBe("deny");
  });

  it("reads ui-prefs.json only when high-risk rule matches and respects governanceStrictPreToolUse=false", () => {
    const pluginDataDir = makeTempDir("agy-vitals-pretool-prefs-");
    const prefsPath = path.join(pluginDataDir, UI_PREFS_FILENAME);
    fs.writeFileSync(
      prefsPath,
      JSON.stringify({ schemaVersion: 1, governanceStrictPreToolUse: false }),
      "utf8",
    );

    const readSpy = vi.spyOn(fs, "readFileSync");

    // Normal command does zero disk I/O
    const safeOutcome = evaluatePreToolGovernance(
      makeRunCommandPayload("git status"),
      pluginDataDir,
    );
    expect(safeOutcome.decision).toBe("allow");
    expect(readSpy).not.toHaveBeenCalled();

    // High-risk command reads ui-prefs.json and downgrades to bypassed
    const bypassedOutcome = evaluatePreToolGovernance(
      makeRunCommandPayload("Start-Process node.exe"),
      pluginDataDir,
    );
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(bypassedOutcome.decision).toBe("bypassed");
    expect(bypassedOutcome.matchedRule).toBe("start_process_detached");
    expect(bypassedOutcome.stdoutObj).toEqual({ decision: "allow" });
  });

  it("fail-safes readGovernanceStrictPrefSync to true when file is missing, corrupt, or field omitted", () => {
    const pluginDataDir = makeTempDir("agy-vitals-pretool-failsafe-");
    expect(readGovernanceStrictPrefSync("")).toBe(true);
    expect(readGovernanceStrictPrefSync(pluginDataDir)).toBe(true);

    const prefsPath = path.join(pluginDataDir, UI_PREFS_FILENAME);
    fs.writeFileSync(prefsPath, "{corrupt json", "utf8");
    expect(readGovernanceStrictPrefSync(pluginDataDir)).toBe(true);

    fs.writeFileSync(prefsPath, JSON.stringify({ schemaVersion: 1 }), "utf8");
    expect(readGovernanceStrictPrefSync(pluginDataDir)).toBe(true);
    expect(
      evaluatePreToolGovernance(makeRunCommandPayload("Start-Process node.exe"), pluginDataDir)
        .decision,
    ).toBe("deny");
  });
});

describe("Group 4: non-run_command passthrough and fail-open behavior", () => {
  it("allows non-run_command tools immediately without scanning", () => {
    const outcome = evaluatePreToolGovernance(
      makeRunCommandPayload("Start-Process node.exe", "CommandLine", "read_file"),
    );
    expect(outcome.decision).toBe("allow");
    expect(outcome.stdoutObj).toEqual({ decision: "allow" });
  });

  it("fails open cleanly on null, empty, or malformed payloads without throwing", () => {
    expect(evaluatePreToolGovernance(null)).toEqual({
      stdoutObj: { decision: "allow" },
      decision: "allow",
    });
    expect(evaluatePreToolGovernance({})).toEqual({
      stdoutObj: { decision: "allow" },
      decision: "allow",
    });
    expect(
      evaluatePreToolGovernance({
        hookEventName: "PreToolUse",
        toolCall: { name: "run_command", args: { CommandLine: "   " } },
      }),
    ).toEqual({
      stdoutObj: { decision: "allow" },
      decision: "allow",
    });
    // Runtime malformed payload check
    expect(
      evaluatePreToolGovernance("not-an-object" as unknown as Record<string, unknown>),
    ).toEqual({
      stdoutObj: { decision: "allow" },
      decision: "allow",
    });
  });
});

describe("Group 5: Phase 10 tiered active-rules.json governance, matchers, exemptions, and fail-open", () => {
  function writeActiveRules(pluginDataDir: string, payload: unknown): string {
    const filePath = path.join(pluginDataDir, ACTIVE_RULES_FILENAME);
    fs.writeFileSync(
      filePath,
      typeof payload === "string" ? payload : JSON.stringify(payload),
      "utf8",
    );
    return filePath;
  }

  it("enforces D-01 five-tier precedence: builtin 4 > custom deny > python_unbuffered > custom warn > allow", () => {
    const pluginDataDir = makeTempDir("agy-vitals-pretool-tiers-");
    writeActiveRules(pluginDataDir, {
      v: 1,
      d: [
        {
          i: "custom-pack/block-start",
          k: 0,
          p: "start-process",
          m: "Custom start-process block",
        },
        {
          i: "custom-pack/block-py",
          k: 0,
          p: "python",
          m: "Block direct python invocation",
        },
      ],
      w: [
        {
          i: "warn-pack/warn-py3",
          k: 0,
          p: "python3",
          m: "Observe python3 invocation",
        },
        {
          i: "warn-pack/warn-npm",
          k: 0,
          p: "npm",
          m: "Observe npm invocation",
        },
      ],
    });

    // Built-in tier 1 wins over custom deny on the same command
    const builtInWins = evaluatePreToolGovernance(
      makeRunCommandPayload("Start-Process node.exe"),
      pluginDataDir,
    );
    expect(builtInWins.decision).toBe("deny");
    expect(builtInWins.matchedRule).toBe("start_process_detached");

    // Custom deny (tier 2) wins over python_unbuffered (tier 3)
    const customDenyOverPython = evaluatePreToolGovernance(
      makeRunCommandPayload("python script.py"),
      pluginDataDir,
    );
    expect(customDenyOverPython.decision).toBe("deny");
    expect(customDenyOverPython.matchedRule).toBe("custom-pack/block-py");
    expect(customDenyOverPython.stdoutObj.decision).toBe("deny");
    expect(customDenyOverPython.stdoutObj.overwrite).toBeUndefined();

    // python_unbuffered (tier 3) wins over custom warn (tier 4)
    const pythonOverCustomWarn = evaluatePreToolGovernance(
      makeRunCommandPayload("python3 -m http.server 8000"),
      pluginDataDir,
    );
    expect(pythonOverCustomWarn.decision).toBe("rewritten");
    expect(pythonOverCustomWarn.matchedRule).toBe("python_unbuffered");

    // Custom warn (tier 4) fires when higher tiers do not match
    const customWarn = evaluatePreToolGovernance(
      makeRunCommandPayload("npm install"),
      pluginDataDir,
    );
    expect(customWarn.decision).toBe("warn");
    expect(customWarn.matchedRule).toBe("warn-pack/warn-npm");
    expect(customWarn.stdoutObj).toEqual({ decision: "allow" });
  });

  it("evaluates commandPrefix (token boundary + call prefixes), substring, regex, and exemptions on unquoted statements", () => {
    const pluginDataDir = makeTempDir("agy-vitals-pretool-matchers-");
    writeActiveRules(pluginDataDir, {
      v: 1,
      d: [
        {
          i: "cli/pip-prefix",
          k: 0,
          p: "pip",
          m: "Use uv instead of pip",
          e: [[0, "--dry-run"]],
        },
        {
          i: "sql/drop-table",
          k: 1,
          p: "DROP TABLE",
          m: "Avoid unguarded DROP TABLE",
        },
        {
          i: "fs/rm-rf-regex",
          k: 2,
          p: "^rm\\s+-rf\\b",
          f: "i",
          m: "Avoid recursive rm -rf",
          e: [[1, "(?:^|\\s)-Wait\\b", "i"]],
        },
      ],
      w: [],
    });

    // k=0 commandPrefix strips &, ., $var = and respects token boundary
    expect(
      evaluatePreToolGovernance(makeRunCommandPayload("pipx install ruff"), pluginDataDir).decision,
    ).toBe("allow");
    expect(
      evaluatePreToolGovernance(
        makeRunCommandPayload("$out = & PIP install requests"),
        pluginDataDir,
      ),
    ).toMatchObject({
      decision: "deny",
      matchedRule: "cli/pip-prefix",
    });

    // Exemption [0, "--dry-run"] skips matching rule
    expect(
      evaluatePreToolGovernance(makeRunCommandPayload("pip install foo --dry-run"), pluginDataDir)
        .decision,
    ).toBe("allow");

    // k=1 substring ignores quoted strings and matches case-insensitively on stripped code
    expect(
      evaluatePreToolGovernance(
        makeRunCommandPayload('git commit -m "DROP TABLE docs"'),
        pluginDataDir,
      ).decision,
    ).toBe("allow");
    expect(
      evaluatePreToolGovernance(makeRunCommandPayload("psql drop table users"), pluginDataDir),
    ).toMatchObject({
      decision: "deny",
      matchedRule: "sql/drop-table",
    });

    // k=2 regex ignores quoted strings and honors [1, regex, flags] exemptions
    expect(
      evaluatePreToolGovernance(makeRunCommandPayload('echo "rm -rf /tmp"'), pluginDataDir)
        .decision,
    ).toBe("allow");
    expect(
      evaluatePreToolGovernance(makeRunCommandPayload("RM -rf /tmp/cache"), pluginDataDir),
    ).toMatchObject({
      decision: "deny",
      matchedRule: "fs/rm-rf-regex",
    });
    expect(
      evaluatePreToolGovernance(makeRunCommandPayload("rm -rf /tmp/cache -wait"), pluginDataDir)
        .decision,
    ).toBe("allow");
  });

  it("enforces D-03 dual-channel escape hatch on custom deny and keeps custom warn non-blocking regardless of strict mode", () => {
    const pluginDataDir = makeTempDir("agy-vitals-pretool-escape-");
    writeActiveRules(pluginDataDir, {
      v: 1,
      d: [
        {
          i: "sec/no-curl-pipe",
          k: 1,
          p: "curl",
          m: "Check curl execution",
        },
      ],
      w: [
        {
          i: "obs/npm-warn",
          k: 0,
          p: "npm",
          m: "Watch npm scripts",
        },
      ],
    });

    const denied = evaluatePreToolGovernance(
      makeRunCommandPayload("curl https://example.com"),
      pluginDataDir,
    );
    expect(denied.decision).toBe("deny");
    expect(denied.matchedRule).toBe("sec/no-curl-pipe");
    expect(denied.stdoutObj.decision).toBe("deny");
    expect(denied.stdoutObj.reason).toContain("[sec/no-curl-pipe]");
    expect(denied.stdoutObj.reason).toContain("# agy-vitals:allow");
    expect((denied.stdoutObj.reason ?? "").length).toBeLessThan(MAX_DENY_REASON_CHARS);

    const bypassedMarker = evaluatePreToolGovernance(
      makeRunCommandPayload("curl https://example.com # agy-vitals:allow"),
      pluginDataDir,
    );
    expect(bypassedMarker).toEqual({
      stdoutObj: { decision: "allow" },
      decision: "bypassed",
      matchedRule: "sec/no-curl-pipe",
    });

    const bypassedBlock = evaluatePreToolGovernance(
      makeRunCommandPayload("curl https://example.com <# agy-vitals:allow #>"),
      pluginDataDir,
    );
    expect(bypassedBlock.decision).toBe("bypassed");
    expect(bypassedBlock.matchedRule).toBe("sec/no-curl-pipe");

    // Disable strict governance in ui-prefs.json
    fs.writeFileSync(
      path.join(pluginDataDir, UI_PREFS_FILENAME),
      JSON.stringify({ schemaVersion: 1, governanceStrictPreToolUse: false }),
      "utf8",
    );

    const bypassedStrictOff = evaluatePreToolGovernance(
      makeRunCommandPayload("curl https://example.com"),
      pluginDataDir,
    );
    expect(bypassedStrictOff).toEqual({
      stdoutObj: { decision: "allow" },
      decision: "bypassed",
      matchedRule: "sec/no-curl-pipe",
    });

    // Warn remains non-blocking decision: "warn" even when governanceStrictPreToolUse is false
    const warnStrictOff = evaluatePreToolGovernance(
      makeRunCommandPayload("npm test"),
      pluginDataDir,
    );
    expect(warnStrictOff).toEqual({
      stdoutObj: { decision: "allow" },
      decision: "warn",
      matchedRule: "obs/npm-warn",
    });
  });

  it("fails open on missing, empty, oversized (>256KB), malformed, bad schema, overlong pattern, invalid regex, and caps at 200 rules", () => {
    const missingDir = makeTempDir("agy-vitals-pretool-missing-");
    const readSpy = vi.spyOn(fs, "readFileSync");
    expect(evaluatePreToolGovernance(makeRunCommandPayload("echo ok"), missingDir).decision).toBe(
      "allow",
    );
    expect(readSpy).not.toHaveBeenCalled();

    const failOpenCases: Array<{ label: string; content: unknown; cmd: string }> = [
      { label: "empty file", content: "", cmd: "echo ok" },
      { label: "corrupt json", content: "{bad", cmd: "echo ok" },
      {
        label: "wrong version",
        content: { v: 2, d: [{ i: "a/b", k: 0, p: "echo", m: "x" }], w: [] },
        cmd: "echo ok",
      },
      { label: "non-array buckets", content: { v: 1, d: "bad", w: null }, cmd: "echo ok" },
      {
        label: "oversized >256KB",
        content: JSON.stringify({
          v: 1,
          d: [{ i: "a/b", k: 0, p: "echo", m: "x".repeat(270_000) }],
          w: [],
        }),
        cmd: "echo ok",
      },
      {
        label: "pattern > 256 chars + invalid regex + invalid flags",
        content: {
          v: 1,
          d: [
            { i: "a/long", k: 1, p: "x".repeat(257), m: "too long" },
            { i: "a/badre", k: 2, p: "[unclosed", m: "bad re" },
            { i: "a/badflag", k: 2, p: "^echo\\b", f: "g", m: "bad flag" },
          ],
          w: [],
        },
        cmd: "echo ok",
      },
    ];

    for (const tc of failOpenCases) {
      const dir = makeTempDir("agy-vitals-pretool-fo-");
      writeActiveRules(dir, tc.content);
      const outcome = evaluatePreToolGovernance(makeRunCommandPayload(tc.cmd), dir);
      expect(outcome, tc.label).toEqual({
        stdoutObj: { decision: "allow" },
        decision: "allow",
      });
    }

    // 200-rule cap ordering edge: 150 d + 60 w = 210 rules; index 49 in w (199th overall) fires, index 50+ (201st+) is truncated
    const capDir = makeTempDir("agy-vitals-pretool-cap-");
    const dRules = Array.from({ length: 150 }, (_, idx) => ({
      i: `p/d-${idx}`,
      k: 0,
      p: `never-cmd-${idx}`,
      m: `deny ${idx}`,
    }));
    const wRules = Array.from({ length: 60 }, (_, idx) => ({
      i: `p/w-${idx}`,
      k: 0,
      p: `warn-cmd-${idx}`,
      m: `warn ${idx}`,
    }));
    writeActiveRules(capDir, { v: 1, d: dRules, w: wRules });

    const withinCap = evaluatePreToolGovernance(
      makeRunCommandPayload("warn-cmd-49 --flag"),
      capDir,
    );
    expect(withinCap.decision).toBe("warn");
    expect(withinCap.matchedRule).toBe("p/w-49");

    const beyondCap = evaluatePreToolGovernance(
      makeRunCommandPayload("warn-cmd-50 --flag"),
      capDir,
    );
    expect(beyondCap.decision).toBe("allow");
  });
});
