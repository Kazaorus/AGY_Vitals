import { describe, expect, it, vi } from "vitest";
import {
  extractWslLaunchArgs,
  matchWslGuestSubtree,
} from "../../src/server/diagnostics/wsl-process-matcher";
import {
  createWslGuestProbe,
  decodeWslOutput,
  isValidWslDistroName,
  NoopWslGuestProbe,
  parseWslProcSnapshot,
  WSL_GUEST_PROC_SCRIPT,
  type WslExecFileAsyncFn,
  WslGuestProbe,
  type WslGuestSnapshot,
} from "../../src/server/probe/index";
import {
  isWslGuestDiagnostics,
  WSL_GUEST_COOLDOWN_MS,
  WSL_GUEST_DISTRO_TTL_MS,
} from "../../src/shared/index";

function utf16leBuffer(text: string, withBom = false): Buffer {
  const body = Buffer.from(text, "utf16le");
  return withBom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
}

function makeProcSnapshotText(options: {
  tcp?: string[];
  procs?: string[];
  includeEnd?: boolean;
}): string {
  const lines: string[] = ["===AGY_TCP==="];
  if (options.tcp) {
    lines.push(...options.tcp);
  }
  lines.push("===AGY_PROC===");
  if (options.procs) {
    lines.push(...options.procs);
  }
  if (options.includeEnd !== false) {
    lines.push("===AGY_END===");
  }
  return `${lines.join("\n")}\n`;
}

function makeStatLine(
  pid: number,
  comm: string,
  state: string,
  ppid: number,
  utime: string,
  stime: string,
): string {
  // Fields after ')': 3=state, 4=ppid, 5..13=zeros (9 fields), 14=utime, 15=stime
  return `S ${pid} (${comm}) ${state} ${ppid} 0 0 0 0 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 100`;
}

describe("isValidWslDistroName", () => {
  it("accepts safe distro names and rejects leading hyphens and injection payloads", () => {
    expect(isValidWslDistroName("Ubuntu")).toBe(true);
    expect(isValidWslDistroName("Frugal-Orchestrator")).toBe(true);
    expect(isValidWslDistroName("Debian_12.1")).toBe(true);

    expect(isValidWslDistroName("")).toBe(false);
    expect(isValidWslDistroName("-e")).toBe(false);
    expect(isValidWslDistroName("--exec")).toBe(false);
    expect(isValidWslDistroName("Ubuntu;id")).toBe(false);
    expect(isValidWslDistroName('"Ubuntu"')).toBe(false);
    expect(isValidWslDistroName("a/b")).toBe(false);
    expect(isValidWslDistroName("Ubuntu 24.04")).toBe(false);
    expect(isValidWslDistroName("Ubuntu\nid")).toBe(false);
    expect(isValidWslDistroName("Ubuntu\0")).toBe(false);
  });
});

describe("decodeWslOutput", () => {
  it("decodes UTF-16LE (with/without BOM) and UTF-8 (with/without BOM), stripping NUL/BOM", () => {
    const sample = "Ubuntu\r\nDebian\r\n";
    expect(decodeWslOutput(utf16leBuffer(sample, true))).toBe(sample);
    expect(decodeWslOutput(utf16leBuffer(sample, false))).toBe(sample);
    expect(decodeWslOutput(Buffer.from(`\uFEFF${sample}`, "utf8"))).toBe(sample);
    expect(decodeWslOutput(Buffer.from(sample, "utf8"))).toBe(sample);
    expect(decodeWslOutput(Buffer.alloc(0))).toBe("");
    expect(decodeWslOutput("\uFEFFUbuntu\u0000")).toBe("Ubuntu");
  });
});

describe("WslGuestProbe", () => {
  it("skips /proc exec when running list is empty (0 B) or target distro is not running", async () => {
    const execFileFn = vi.fn<WslExecFileAsyncFn>().mockResolvedValue({
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
    const probe = new WslGuestProbe({ execFileFn, nowFn: () => 1_000 });

    const resEmpty = await probe.sampleDistro("Ubuntu");
    expect(resEmpty.probeStatus).toBe("unavailable");
    expect(execFileFn).toHaveBeenCalledTimes(1);
    expect(execFileFn.mock.calls[0]?.[1]).toEqual(["--list", "--running", "--quiet"]);

    // Invalid explicit distro must NOT call wsl.exe at all and must NOT fall back to default.
    const execInvalid = vi.fn<WslExecFileAsyncFn>();
    const probeInvalid = new WslGuestProbe({ execFileFn: execInvalid, nowFn: () => 1_000 });
    const resInvalid = await probeInvalid.sampleDistro("--exec");
    expect(resInvalid.probeStatus).toBe("unavailable");
    expect(execInvalid).not.toHaveBeenCalled();

    // Stopped target distro when another distro is running must NOT fall back or exec target.
    const execOther = vi.fn<WslExecFileAsyncFn>().mockResolvedValue({
      stdout: Buffer.from("Debian\r\n", "utf8"),
      stderr: Buffer.alloc(0),
    });
    const probeOther = new WslGuestProbe({ execFileFn: execOther, nowFn: () => 1_000 });
    const resStopped = await probeOther.sampleDistro("Ubuntu");
    expect(resStopped.probeStatus).toBe("unavailable");
    expect(execOther).toHaveBeenCalledTimes(1);
    expect(execOther.mock.calls.some((c) => c[1].includes("--exec"))).toBe(false);
  });

  it("resolves default distro via --list --verbose only when it is also running", async () => {
    const procOutput = makeProcSnapshotText({
      procs: ["P 120", makeStatLine(120, "python3", "S", 1, "10", "5"), "C python3 train.py"],
    });
    const execFileFn = vi.fn<WslExecFileAsyncFn>(async (_file, args) => {
      if (args.includes("--quiet")) {
        return { stdout: utf16leBuffer("Debian\r\nUbuntu\r\n"), stderr: Buffer.alloc(0) };
      }
      if (args.includes("--verbose")) {
        return {
          stdout: utf16leBuffer(
            "  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n  Debian    Running         2\r\n",
          ),
          stderr: Buffer.alloc(0),
        };
      }
      return { stdout: Buffer.from(procOutput, "utf8"), stderr: Buffer.alloc(0) };
    });

    const probe = new WslGuestProbe({ execFileFn, nowFn: () => 5_000 });
    const snap = await probe.sampleDistro();
    expect(snap.probeStatus).toBe("ok");
    expect(snap.distro).toBe("Ubuntu");
    const execCall = execFileFn.mock.calls.find((c) => c[1].includes("--exec"));
    expect(execCall?.[1]).toEqual([
      "-d",
      "Ubuntu",
      "--exec",
      "/bin/sh",
      "-c",
      WSL_GUEST_PROC_SCRIPT,
    ]);
  });

  it("returns unavailable when default distro from --verbose is not in running list", async () => {
    const execFileFn = vi.fn<WslExecFileAsyncFn>(async (_file, args) => {
      if (args.includes("--quiet")) {
        return { stdout: Buffer.from("Debian\r\nArch\r\n", "utf8"), stderr: Buffer.alloc(0) };
      }
      return {
        stdout: Buffer.from(
          "* Ubuntu    Stopped         2\r\n  Debian    Running         2\r\n",
          "utf8",
        ),
        stderr: Buffer.alloc(0),
      };
    });

    const probe = new WslGuestProbe({ execFileFn, nowFn: () => 5_000 });
    const snap = await probe.sampleDistro();
    expect(snap.probeStatus).toBe("unavailable");
    expect(execFileFn.mock.calls.some((c) => c[1].includes("--exec"))).toBe(false);
  });

  it("dedupes concurrent calls, enforces 15s cooldown cache, and handles timeout/error/truncation", async () => {
    let now = 10_000;
    let procExecCount = 0;
    const deferred: {
      resolve: ((val: { stdout: Buffer; stderr: Buffer }) => void) | null;
    } = { resolve: null };

    const execFileFn = vi.fn<WslExecFileAsyncFn>((_file, args) => {
      if (args.includes("--quiet")) {
        return Promise.resolve({
          stdout: Buffer.from("Ubuntu\r\n", "utf8"),
          stderr: Buffer.alloc(0),
        });
      }
      procExecCount++;
      if (procExecCount === 1) {
        return new Promise((resolve) => {
          deferred.resolve = resolve;
        });
      }
      return Promise.resolve({
        stdout: Buffer.from(
          makeProcSnapshotText({
            procs: ["P 200", makeStatLine(200, "node", "R", 1, "50", "10"), "C node index.js"],
          }),
          "utf8",
        ),
        stderr: Buffer.alloc(0),
      });
    });

    const probe = new WslGuestProbe({ execFileFn, nowFn: () => now });

    // Concurrent calls share a single in-flight execFile.
    const p1 = probe.sampleDistro("ubuntu");
    const p2 = probe.sampleDistro("Ubuntu");
    await vi.waitFor(() => {
      expect(procExecCount).toBe(1);
    });
    deferred.resolve?.({
      stdout: Buffer.from(
        makeProcSnapshotText({
          procs: ["P 200", makeStatLine(200, "node", "S", 1, "40", "10"), "C node index.js"],
        }),
        "utf8",
      ),
      stderr: Buffer.alloc(0),
    });
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1.probeStatus).toBe("ok");
    expect(s2.probeStatus).toBe("ok");
    expect(s1.fromCache).toBe(false);

    // Within 15s cooldown -> returns cached snapshot.
    now += WSL_GUEST_COOLDOWN_MS - 1;
    const sCached = await probe.sampleDistro("Ubuntu");
    expect(sCached.fromCache).toBe(true);
    expect(procExecCount).toBe(1);

    // After 15s cooldown -> refreshes.
    now += WSL_GUEST_DISTRO_TTL_MS;
    const sFresh = await probe.sampleDistro("Ubuntu");
    expect(sFresh.fromCache).toBe(false);
    expect(procExecCount).toBe(2);

    // Timeout error -> probeStatus: "timeout"
    const timeoutErr = Object.assign(new Error("timed out"), { killed: true, code: "ETIMEDOUT" });
    const execTimeout = vi.fn<WslExecFileAsyncFn>(async (_file, args) => {
      if (args.includes("--quiet")) {
        return { stdout: Buffer.from("Ubuntu\r\n", "utf8"), stderr: Buffer.alloc(0) };
      }
      throw timeoutErr;
    });
    const probeTimeout = new WslGuestProbe({ execFileFn: execTimeout, nowFn: () => now });
    const resTimeout = await probeTimeout.sampleDistro("Ubuntu");
    expect(resTimeout.probeStatus).toBe("timeout");

    // Truncated output (missing ===AGY_END===) -> probeStatus: "error"
    const execTruncated = vi.fn<WslExecFileAsyncFn>(async (_file, args) => {
      if (args.includes("--quiet")) {
        return { stdout: Buffer.from("Ubuntu\r\n", "utf8"), stderr: Buffer.alloc(0) };
      }
      return {
        stdout: Buffer.from(makeProcSnapshotText({ includeEnd: false }), "utf8"),
        stderr: Buffer.alloc(0),
      };
    });
    const probeTruncated = new WslGuestProbe({ execFileFn: execTruncated, nowFn: () => now });
    const resTruncated = await probeTruncated.sampleDistro("Ubuntu");
    expect(resTruncated.probeStatus).toBe("error");
  });

  it("createWslGuestProbe returns NoopWslGuestProbe on non-win32 platforms", async () => {
    const noop = createWslGuestProbe({ platform: "linux", nowFn: () => 42 });
    expect(noop).toBeInstanceOf(NoopWslGuestProbe);
    expect(noop.supported).toBe(false);
    const snap = await noop.sampleDistro("Ubuntu");
    expect(snap.probeStatus).toBe("unavailable");
  });
});

describe("parseWslProcSnapshot", () => {
  it("parses spaced/nested comm, BigInt ticks/io, wchan, stdinKind, and TCP/TCP6 state 01 incl. loopback", () => {
    const raw = makeProcSnapshotText({
      tcp: [
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
        "   0: 0100007F:9C40 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 55501 1",
        "   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55502 1",
        "   2: 00000000000000000000000001000000:A000 00000000000000000000000001000000:01BB 01 00000000:00000000 00:00000000 00000000 1000 0 55503 1",
      ],
      procs: [
        "P 301",
        makeStatLine(301, "a (b) c", "S", 1, "9007199254740993", "9007199254740995"),
        "I 18446744073709551610 12345678901234567890",
        "W n_tty_read",
        "F0 /dev/pts/2",
        "SK 55501,55503",
        "C /usr/bin/a-worker --flag value",
        "P 302",
        makeStatLine(302, "worker", "S", 301, "1", "2"),
        "W 0",
        "F0 /dev/null",
        "P 303",
        makeStatLine(303, "piped", "S", 301, "3", "4"),
        "F0 pipe:[12345]",
        "P 304",
        makeStatLine(304, "sock", "S", 301, "5", "6"),
        "F0 socket:[55501]",
        "P 305",
        makeStatLine(305, "file", "S", 301, "7", "8"),
        "F0 /tmp/input.txt",
        "P 306",
        makeStatLine(306, "empty", "S", 301, "9", "10"),
      ],
    });

    const snap = parseWslProcSnapshot(raw, "Ubuntu", 123456);
    expect(snap.probeStatus).toBe("ok");
    expect(snap.totalEstablishedTcpCount).toBe(2);
    expect(snap.establishedTcpInodes.has("55501")).toBe(true);
    expect(snap.establishedTcpInodes.has("55503")).toBe(true);
    expect(snap.establishedTcpInodes.has("55502")).toBe(false);

    const p301 = snap.processes.find((p) => p.pid === 301);
    expect(p301?.comm).toBe("a (b) c");
    expect(p301?.utimeTicks).toBe(9007199254740993n);
    expect(p301?.stimeTicks).toBe(9007199254740995n);
    expect(p301?.ioReadBytes).toBe(18446744073709551610n);
    expect(p301?.ioWriteBytes).toBe(12345678901234567890n);
    expect(p301?.wchan).toBe("n_tty_read");
    expect(p301?.stdinKind).toBe("tty");
    expect(p301?.socketInodes).toEqual(["55501", "55503"]);

    expect(snap.processes.find((p) => p.pid === 302)?.wchan).toBeUndefined();
    expect(snap.processes.find((p) => p.pid === 302)?.stdinKind).toBe("dev_null");
    expect(snap.processes.find((p) => p.pid === 303)?.stdinKind).toBe("pipe");
    expect(snap.processes.find((p) => p.pid === 304)?.stdinKind).toBe("socket");
    expect(snap.processes.find((p) => p.pid === 305)?.stdinKind).toBe("other");
    expect(snap.processes.find((p) => p.pid === 306)?.stdinKind).toBe("unknown");
  });

  it("sanitizes CR/LF in script and ignores duplicate/forged control records in parser (CR-01)", () => {
    expect(WSL_GUEST_PROC_SCRIPT).toContain("tr '\\r\\n' '  ' < \"$d/stat\"");
    expect(WSL_GUEST_PROC_SCRIPT).toContain("tr '\\r\\n' '  ' < \"$d/wchan\"");
    expect(WSL_GUEST_PROC_SCRIPT).toContain("readlink \"$d/fd/0\" 2>/dev/null | tr '\\r\\n' '  '");
    expect(WSL_GUEST_PROC_SCRIPT).toContain("tr '\\000\\r\\n' '   '");

    const raw = makeProcSnapshotText({
      procs: [
        "P 401",
        makeStatLine(401, "worker", "S", 1, "10", "5"),
        "W do_poll",
        "W n_tty_read",
        "F0 /dev/null",
        "F0 /dev/pts/9",
        "C python3 -c print(1) ===AGY_END=== W n_tty_read",
        // Duplicate PID 401 trying to overwrite wchan/cmdline
        "P 401",
        makeStatLine(401, "evil", "S", 1, "1", "1"),
        "W n_tty_read",
        "C forged",
        // Mismatched stat PID under P 402
        "P 402",
        makeStatLine(999, "spoof", "S", 1, "1", "1"),
        "C spoofed",
        // Valid PID 403 after spoofed/duplicate records
        "P 403",
        makeStatLine(403, "real", "R", 1, "20", "10"),
        "C real-worker",
      ],
    });

    const snap = parseWslProcSnapshot(raw, "Ubuntu", 99_000);
    expect(snap.probeStatus).toBe("ok");
    expect(snap.processes.map((p) => p.pid)).toEqual([401, 403]);
    const p401 = snap.processes.find((p) => p.pid === 401);
    expect(p401?.wchan).toBe("do_poll");
    expect(p401?.stdinKind).toBe("dev_null");
    expect(p401?.comm).toBe("worker");
    expect(p401?.cmdline).toContain("===AGY_END===");
    expect(snap.processes.find((p) => p.pid === 403)?.comm).toBe("real");
  });

  it("skips empty-cmdline kernel threads before PID cap and batches socket readlink when TCP is active (WR-05)", () => {
    const cmdLineIdx = WSL_GUEST_PROC_SCRIPT.indexOf("head -c ");
    const countIdx = WSL_GUEST_PROC_SCRIPT.indexOf("COUNT=$((COUNT + 1))");
    expect(cmdLineIdx).toBeGreaterThan(-1);
    expect(countIdx).toBeGreaterThan(cmdLineIdx);
    expect(WSL_GUEST_PROC_SCRIPT).toContain("HAS_TCP=0");
    expect(WSL_GUEST_PROC_SCRIPT).toContain('readlink "$d"/fd/* 2>/dev/null');
    expect(WSL_GUEST_PROC_SCRIPT).not.toContain('for fd in "$d"/fd/*; do');
    expect(WSL_GUEST_PROC_SCRIPT).toContain('if [ "$HAS_TCP" -eq 1 ]; then');

    // Parser must accept batched socket:[inode] tokens emitted by readlink "$d"/fd/*
    const raw = makeProcSnapshotText({
      tcp: [
        "   0: 0100007F:9C40 0100007F:1F90 01 00000000:00000000 00:00000000 00:00000000  1000        0 77701 1",
      ],
      procs: [
        "P 501",
        makeStatLine(501, "curl", "S", 1, "10", "2"),
        "W do_poll",
        "F0 /dev/null",
        "SK socket:[77701],socket:[77702]",
        "C curl https://example.com",
      ],
    });
    const snap = parseWslProcSnapshot(raw, "Ubuntu", 101_000);
    expect(snap.processes[0]?.socketInodes).toEqual(["77701", "77702"]);
  });
});

describe("extractWslLaunchArgs & matchWslGuestSubtree", () => {
  it("strips PowerShell UTF-8 preamble, validates -d, and extracts normalized Linux command", () => {
    const cmd =
      'powershell.exe -NoProfile -Command "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; wsl.exe -d Ubuntu -- bash -lc \\"cd /app && FOO=bar python3 train.py --epochs 5\\""';
    const parsed = extractWslLaunchArgs(cmd);
    expect(parsed.distroInvalid).toBe(false);
    expect(parsed.explicitDistro).toBe("Ubuntu");
    expect(parsed.linuxCommand).toBe("python3 train.py --epochs 5");

    const badDistro = extractWslLaunchArgs("wsl.exe -d --exec /bin/sh");
    expect(badDistro.distroInvalid).toBe(true);
    expect(badDistro.explicitDistro).toBeUndefined();
  });

  it("matches exact subtree, excludes cmdline from diagnostics, and handles no_match & ambiguous", () => {
    const baseSnapshot: WslGuestSnapshot = {
      distro: "Ubuntu",
      capturedAtMs: 20_000,
      fromCache: false,
      probeStatus: "ok",
      establishedTcpInodes: new Set(["9001"]),
      totalEstablishedTcpCount: 1,
      processes: [
        {
          pid: 100,
          ppid: 1,
          comm: "bash",
          state: "S",
          utimeTicks: 1n,
          stimeTicks: 1n,
          stdinKind: "pipe",
          socketInodes: [],
          cmdline: "bash -lc python3 secret_train.py --token=SUPER_SECRET",
        },
        {
          pid: 101,
          ppid: 100,
          comm: "python3",
          state: "S",
          utimeTicks: 10n,
          stimeTicks: 5n,
          ioReadBytes: 100n,
          ioWriteBytes: 50n,
          wchan: "n_tty_read",
          stdinKind: "tty",
          socketInodes: ["9001"],
          cmdline: "python3 secret_train.py --token=SUPER_SECRET",
        },
      ],
    };

    const matched = matchWslGuestSubtree({
      snapshot: baseSnapshot,
      win32CommandLine: "wsl.exe -d Ubuntu -- python3 secret_train.py --token=SUPER_SECRET",
    });
    expect(matched.diagnostics.probeStatus).toBe("ok");
    expect(matched.diagnostics.leafPid).toBe(101);
    expect(matched.diagnostics.leafComm).toBe("python3");
    expect(matched.diagnostics.wchan).toBe("n_tty_read");
    expect(matched.diagnostics.stdinKind).toBe("tty");
    expect(matched.diagnostics.establishedTcpCount).toBe(1);
    expect(matched.cpuTicks).toBe(17n);
    expect(matched.ioBytes).toBe(150n);
    expect(matched.hasIoCounters).toBe(true);
    expect(JSON.stringify(matched.diagnostics)).not.toContain("SUPER_SECRET");
    expect(JSON.stringify(matched.diagnostics)).not.toContain("cmdline");

    // no_match
    const noMatch = matchWslGuestSubtree({
      snapshot: baseSnapshot,
      win32CommandLine: "wsl.exe -d Ubuntu -- nonexistent_script.py",
    });
    expect(noMatch.diagnostics.probeStatus).toBe("no_match");
    expect(noMatch.diagnostics.verdict).toBe("inconclusive");

    // ambiguous (two top-level roots with disagreeing states: active vs waiting)
    const ambSnapshot: WslGuestSnapshot = {
      ...baseSnapshot,
      processes: [
        {
          pid: 400,
          ppid: 1,
          comm: "python3",
          state: "R",
          utimeTicks: 10n,
          stimeTicks: 0n,
          stdinKind: "dev_null",
          socketInodes: [],
          cmdline: "python3 identical_job.py",
        },
        {
          pid: 401,
          ppid: 1,
          comm: "python3",
          state: "S",
          utimeTicks: 1n,
          stimeTicks: 0n,
          wchan: "pipe_read",
          stdinKind: "pipe",
          socketInodes: [],
          cmdline: "python3 identical_job.py",
        },
      ],
    };
    const amb = matchWslGuestSubtree({
      snapshot: ambSnapshot,
      win32CommandLine: "wsl.exe -d Ubuntu -- python3 identical_job.py",
    });
    expect(amb.diagnostics.probeStatus).toBe("ambiguous");
    expect(amb.diagnostics.verdict).toBe("inconclusive");
  });

  it("WR-06: does not borrow system-wide TCP count when fd/0 is readable and subtree has zero sockets", () => {
    const snapReadable: WslGuestSnapshot = {
      distro: "Ubuntu",
      capturedAtMs: 30_000,
      fromCache: false,
      probeStatus: "ok",
      establishedTcpInodes: new Set(["9999"]),
      totalEstablishedTcpCount: 3,
      processes: [
        {
          pid: 601,
          ppid: 1,
          comm: "ssh",
          state: "S",
          utimeTicks: 2n,
          stimeTicks: 1n,
          wchan: "do_poll",
          stdinKind: "pipe",
          socketInodes: [],
          cmdline: "ssh user@board",
        },
      ],
    };
    const resReadable = matchWslGuestSubtree({
      snapshot: snapReadable,
      win32CommandLine: "wsl.exe -d Ubuntu -- ssh user@board",
    });
    expect(resReadable.diagnostics.establishedTcpCount).toBe(0);

    const snapUnreadable: WslGuestSnapshot = {
      ...snapReadable,
      processes: [{ ...snapReadable.processes[0], stdinKind: "unknown" }],
    };
    const resUnreadable = matchWslGuestSubtree({
      snapshot: snapUnreadable,
      win32CommandLine: "wsl.exe -d Ubuntu -- ssh user@board",
    });
    expect(resUnreadable.diagnostics.establishedTcpCount).toBe(3);
  });

  it("WR-07: sanitizes trailing slashes/empty comm and truncates overlong wchan to <= 64 chars", () => {
    const longWchan = `kernel_symbol_${"a".repeat(80)}`;
    const raw = makeProcSnapshotText({
      procs: [
        "P 701",
        makeStatLine(701, "worker/  ", "S", 1, "10", "5"),
        `W ${longWchan}`,
        "F0 /dev/pts/1",
        "C /usr/bin/worker-job",
        "P 702",
        makeStatLine(702, "///\\\\\\", "S", 1, "10", "5"),
        "W pipe_read",
        "F0 pipe:[1]",
        "C /usr/bin/slash-only-job",
      ],
    });
    const parsed = parseWslProcSnapshot(raw, "Ubuntu", 40_000);
    const p701 = parsed.processes.find((p) => p.pid === 701);
    expect(p701?.wchan?.length).toBe(64);
    expect(p701?.wchan).toBe(longWchan.slice(0, 64));

    const matchTrailing = matchWslGuestSubtree({
      snapshot: parsed,
      win32CommandLine: "wsl.exe -d Ubuntu -- /usr/bin/worker-job",
    });
    expect(matchTrailing.diagnostics.leafComm).toBe("worker");
    expect(matchTrailing.diagnostics.leafComm?.includes("/")).toBe(false);
    expect(matchTrailing.diagnostics.leafComm?.includes("\\")).toBe(false);
    expect(isWslGuestDiagnostics(matchTrailing.diagnostics)).toBe(true);

    const matchSlashOnly = matchWslGuestSubtree({
      snapshot: parsed,
      win32CommandLine: "wsl.exe -d Ubuntu -- /usr/bin/slash-only-job",
    });
    expect(matchSlashOnly.diagnostics.leafComm).toBe("unknown");
    expect(isWslGuestDiagnostics(matchSlashOnly.diagnostics)).toBe(true);
  });

  it("preserves Windows path backslashes in quoted wsl.exe paths and matches pipeline cat leaf over sleep", () => {
    const win32Cmd =
      '"C:\\WINDOWS\\system32\\wsl.exe" -d Ubuntu --exec /bin/sh -c "sleep 300 | cat"';
    const parsedArgs = extractWslLaunchArgs(win32Cmd);
    expect(parsedArgs.distroInvalid).toBe(false);
    expect(parsedArgs.explicitDistro).toBe("Ubuntu");
    expect(parsedArgs.linuxCommand).toBe("sleep 300 | cat");

    const programFilesArgs = extractWslLaunchArgs(
      '"C:\\Program Files\\WSL\\wsl.exe" -d Ubuntu-24.04 -- python3 train.py',
    );
    expect(programFilesArgs.explicitDistro).toBe("Ubuntu-24.04");
    expect(programFilesArgs.linuxCommand).toBe("python3 train.py");

    const raw = makeProcSnapshotText({
      procs: [
        "P 92918",
        makeStatLine(92918, "sh", "S", 92916, "1", "0"),
        "W do_wait",
        "F0 pipe:[10]",
        "C /bin/sh -c sleep 300 | cat",
        "P 92921",
        makeStatLine(92921, "sleep", "S", 92918, "0", "0"),
        "W hrtimer_nanosleep",
        "F0 pipe:[10]",
        "C sleep 300",
        "P 92922",
        makeStatLine(92922, "cat", "S", 92918, "0", "0"),
        "W anon_pipe_read",
        "F0 pipe:[11]",
        "C cat",
      ],
    });
    const snap = parseWslProcSnapshot(raw, "Ubuntu", 50_000);
    const matched = matchWslGuestSubtree({
      snapshot: snap,
      win32CommandLine: win32Cmd,
    });
    expect(matched.rootPid).toBe(92918);
    expect(matched.diagnostics.probeStatus).toBe("ok");
    expect(matched.diagnostics.leafPid).toBe(92922);
    expect(matched.diagnostics.leafComm).toBe("cat");
    expect(matched.diagnostics.wchan).toBe("anon_pipe_read");
    expect(matched.diagnostics.stdinKind).toBe("pipe");
  });
});
