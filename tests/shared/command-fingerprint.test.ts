import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inferGovernanceRuleIds, normalizeCommandFingerprint } from "../../src/shared/index";

describe("normalizeCommandFingerprint (D-07)", () => {
  it("normalizes empty, whitespace, and undefined inputs deterministically without throwing", () => {
    for (const raw of [undefined, "", "   ", "\t\r\n", "\u001b[32m   \u001b[0m"]) {
      expect(normalizeCommandFingerprint(raw)).toEqual({
        fingerprint: "<EMPTY>",
        executable: "",
        sampleCommandRedacted: "",
      });
    }
  });

  it("strips ANSI control codes and redacts OS usernames, URL credentials, and Bearer tokens", () => {
    const raw =
      '\u001b[36mcurl\u001b[0m -H "Authorization: Bearer super_secret_token_987654" https://alice:s3cr3t@example.com/api C:\\Users\\alice smith\\proj\\run.py /Users/bob/app.sh';
    const result = normalizeCommandFingerprint(raw);

    expect(result.executable).toBe("curl");
    expect(result.sampleCommandRedacted).not.toContain("\u001b");
    expect(result.sampleCommandRedacted).not.toContain("alice smith");
    expect(result.sampleCommandRedacted).not.toContain("/Users/bob/");
    expect(result.sampleCommandRedacted).not.toContain("super_secret_token_987654");
    expect(result.sampleCommandRedacted).not.toContain("alice:s3cr3t");
    expect(result.sampleCommandRedacted).toContain("<USER>");
    expect(result.sampleCommandRedacted).toContain("<REDACTED>");

    expect(result.fingerprint).not.toContain("alice");
    expect(result.fingerprint).not.toContain("bob");
    expect(result.fingerprint).not.toContain("s3cr3t");
    expect(result.fingerprint).not.toContain("super_secret_token");
    expect(result.fingerprint).toBe("curl -H <STR> <URL> <PATH> <PATH>");
  });

  it("strips leading PowerShell and POSIX env assignments and converges pre/post python_unbuffered rewrites", () => {
    const preRewrite = normalizeCommandFingerprint("python script.py");
    const postRewrite = normalizeCommandFingerprint("$env:PYTHONUNBUFFERED='1'; python script.py");
    expect(preRewrite.executable).toBe("python");
    expect(preRewrite.fingerprint).toBe("python <PATH>");
    expect(postRewrite.executable).toBe("python");
    expect(postRewrite.fingerprint).toBe("python <PATH>");
    expect(postRewrite.fingerprint).toBe(preRewrite.fingerprint);

    const psUnbuffered = normalizeCommandFingerprint(
      "$env:PYTHONUNBUFFERED='1'; python -u C:\\work\\a.py --env prod",
    );
    expect(psUnbuffered.executable).toBe("python");
    expect(psUnbuffered.fingerprint).toBe("python -u <PATH> --env <STR>");

    const psQuotedPath = normalizeCommandFingerprint(
      '$env:FOO="bar"; python "C:\\work\\b.py" --env staging',
    );
    expect(psQuotedPath.executable).toBe("python");
    expect(psQuotedPath.fingerprint).toBe("python <PATH> --env <STR>");

    const posixEnv = normalizeCommandFingerprint("NODE_ENV=test DEBUG=1 python ./c.py --env dev");
    expect(posixEnv.executable).toBe("python");
    expect(posixEnv.fingerprint).toBe("python <PATH> --env <STR>");
    expect(posixEnv.fingerprint).toBe(psQuotedPath.fingerprint);
  });

  it("preserves subcommands, script placeholders, key flags, and normalizes paths/URLs/IDs/numbers/quotes/pipelines", () => {
    expect(normalizeCommandFingerprint("npm run build-all")).toMatchObject({
      executable: "npm",
      fingerprint: "npm run <SCRIPT>",
    });

    expect(normalizeCommandFingerprint("pnpm run dev")).toMatchObject({
      executable: "pnpm",
      fingerprint: "pnpm run <SCRIPT>",
    });

    expect(normalizeCommandFingerprint('Start-Process powershell -ArgumentList "x"')).toMatchObject(
      {
        executable: "Start-Process",
        fingerprint: "Start-Process <ARG>",
      },
    );

    expect(normalizeCommandFingerprint("saps notepad.exe")).toMatchObject({
      executable: "Start-Process",
      fingerprint: "Start-Process <ARG>",
    });

    expect(normalizeCommandFingerprint("Start-Process -Wait powershell.exe")).toMatchObject({
      executable: "Start-Process",
      fingerprint: "Start-Process -Wait <ARG>",
    });

    expect(normalizeCommandFingerprint("git checkout feature/123")).toMatchObject({
      executable: "git",
      fingerprint: "git checkout <ARG>",
    });

    expect(normalizeCommandFingerprint("vitest run --maxWorkers=4 tests/a.test.ts")).toMatchObject({
      executable: "vitest",
      fingerprint: "vitest run --maxWorkers=<NUM> <PATH>",
    });

    expect(normalizeCommandFingerprint("docker compose up -d")).toMatchObject({
      executable: "docker",
      fingerprint: "docker compose up -d",
    });

    expect(
      normalizeCommandFingerprint(
        "curl https://api.example.com/v1/items/550e8400-e29b-41d4-a716-446655440000",
      ),
    ).toMatchObject({
      executable: "curl",
      fingerprint: "curl <URL>",
    });

    expect(normalizeCommandFingerprint("python server.py --port 8080")).toMatchObject({
      executable: "python",
      fingerprint: "python <PATH> --port <NUM>",
    });

    expect(
      normalizeCommandFingerprint("node worker.js 0123456789abcdef0123456789abcdef"),
    ).toMatchObject({
      executable: "node",
      fingerprint: "node <PATH> <ID>",
    });

    expect(normalizeCommandFingerprint('echo "hello world"')).toMatchObject({
      executable: "echo",
      fingerprint: "echo <STR>",
    });

    expect(
      normalizeCommandFingerprint(
        "cd C:\\Users\\alice\\repo; python a.py | tee out.log | grep err | head -n 5",
      ),
    ).toMatchObject({
      executable: "python",
      fingerprint: "python <PATH> | tee <PATH> | grep <ARG>",
    });
  });

  it("caps sampleCommandRedacted at 240 characters", () => {
    const longCmd = `python ${"a".repeat(300)}.py`;
    const result = normalizeCommandFingerprint(longCmd);
    expect(result.sampleCommandRedacted.length).toBeLessThanOrEqual(240);
    expect(result.sampleCommandRedacted.endsWith("...")).toBe(true);
    expect(result.fingerprint).toBe("python <PATH>");
  });

  it("preserves Windows slash switches while keeping POSIX multi-segment paths as <PATH>, and splits multiline commands before cd stripping (WR-02)", () => {
    expect(normalizeCommandFingerprint("cmd /c start notepad.exe")).toMatchObject({
      executable: "cmd",
      fingerprint: "cmd /c <ARG> <PATH>",
    });

    expect(normalizeCommandFingerprint("cmd /k dir")).toMatchObject({
      executable: "cmd",
      fingerprint: "cmd /k <ARG>",
    });

    expect(normalizeCommandFingerprint("taskkill /T /F /PID 1234")).toMatchObject({
      executable: "taskkill",
      fingerprint: "taskkill /T /F /PID <NUM>",
    });

    expect(normalizeCommandFingerprint("robocopy src dst /s /q")).toMatchObject({
      executable: "robocopy",
      fingerprint: "robocopy <ARG> <ARG> /s /q",
    });

    expect(normalizeCommandFingerprint("ls /usr/bin/python /tmp/foo.py /tmp")).toMatchObject({
      executable: "ls",
      fingerprint: "ls <PATH> <PATH> <PATH>",
    });

    expect(normalizeCommandFingerprint("cd C:\\repo\npython script.py")).toMatchObject({
      executable: "python",
      fingerprint: "python <PATH>",
    });

    expect(normalizeCommandFingerprint("cd C:\\repo\r\n  python -u train.py")).toMatchObject({
      executable: "python",
      fingerprint: "python -u <PATH>",
    });
  });

  it("redacts single-segment URL PAT userinfo, wss/ftp userinfo, CLI secret flags, and quoted user root paths without touching redaction.ts (WR-03)", () => {
    const patUrl = normalizeCommandFingerprint(
      "git clone https://ghp_secret123@github.com/org/repo",
    );
    expect(patUrl.sampleCommandRedacted).toBe("git clone https://<REDACTED>@github.com/org/repo");
    expect(patUrl.sampleCommandRedacted).not.toContain("ghp_secret123");

    const wssFtp = normalizeCommandFingerprint(
      "curl wss://alice:secret@host/ws ftp://bob:pw@host/file",
    );
    expect(wssFtp.sampleCommandRedacted).toBe(
      "curl wss://<REDACTED>@host/ws ftp://<REDACTED>@host/file",
    );
    expect(wssFtp.sampleCommandRedacted).not.toContain("alice:secret");
    expect(wssFtp.sampleCommandRedacted).not.toContain("bob:pw");

    const cliSecrets = normalizeCommandFingerprint(
      'python app.py --token=tok_123 --api-key sk_live_123 --Password="pw 1" --SECRET mysec api_key=raw_key -p 8080',
    );
    expect(cliSecrets.sampleCommandRedacted).not.toContain("tok_123");
    expect(cliSecrets.sampleCommandRedacted).not.toContain("sk_live_123");
    expect(cliSecrets.sampleCommandRedacted).not.toContain("pw 1");
    expect(cliSecrets.sampleCommandRedacted).not.toContain("mysec");
    expect(cliSecrets.sampleCommandRedacted).not.toContain("raw_key");
    expect(cliSecrets.sampleCommandRedacted).toContain("--token=<REDACTED>");
    expect(cliSecrets.sampleCommandRedacted).toContain("--api-key <REDACTED>");
    expect(cliSecrets.sampleCommandRedacted).toContain("--Password=<REDACTED>");
    expect(cliSecrets.sampleCommandRedacted).toContain("--SECRET <REDACTED>");
    expect(cliSecrets.sampleCommandRedacted).toContain("api_key=<REDACTED>");
    expect(cliSecrets.sampleCommandRedacted).toContain("-p 8080");

    const quotedWin = normalizeCommandFingerprint('cd "C:\\Users\\Alice Smith"; python run.py');
    expect(quotedWin.sampleCommandRedacted).toBe('cd "C:\\Users\\<USER>"; python run.py');
    expect(quotedWin.sampleCommandRedacted).not.toContain("Alice Smith");

    const singleQuotedWin = normalizeCommandFingerprint(
      "cd 'C:\\Users\\Alice Smith'\npython run.py",
    );
    expect(singleQuotedWin.sampleCommandRedacted).toBe("cd 'C:\\Users\\<USER>'; python run.py");

    const quotedPosix = normalizeCommandFingerprint('cd "/Users/Alice Smith" && ls "/home/alice"');
    expect(quotedPosix.sampleCommandRedacted).toBe('cd "/Users/<USER>" && ls "/home/<USER>"');
  });

  it("folds closed, empty, and truncated PowerShell here-strings and POSIX heredocs into <HEREDOC> (Bug D, LDGR-03)", () => {
    const psSingleClosed = normalizeCommandFingerprint(
      "$code = @'\nprint('line1')\nprint('line2')\n'@\npython -c $code",
    );
    expect(psSingleClosed.executable).not.toMatch(/[;\s]/);
    expect(psSingleClosed.executable).not.toContain("<truncated");
    expect(psSingleClosed.sampleCommandRedacted).toContain("<HEREDOC>");
    expect(psSingleClosed.sampleCommandRedacted).toContain("python -c $code");
    expect(psSingleClosed.sampleCommandRedacted).not.toContain("line1");

    const psEmpty = normalizeCommandFingerprint("@'\n'@\necho hi");
    expect(psEmpty.sampleCommandRedacted).toBe("<HEREDOC>; echo hi");
    expect(psEmpty.sampleCommandRedacted).toContain("echo hi");

    const psDoubleTruncated = normalizeCommandFingerprint(
      'Set-Content a.txt @"\nfirst line\nsecond',
    );
    expect(psDoubleTruncated.executable).toBe("set-content");
    expect(psDoubleTruncated.sampleCommandRedacted).toContain("<HEREDOC>");
    expect(psDoubleTruncated.sampleCommandRedacted).not.toContain("first line");

    const posixHeredoc = normalizeCommandFingerprint(
      "cat <<'EOF' > out.txt\nhello\nworld\nEOF\necho done",
    );
    expect(posixHeredoc.executable).toBe("cat");
    expect(posixHeredoc.sampleCommandRedacted).toBe("cat <HEREDOC> > out.txt; echo done");
    expect(posixHeredoc.sampleCommandRedacted).not.toContain("hello");

    const posixTabIndented = normalizeCommandFingerprint("cat <<-EOF\n\tbody\n\tEOF\necho hi");
    expect(posixTabIndented.executable).toBe("cat");
    expect(posixTabIndented.sampleCommandRedacted).toBe("cat <HEREDOC>; echo hi");
    expect(posixTabIndented.sampleCommandRedacted).not.toContain("body");

    const posixTruncated = normalizeCommandFingerprint("python - <<PY\nimport sys\nprint(1)");
    expect(posixTruncated.executable).toBe("python");
    expect(posixTruncated.sampleCommandRedacted).toBe("python - <HEREDOC>");

    // Idempotency: normalizing an already-normalized output preserves clean single-token executable
    const secondPass = normalizeCommandFingerprint(posixHeredoc.fingerprint);
    expect(secondPass.executable).toBe("cat");
    expect(secondPass.executable).not.toMatch(/[;\s]/);
  });

  it("WR-04: does not fold bitwise << inside quoted inline scripts or trailing user@/foo @ strings", () => {
    const pyShift = normalizeCommandFingerprint('python -c "x = a << mask\nprint(x)"');
    expect(pyShift.executable).toBe("python");
    expect(pyShift.sampleCommandRedacted).not.toContain("<HEREDOC>");
    expect(pyShift.sampleCommandRedacted).toContain("print(x)");

    const nodeShift = normalizeCommandFingerprint(
      'node -e "const y = 1 << shift;\nconsole.log(y)"',
    );
    expect(nodeShift.executable).toBe("node");
    expect(nodeShift.sampleCommandRedacted).not.toContain("<HEREDOC>");
    expect(nodeShift.sampleCommandRedacted).toContain("console.log(y)");

    const quotedDoubleUserAt = normalizeCommandFingerprint('echo "user@"\necho done');
    expect(quotedDoubleUserAt.sampleCommandRedacted).not.toContain("<HEREDOC>");
    expect(quotedDoubleUserAt.sampleCommandRedacted).toContain("echo done");

    const quotedSingleUserAt = normalizeCommandFingerprint("echo 'user@'\necho done");
    expect(quotedSingleUserAt.sampleCommandRedacted).not.toContain("<HEREDOC>");
    expect(quotedSingleUserAt.sampleCommandRedacted).toContain("echo done");

    const quotedSpaceAt = normalizeCommandFingerprint('echo "foo @"\necho done');
    expect(quotedSpaceAt.sampleCommandRedacted).not.toContain("<HEREDOC>");
    expect(quotedSpaceAt.sampleCommandRedacted).toContain("echo done");
  });

  it("never leaves <truncated or semicolons in executable", () => {
    const truncated = normalizeCommandFingerprint("<truncated_command>");
    expect(truncated.executable).toBe("<SCRIPT>");
    expect(truncated.executable).not.toContain("<truncated");
    expect(truncated.executable).not.toMatch(/[;\s]/);
  });
});

describe("inferGovernanceRuleIds", () => {
  it("deterministically maps the 5 built-in pre-tool governance rules", () => {
    expect(inferGovernanceRuleIds("Start-Process node.exe", "deny")).toEqual([
      "start_process_detached",
    ]);
    expect(inferGovernanceRuleIds("saps powershell -ArgumentList foo", "bypassed")).toEqual([
      "start_process_detached",
    ]);
    expect(inferGovernanceRuleIds('cmd /c start "" notepad.exe', "deny")).toEqual(["cmd_c_start"]);
    expect(
      inferGovernanceRuleIds('[System.Diagnostics.Process]::Start("notepad.exe")', "deny"),
    ).toEqual(["dotnet_detached_start"]);
    expect(inferGovernanceRuleIds("wscript.exe helper.vbs", "deny")).toEqual(["wscript_detached"]);
    expect(inferGovernanceRuleIds("python script.py", "rewritten")).toEqual(["python_unbuffered"]);
    expect(
      inferGovernanceRuleIds("$env:PYTHONUNBUFFERED='1'; python script.py", "rewritten"),
    ).toEqual(["python_unbuffered"]);
    expect(inferGovernanceRuleIds("git status", "allow")).toEqual([]);
  });

  it("prefers explicit matchedRuleIds with deduplication when provided", () => {
    expect(
      inferGovernanceRuleIds("Start-Process node.exe", "deny", [
        "custom_rule_a",
        "start_process_detached",
        "custom_rule_a",
      ]),
    ).toEqual(["custom_rule_a", "start_process_detached"]);
  });
});

describe("Hook bundle physical isolation from command-fingerprint, hygiene-rules, and shared barrel", () => {
  it("ensures src/hooks/* and src/shared/redaction.ts never import command-fingerprint.ts, analytics.ts, hygiene-rules.ts, zod, or shared/index.ts", async () => {
    const rootDir = process.cwd();
    const hooksDir = path.join(rootDir, "src/hooks");
    const hookFiles = (await fs.readdir(hooksDir)).filter((name) => name.endsWith(".ts"));
    const targetFiles = [
      ...hookFiles.map((name) => path.join(hooksDir, name)),
      path.join(rootDir, "src/shared/redaction.ts"),
    ];

    const forbiddenRe =
      /(?:shared\/index|command-fingerprint|analytics|hygiene-rules|\.\.\/shared(?:["'])|\.\/index|["']zod["'])/;

    for (const filePath of targetFiles) {
      const content = await fs.readFile(filePath, "utf8");
      expect(forbiddenRe.test(content), `${filePath} must not import forbidden modules`).toBe(
        false,
      );
    }
  });
});
