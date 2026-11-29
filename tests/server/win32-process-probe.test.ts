import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildWin32NetTcpListenScript,
  createOsProcessProbe,
  type ExecFileAsyncFn,
  type ExecFileOptions,
  FallbackNoopProbe,
  parseUint64BigInt,
  parseWin32CimProcessesJson,
  parseWin32CreationDateMs,
  parseWin32NetTcpJson,
  WIN32_CIM_PROCESS_SCRIPT,
  Win32ProcessProbe,
} from "../../src/server/probe/index";
import {
  CIM_PROBE_MAX_BUFFER_BYTES,
  CIM_PROBE_TIMEOUT_MS,
  NET_PORT_PROBE_COOLDOWN_MS,
  NET_PORT_PROBE_TIMEOUT_MS,
  OS_PROBE_COOLDOWN_MS,
} from "../../src/shared/index";

const FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures/probe");

function loadJsonFixture<T>(filename: string): T {
  const raw = fs.readFileSync(path.join(FIXTURES_DIR, filename), "utf8");
  return JSON.parse(raw) as T;
}

interface NetTcpFixture {
  empty: unknown[];
  single: Array<Record<string, unknown>>;
  multi: Array<Record<string, unknown>>;
}

interface OrphanGrandchildFixture {
  snapshot1: Array<Record<string, unknown>>;
  snapshot2: Array<Record<string, unknown>>;
}

describe("parseWin32CimProcessesJson & scalar parsers", () => {
  const cimFixture = loadJsonFixture<Array<Record<string, unknown>>>("win32-cim-processes.json");
  const orphanFixture = loadJsonFixture<OrphanGrandchildFixture>("win32-orphan-grandchild.json");

  it("handles empty string, whitespace, empty array, and malformed JSON safely", () => {
    expect(parseWin32CimProcessesJson("")).toEqual([]);
    expect(parseWin32CimProcessesJson("   \r\n\t  ")).toEqual([]);
    expect(parseWin32CimProcessesJson("\uFEFF[]")).toEqual([]);
    expect(parseWin32CimProcessesJson("not-json-output")).toEqual([]);
    expect(parseWin32CimProcessesJson("null")).toEqual([]);
  });

  it("normalizes single bare JSON object and strips UTF-8 BOM from array output", () => {
    const singleRaw = JSON.stringify(cimFixture[6]);
    const singleParsed = parseWin32CimProcessesJson(singleRaw);
    expect(singleParsed).toHaveLength(1);
    expect(singleParsed[0]?.pid).toBe(53568);
    expect(singleParsed[0]?.parentPid).toBe(43384);

    const bomArrayRaw = `\uFEFF${JSON.stringify(cimFixture)}`;
    const arrayParsed = parseWin32CimProcessesJson(bomArrayRaw);
    expect(arrayParsed).toHaveLength(cimFixture.length);
  });

  it("maps null CommandLine/ExecutablePath to undefined and preserves UTF-8 Chinese + Greek tokens", () => {
    const parsed = parseWin32CimProcessesJson(JSON.stringify(cimFixture));
    const systemProc = parsed.find((proc) => proc.pid === 4);
    expect(systemProc).toBeDefined();
    expect(systemProc?.commandLine).toBeUndefined();
    expect(systemProc?.executablePath).toBeUndefined();
    expect(systemProc?.workingSetSizeBytes).toBe(147456);

    const spikeNode = parsed.find((proc) => proc.pid === 53568);
    expect(spikeNode).toBeDefined();
    expect(spikeNode?.commandLine).toContain("中文路径测试_SpikeA_αβγ");
    expect(spikeNode?.creationDateIso).toBe("2026-11-27T07:56:45.5203340Z");
    expect(spikeNode?.creationTimeMs).toBe(1795766205520);
  });

  it("skips corrupt rows missing a valid non-negative integer ProcessId", () => {
    const parsed = parseWin32CimProcessesJson(
      JSON.stringify([
        { ProcessId: null, Name: "bad-null" },
        { ProcessId: -5, Name: "bad-neg" },
        { ProcessId: "123", Name: "bad-str" },
        cimFixture[6],
      ]),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.pid).toBe(53568);
  });

  it("losslessly parses uint64 counters above Number.MAX_SAFE_INTEGER into BigInt", () => {
    expect(parseUint64BigInt("18446744073709551610")).toBe(18446744073709551610n);
    expect(parseUint64BigInt(42)).toBe(42n);
    expect(parseUint64BigInt(99n)).toBe(99n);
    expect(parseUint64BigInt("-1")).toBe(0n);
    expect(parseUint64BigInt(null)).toBe(0n);

    const hugeRow = {
      ProcessId: 9001,
      ParentProcessId: 100,
      Name: "huge.exe",
      CommandLine: null,
      ExecutablePath: null,
      CreationDateIso: "2026-11-27T08:00:00.0000000Z",
      KernelModeTime: "18446744073709551610",
      UserModeTime: "9007199254740995",
      ReadTransferCount: "9007199254740993",
      WriteTransferCount: "0",
      OtherTransferCount: "18446744073709551611",
      OtherOperationCount: "18446744073709551612",
      WorkingSetSize: 1024,
    };
    const [sample] = parseWin32CimProcessesJson(JSON.stringify(hugeRow));
    expect(sample?.kernelModeTime100ns).toBe(18446744073709551610n);
    expect(sample?.userModeTime100ns).toBe(9007199254740995n);
    expect(sample?.readTransferCount).toBe(9007199254740993n);
    expect(sample?.otherTransferCount).toBe(18446744073709551611n);
    expect(sample?.otherOperationCount).toBe(18446744073709551612n);
  });

  it("parses Spike C orphan-grandchild fixture counters accurately", () => {
    const snap1 = parseWin32CimProcessesJson(JSON.stringify(orphanFixture.snapshot1));
    const snap2 = parseWin32CimProcessesJson(JSON.stringify(orphanFixture.snapshot2));

    const http1 = snap1.find((p) => p.pid === 54380);
    const http2 = snap2.find((p) => p.pid === 54380);
    expect(http1?.otherOperationCount).toBe(170n);
    expect(http2?.otherOperationCount).toBe(215n);
    expect((http2?.otherOperationCount ?? 0n) - (http1?.otherOperationCount ?? 0n)).toBe(45n);
    expect((http2?.otherTransferCount ?? 0n) - (http1?.otherTransferCount ?? 0n)).toBe(0n);

    const compute1 = snap1.find((p) => p.pid === 44424);
    const compute2 = snap2.find((p) => p.pid === 44424);
    const cpuDelta =
      (compute2?.kernelModeTime100ns ?? 0n) +
      (compute2?.userModeTime100ns ?? 0n) -
      ((compute1?.kernelModeTime100ns ?? 0n) + (compute1?.userModeTime100ns ?? 0n));
    expect(cpuDelta).toBe(41250000n);
  });

  it("parses both CreationDateIso and legacy /Date(<ms>)/ timestamps", () => {
    expect(parseWin32CreationDateMs("2026-11-27T07:56:45.5203340Z")).toEqual({
      creationDateIso: "2026-11-27T07:56:45.5203340Z",
      creationTimeMs: 1795766205520,
    });

    const legacy = parseWin32CreationDateMs(null, "/Date(1795766205520)/");
    expect(legacy.creationTimeMs).toBe(1795766205520);
    expect(legacy.creationDateIso).toBe(new Date(1795766205520).toISOString());

    expect(parseWin32CreationDateMs(undefined, "invalid")).toEqual({});
  });
});

describe("Win32ProcessProbe CIM cooldown lock, execFile audit, and Fail-Open", () => {
  const cimFixture = loadJsonFixture<Array<Record<string, unknown>>>("win32-cim-processes.json");

  it("enforces safe PowerShell 5.1 template invariants", () => {
    expect(WIN32_CIM_PROCESS_SCRIPT).not.toContain("&&");
    expect(WIN32_CIM_PROCESS_SCRIPT.toLowerCase()).not.toContain("wmic");
    expect(WIN32_CIM_PROCESS_SCRIPT).toContain("if ($items.Count -eq 0) { '[]' }");
    expect(WIN32_CIM_PROCESS_SCRIPT).toContain(
      "ConvertTo-Json -InputObject @($items) -Compress -Depth 3",
    );
  });

  it("coalesces concurrent listProcesses calls, honors 5s cooldown, and passes exact execFile args", async () => {
    let nowMs = 1_795_766_300_000;
    const calls: Array<{ file: string; args: readonly string[]; options: ExecFileOptions }> = [];
    const mockExecFile: ExecFileAsyncFn = vi.fn(async (file, args, options) => {
      calls.push({ file, args, options });
      return {
        stdout: JSON.stringify(cimFixture),
        stderr: "",
      };
    });

    const probe = new Win32ProcessProbe({
      execFileFn: mockExecFile,
      nowFn: () => nowMs,
    });

    const [first, second, third] = await Promise.all([
      probe.listProcesses(),
      probe.listProcesses(),
      probe.listProcesses(),
    ]);

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(calls[0]?.file).toBe("powershell.exe");
    expect(calls[0]?.args).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      WIN32_CIM_PROCESS_SCRIPT,
    ]);
    expect(calls[0]?.options).toEqual({
      encoding: "utf8",
      maxBuffer: CIM_PROBE_MAX_BUFFER_BYTES,
      timeout: CIM_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });

    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(false);
    expect(third.fromCache).toBe(false);
    expect(first.processes).toHaveLength(cimFixture.length);

    nowMs += 3_000;
    const cached = await probe.listProcesses();
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(cached.fromCache).toBe(true);
    expect(cached.processes).toHaveLength(cimFixture.length);

    nowMs += OS_PROBE_COOLDOWN_MS - 3_000;
    const refreshed = await probe.listProcesses();
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(refreshed.fromCache).toBe(false);

    const forced = await probe.listProcesses({ forceRefresh: true });
    expect(mockExecFile).toHaveBeenCalledTimes(3);
    expect(forced.fromCache).toBe(false);
  });

  it("fails open with empty processes and error field when execFile rejects", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const mockExecFile: ExecFileAsyncFn = vi.fn(async () => {
      throw new Error("Command timed out after 6000ms");
    });

    const probe = new Win32ProcessProbe({
      execFileFn: mockExecFile,
      nowFn: () => 1_795_766_310_000,
    });

    const result = await probe.listProcesses();
    expect(result.mode).toBe("win32_cim");
    expect(result.supported).toBe(true);
    expect(result.fromCache).toBe(false);
    expect(result.processes).toEqual([]);
    expect(result.error).toContain("Command timed out");
    expect(stderrSpy).toHaveBeenCalled();

    stderrSpy.mockRestore();
  });
});

describe("Win32ProcessProbe Get-NetTCPConnection parser, PID sanitization, 20s cooldown & Fail-Open", () => {
  const netFixture = loadJsonFixture<NetTcpFixture>("win32-net-tcp-listen.json");

  it("parses empty, single bare object, BOM array, and multi entries accurately", () => {
    expect(parseWin32NetTcpJson("")).toEqual([]);
    expect(parseWin32NetTcpJson(JSON.stringify(netFixture.empty))).toEqual([]);

    const singleBare = parseWin32NetTcpJson(JSON.stringify(netFixture.single[0]));
    expect(singleBare).toEqual([
      {
        localAddress: "127.0.0.1",
        localPort: 3765,
        owningProcess: 18344,
        state: "Listen",
      },
    ]);

    const multi = parseWin32NetTcpJson(`\uFEFF${JSON.stringify(netFixture.multi)}`);
    expect(multi).toEqual([
      { localAddress: "127.0.0.1", localPort: 3765, owningProcess: 18344, state: "Listen" },
      { localAddress: "127.0.0.1", localPort: 3757, owningProcess: 51276, state: "Listen" },
      { localAddress: "127.0.0.1", localPort: 3758, owningProcess: 51276, state: "Listen" },
    ]);
  });

  it("sanitizes mixed PIDs and throws if buildWin32NetTcpListenScript has no valid PIDs", () => {
    expect(() => buildWin32NetTcpListenScript([])).toThrow();
    expect(() => buildWin32NetTcpListenScript([0, -1, Number.NaN, 1.5, 0x80000000])).toThrow();

    const script = buildWin32NetTcpListenScript([
      51276,
      -5,
      18344,
      18344,
      0,
      1.25,
      Number.POSITIVE_INFINITY,
    ]);
    expect(script).toContain("$pids = @(18344, 51276)");
    expect(script).toContain("@{N='State';E={[string]$_.State}}");
    expect(script).toContain("ConvertTo-Json -InputObject @($items) -Compress -Depth 3");
    expect(script).not.toContain("&&");
  });

  it("short-circuits invalid PID lists with zero execFile calls", async () => {
    const mockExecFile: ExecFileAsyncFn = vi.fn();
    const probe = new Win32ProcessProbe({ execFileFn: mockExecFile });

    expect(await probe.listListeningPorts([])).toEqual([]);
    expect(await probe.listListeningPorts([0, -1, Number.NaN, 1.5])).toEqual([]);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("applies 20s cooldown cache for same/subset PIDs and refreshes after 20s or new PID", async () => {
    let nowMs = 1_795_766_400_000;
    const calls: Array<{ args: readonly string[]; options: ExecFileOptions }> = [];
    const mockExecFile: ExecFileAsyncFn = vi.fn(async (_file, args, options) => {
      calls.push({ args, options });
      return {
        stdout: JSON.stringify(netFixture.multi),
        stderr: "",
      };
    });

    const probe = new Win32ProcessProbe({
      execFileFn: mockExecFile,
      nowFn: () => nowMs,
    });

    const [p1, p2] = await Promise.all([
      probe.listListeningPorts([51276, 18344]),
      probe.listListeningPorts([18344]),
    ]);

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(calls[0]?.options.timeout).toBe(NET_PORT_PROBE_TIMEOUT_MS);
    expect(p1).toHaveLength(3);
    expect(p2).toEqual([
      { localAddress: "127.0.0.1", localPort: 3765, owningProcess: 18344, state: "Listen" },
    ]);

    nowMs += 10_000;
    const subsetCached = await probe.listListeningPorts([51276]);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(subsetCached).toHaveLength(2);
    expect(subsetCached.every((entry) => entry.owningProcess === 51276)).toBe(true);

    const newPid = await probe.listListeningPorts([51276, 99999]);
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(newPid).toHaveLength(3);

    nowMs += NET_PORT_PROBE_COOLDOWN_MS;
    await probe.listListeningPorts([51276]);
    expect(mockExecFile).toHaveBeenCalledTimes(3);
  });

  it("fails open returning [] on Get-NetTCPConnection timeout with 12s timeout config and honors cooldown before retry", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let nowMs = 1_795_766_500_000;
    let observedTimeout = 0;
    let attempt = 0;
    const mockExecFile: ExecFileAsyncFn = vi.fn(async (_file, _args, options) => {
      observedTimeout = options.timeout;
      attempt += 1;
      if (attempt === 1) {
        throw new Error("NetTCP timeout");
      }
      return {
        stdout: JSON.stringify(netFixture.single),
        stderr: "",
      };
    });

    const probe = new Win32ProcessProbe({
      execFileFn: mockExecFile,
      nowFn: () => nowMs,
    });

    const ports = await probe.listListeningPorts([18344]);
    expect(observedTimeout).toBe(12_000);
    expect(ports).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
    expect(mockExecFile).toHaveBeenCalledTimes(1);

    // Subsequent UI poll 2.5s later is served from failure cooldown cache without re-running execFile.
    nowMs += 2_500;
    const cooldownPorts = await probe.listListeningPorts([18344]);
    expect(cooldownPorts).toEqual([]);
    expect(mockExecFile).toHaveBeenCalledTimes(1);

    // Once cooldown expires, probe retries and returns recovered ports.
    nowMs += NET_PORT_PROBE_COOLDOWN_MS;
    const recoveredPorts = await probe.listListeningPorts([18344]);
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(recoveredPorts).toEqual([
      {
        localAddress: "127.0.0.1",
        localPort: 3765,
        owningProcess: 18344,
        state: "Listen",
      },
    ]);

    stderrSpy.mockRestore();
  });
});

describe("FallbackNoopProbe & createOsProcessProbe", () => {
  it("returns FallbackNoopProbe on non-Windows platforms with zero subprocess calls", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const probe = createOsProcessProbe({
        platform,
        nowFn: () => 1_795_766_600_000,
      });

      expect(probe).toBeInstanceOf(FallbackNoopProbe);
      expect(probe.supported).toBe(false);
      expect(probe.mode).toBe("noop_fallback");

      const snap = await probe.listProcesses();
      expect(snap).toEqual({
        mode: "noop_fallback",
        supported: false,
        capturedAt: new Date(1_795_766_600_000).toISOString(),
        capturedAtMs: 1_795_766_600_000,
        fromCache: false,
        processes: [],
      });

      const ports = await probe.listListeningPorts([1234]);
      expect(ports).toEqual([]);
    }
  });

  it("returns Win32ProcessProbe on win32 platform", () => {
    const probe = createOsProcessProbe({ platform: "win32" });
    expect(probe).toBeInstanceOf(Win32ProcessProbe);
    expect(probe.supported).toBe(true);
    expect(probe.mode).toBe("win32_cim");
  });
});
