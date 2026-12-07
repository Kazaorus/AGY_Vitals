import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isBrokenPipeError,
  isStderrBroken,
  markStderrBroken,
  resetStderrGuardForTests,
  safeLogStderr,
  safeWriteStderr,
} from "../../src/server/safe-stderr";

const tempDirs: string[] = [];
const activeChildren = new Set<ChildProcessWithoutNullStreams>();

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function forceKillChild(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
  }
}

async function waitForInitializeResponse(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = 5_000,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let stdoutBuffer = "";
    let stderrBuffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out waiting for MCP initialize response (stdout=${stdoutBuffer}, stderr=${stderrBuffer})`,
        ),
      );
    }, timeoutMs);

    const onStdout = (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf8");
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        try {
          const parsed = JSON.parse(trimmed) as { id?: unknown; result?: unknown };
          if (parsed.id === 1 && parsed.result !== undefined) {
            cleanup();
            resolve();
            return;
          }
        } catch {
          // Ignore partial or non-JSON lines.
        }
      }
    };

    const onStderr = (chunk: Buffer) => {
      stderrBuffer += chunk.toString("utf8");
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Child exited before MCP initialize completed (code=${String(code)}, signal=${String(signal)}, stderr=${stderrBuffer})`,
        ),
      );
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("exit", onExit);
    };

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("exit", onExit);

    const initRequest = `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "stdio-shutdown-test", version: "1.0.0" },
      },
    })}\n`;
    child.stdin.write(initRequest, "utf8");
  });
}

async function waitForChildExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = 2_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; elapsedMs: number }> {
  const startedAt = Date.now();
  return await new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({
        code: child.exitCode,
        signal: child.signalCode,
        elapsedMs: Date.now() - startedAt,
      });
      return;
    }

    const timer = setTimeout(() => {
      child.off("exit", onExit);
      forceKillChild(child);
      reject(new Error(`Child process failed to exit within ${timeoutMs}ms`));
    }, timeoutMs);

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        elapsedMs: Date.now() - startedAt,
      });
    };

    child.once("exit", onExit);
  });
}

describe("safe-stderr unit guards", () => {
  beforeEach(() => {
    resetStderrGuardForTests();
  });

  afterEach(() => {
    resetStderrGuardForTests();
  });

  it("recognizes broken-pipe error codes directly, in .cause chains, and guards against circular .cause", () => {
    for (const code of ["EPIPE", "ERR_STREAM_DESTROYED", "EOF", "ECONNRESET"]) {
      expect(isBrokenPipeError(Object.assign(new Error("pipe closed"), { code }))).toBe(true);
      const wrapped = new Error("outer", {
        cause: Object.assign(new Error("inner"), { code }),
      });
      expect(isBrokenPipeError(wrapped)).toBe(true);
    }

    const circularA: { code?: string; cause?: unknown } = { code: "EINVAL" };
    const circularB: { code?: string; cause?: unknown } = { cause: circularA };
    circularA.cause = circularB;
    expect(isBrokenPipeError(circularA)).toBe(false);
    expect(isBrokenPipeError(new Error("regular error"))).toBe(false);
    expect(isBrokenPipeError("EPIPE")).toBe(false);
    expect(isBrokenPipeError(null)).toBe(false);
  });

  it("suppresses writes when stream is marked broken, destroyed, non-writable, or ended", () => {
    const write = vi.fn(() => true);

    expect(safeWriteStderr("ok\n", { write })).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);

    expect(safeWriteStderr("nope\n", { write, destroyed: true })).toBe(false);
    expect(safeWriteStderr("nope\n", { write, writable: false })).toBe(false);
    expect(safeWriteStderr("nope\n", { write, writableEnded: true })).toBe(false);
    expect(safeWriteStderr("nope\n", { write, writableFinished: true })).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);

    markStderrBroken();
    expect(isStderrBroken()).toBe(true);
    expect(safeLogStderr("should not write", new Error("ignored"), { write })).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("catches synchronous EPIPE throws on write and marks stderr broken without throwing", () => {
    const throwingStream = {
      write: vi.fn(() => {
        throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      }),
    };

    expect(safeLogStderr("boom", new Error("detail"), throwingStream)).toBe(false);
    expect(isStderrBroken()).toBe(true);
    expect(throwingStream.write).toHaveBeenCalledTimes(1);

    // Subsequent writes short-circuit before calling write().
    expect(safeWriteStderr("second", throwingStream)).toBe(false);
    expect(throwingStream.write).toHaveBeenCalledTimes(1);
  });

  it("swallows non-pipe synchronous write errors without permanently marking stderr broken", () => {
    const flakyStream = {
      write: vi.fn(() => {
        throw Object.assign(new Error("temporary failure"), { code: "EAGAIN" });
      }),
    };

    expect(safeWriteStderr("attempt", flakyStream)).toBe(false);
    expect(isStderrBroken()).toBe(false);
  });
});

describe("bundled MCP server subprocess stdio disconnect shutdown (BUG-1)", () => {
  let bundleDir = "";
  let bundlePath = "";

  beforeAll(async () => {
    bundleDir = await makeTempDir("agy-vitals-stdio-bundle-");
    bundlePath = path.join(bundleDir, "index.mjs");
    await esbuild.build({
      entryPoints: [path.resolve(process.cwd(), "src/server/index.ts")],
      outfile: bundlePath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
    });
  }, 30_000);

  afterEach(() => {
    for (const child of activeChildren) {
      forceKillChild(child);
    }
    activeChildren.clear();
  });

  afterAll(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function spawnBundledServer(): Promise<ChildProcessWithoutNullStreams> {
    const pluginRoot = await makeTempDir("agy-vitals-sub-plugin-");
    const dataDir = await makeTempDir("agy-vitals-sub-data-");
    const brainRoot = await makeTempDir("agy-vitals-sub-brain-");
    await fs.mkdir(path.join(pluginRoot, "dist", "ui"), { recursive: true });
    await fs.writeFile(
      path.join(pluginRoot, "dist", "ui", "app.html"),
      "<!doctype html><html><body>Subprocess Test</body></html>",
      "utf8",
    );

    const child = spawn(
      process.execPath,
      [bundlePath, "--data-dir", dataDir, "--plugin-root", pluginRoot, "--brain-root", brainRoot],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    activeChildren.add(child);
    await waitForInitializeResponse(child);
    return child;
  }

  it("exits cleanly with code 0 within 2s when stderr, stdout, and stdin are destroyed simultaneously", async () => {
    const child = await spawnBundledServer();

    try {
      child.stderr.destroy();
      child.stdout.destroy();
      child.stdin.destroy();

      const result = await waitForChildExit(child, 2_000);
      expect(result.code).toBe(0);
      expect(result.elapsedMs).toBeLessThan(2_000);
    } finally {
      forceKillChild(child);
      activeChildren.delete(child);
    }
  }, 15_000);

  it("exits cleanly with code 0 within 2s on stdin EOF when stderr is also closed", async () => {
    const child = await spawnBundledServer();

    try {
      child.stderr.destroy();
      child.stdin.end();

      const result = await waitForChildExit(child, 2_000);
      expect(result.code).toBe(0);
      expect(result.elapsedMs).toBeLessThan(2_000);
    } finally {
      forceKillChild(child);
      activeChildren.delete(child);
    }
  }, 15_000);
});
