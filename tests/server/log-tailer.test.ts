import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  alignUtf8EndTrim,
  alignUtf8StartOffset,
  isPathWithinRoot,
  LogTailer,
  readLogTailWindow,
} from "../../src/server/telemetry/log-tailer";
import { MAX_LOG_TAIL_RESPONSE_BYTES } from "../../src/shared/index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("LogTailer and readLogTailWindow", () => {
  it("decodes multi-byte Chinese UTF-8 cleanly across split chunks and resets on truncation", async () => {
    const dir = await makeTempDir("agy-tailer-utf8-");
    const logPath = path.join(dir, "task-1.log");
    const phrase = "部署测试进度正常\n";
    const phraseBytes = Buffer.from(phrase, "utf8");

    // Write first 4 bytes (splits the 2nd 3-byte Chinese character '署' = E7 BD B2 right after E7)
    await fs.writeFile(logPath, phraseBytes.subarray(0, 4));
    const tailer = new LogTailer();
    const part1 = await tailer.readTextIncremental(logPath);
    expect(part1.truncated).toBe(false);
    expect(part1.text.includes("\uFFFD")).toBe(false);

    // Append remaining bytes
    await fs.appendFile(logPath, phraseBytes.subarray(4));
    const part2 = await tailer.readTextIncremental(logPath);
    expect(part2.text.includes("\uFFFD")).toBe(false);
    expect(part1.text + part2.text).toBe(phrase);

    // Truncate file to a smaller payload
    await fs.writeFile(logPath, "重置后日志\n", "utf8");
    const afterTruncate = await tailer.readTextIncremental(logPath);
    expect(afterTruncate.truncated).toBe(true);
    expect(afterTruncate.text).toBe("重置后日志\n");

    // Verify no persistent file handles block deletion on Windows
    await expect(fs.unlink(logPath)).resolves.toBeUndefined();
  });

  it("buffers partial JSONL trailing lines and detects file truncation", async () => {
    const dir = await makeTempDir("agy-tailer-jsonl-");
    const jsonlPath = path.join(dir, "transcript.jsonl");

    await fs.writeFile(jsonlPath, '{"step_index":1}\n{"step_index":2', "utf8");
    const tailer = new LogTailer();

    const first = await tailer.readJsonlIncremental(jsonlPath);
    expect(first.lines).toEqual(['{"step_index":1}']);
    expect(first.truncated).toBe(false);

    await fs.appendFile(jsonlPath, "}\n", "utf8");
    const second = await tailer.readJsonlIncremental(jsonlPath);
    expect(second.lines).toEqual(['{"step_index":2}']);

    await fs.writeFile(jsonlPath, '{"step_index":9}\n', "utf8");
    const reset = await tailer.readJsonlIncremental(jsonlPath);
    expect(reset.truncated).toBe(true);
    expect(reset.lines).toEqual(['{"step_index":9}']);
  });

  it("tracks log byte growth rate, quiet duration, and evicts stale cursors", async () => {
    const dir = await makeTempDir("agy-tailer-stat-");
    const logPath = path.join(dir, "task-5.log");
    await fs.writeFile(logPath, "init\n", "utf8");

    const tailer = new LogTailer();
    const t0 = Date.now();
    const s0 = await tailer.statLogFile(logPath, t0);
    expect(s0.exists).toBe(true);
    expect(s0.size).toBe(5);

    await fs.appendFile(logPath, "a".repeat(2000), "utf8");
    const s1 = await tailer.statLogFile(logPath, t0 + 1000);
    expect(s1.size).toBe(2005);
    expect(s1.recentBytesPerSec).toBe(2000);
    expect(s1.quietDurationMs).toBe(0);

    const s2 = await tailer.statLogFile(logPath, t0 + 5000);
    expect(s2.recentBytesPerSec).toBe(0);
    expect(s2.quietDurationMs).toBe(4000);

    tailer.evictExcept(new Set<string>());
    const s3 = await tailer.statLogFile(logPath, t0 + 6000);
    expect(s3.recentBytesPerSec).toBe(0);
  });

  it("aligns UTF-8 start offsets across 1..3 continuation bytes", () => {
    const charBuf = Buffer.from("中a", "utf8"); // [0xE4, 0xB8, 0xAD, 0x61]
    expect(alignUtf8StartOffset(charBuf)).toBe(0);
    expect(alignUtf8StartOffset(charBuf.subarray(1))).toBe(2);
    expect(alignUtf8StartOffset(charBuf.subarray(2))).toBe(1);

    const emojiBuf = Buffer.from("😀x", "utf8"); // [0xF0, 0x9F, 0x98, 0x80, 0x78]
    expect(alignUtf8StartOffset(emojiBuf.subarray(1))).toBe(3);

    const zhChar = Buffer.from("中", "utf8"); // [0xE4, 0xB8, 0xAD]
    expect(alignUtf8EndTrim(zhChar.subarray(0, 1))).toBe(1);
    expect(alignUtf8EndTrim(zhChar.subarray(0, 2))).toBe(2);
    expect(alignUtf8EndTrim(zhChar)).toBe(0);
    expect(alignUtf8EndTrim(Buffer.from("a😀", "utf8").subarray(0, 4))).toBe(3);
    expect(alignUtf8EndTrim(Buffer.from("a😀", "utf8"))).toBe(0);
  });

  it("back-trims incomplete trailing UTF-8 bytes in follow-mode > 32 KB bursts and resumes cleanly", async () => {
    const brainRoot = await makeTempDir("agy-tailer-follow-utf8-");
    const logDir = path.join(brainRoot, "conv-follow", ".system_generated", "tasks");
    await fs.mkdir(logDir, { recursive: true });
    const logPath = path.join(logDir, "task-1.log");

    // 32768 % 3 === 2, so 12000 3-byte Chinese characters (36000 bytes) split mid-codepoint at 32 KB.
    const burstText = "中".repeat(12000);
    await fs.writeFile(logPath, burstText, "utf8");

    const follow1 = await readLogTailWindow({
      brainRoot,
      request: { logPath, mode: "follow", cursorOffset: 0 },
    });
    expect(follow1.ok).toBe(true);
    expect(follow1.startOffset).toBe(0);
    expect(follow1.endOffset).toBe(32766);
    expect(follow1.content.includes("\uFFFD")).toBe(false);

    const follow2 = await readLogTailWindow({
      brainRoot,
      request: { logPath, mode: "follow", cursorOffset: follow1.endOffset },
    });
    expect(follow2.ok).toBe(true);
    expect(follow2.startOffset).toBe(32766);
    expect(follow2.endOffset).toBe(36000);
    expect(follow2.content.includes("\uFFFD")).toBe(false);
    expect(follow1.content + follow2.content).toBe(burstText);
  });

  it("reads 5 MB multi-byte UTF-8 logs within < 64 KB budget across tail/earlier/follow and blocks path traversal", async () => {
    const brainRoot = await makeTempDir("agy-tailer-5mb-");
    const logDir = path.join(brainRoot, "conv-big", ".system_generated", "tasks");
    await fs.mkdir(logDir, { recursive: true });
    const logPath = path.join(logDir, "task-12.log");

    // Construct ~5 MB file containing 3-byte Chinese characters
    const lineUnit = "部署进度日志条目-0123456789-abcdef\n";
    const repeatChunk = Buffer.from(lineUnit.repeat(200), "utf8"); // ~8.8 KB per chunk
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < 5 * 1024 * 1024) {
      chunks.push(repeatChunk);
      total += repeatChunk.length;
    }
    await fs.writeFile(logPath, Buffer.concat(chunks));

    const startedMs = performance.now();
    const tailRes = await readLogTailWindow({
      brainRoot,
      request: { logPath, mode: "tail" },
    });
    const elapsedMs = performance.now() - startedMs;

    expect(tailRes.ok).toBe(true);
    expect(tailRes.hasEarlier).toBe(true);
    expect(tailRes.content.includes("\uFFFD")).toBe(false);
    expect(tailRes.totalBytes).toBeGreaterThan(5 * 1024 * 1024);
    expect(Buffer.byteLength(JSON.stringify(tailRes), "utf8")).toBeLessThan(
      MAX_LOG_TAIL_RESPONSE_BYTES,
    );
    expect(elapsedMs).toBeLessThan(250);

    // Load earlier 32 KB window aligned cleanly to UTF-8 boundaries
    const earlierRes = await readLogTailWindow({
      brainRoot,
      request: { logPath, mode: "earlier", cursorOffset: tailRes.prevOffset },
    });
    expect(earlierRes.ok).toBe(true);
    expect(earlierRes.endOffset).toBe(tailRes.prevOffset);
    expect(earlierRes.hasEarlier).toBe(true);
    expect(earlierRes.content.includes("\uFFFD")).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(earlierRes), "utf8")).toBeLessThan(
      MAX_LOG_TAIL_RESPONSE_BYTES,
    );

    // Follow newly appended bytes
    await fs.appendFile(logPath, "TAIL_APPENDED_OK\n", "utf8");
    const followRes = await readLogTailWindow({
      brainRoot,
      request: { logPath, mode: "follow", cursorOffset: tailRes.endOffset },
    });
    expect(followRes.ok).toBe(true);
    expect(followRes.truncated).toBe(false);
    expect(followRes.content).toBe("TAIL_APPENDED_OK\n");

    // Truncated follow reloads cleanly from byte 0
    await fs.writeFile(logPath, "ROTATED_LOG\n", "utf8");
    const rotatedFollow = await readLogTailWindow({
      brainRoot,
      request: { logPath, mode: "follow", cursorOffset: followRes.endOffset },
    });
    expect(rotatedFollow.ok).toBe(true);
    expect(rotatedFollow.truncated).toBe(true);
    expect(rotatedFollow.content).toBe("ROTATED_LOG\n");

    // Path traversal checks
    expect(isPathWithinRoot(logPath, brainRoot)).toBe(true);
    expect(isPathWithinRoot(`${brainRoot}-sibling/secret.log`, brainRoot)).toBe(false);

    const traversalPaths = [
      path.join(brainRoot, "..", "..", "Windows", "System32", "drivers", "etc", "hosts"),
      "C:\\other\\secret.txt",
      `${logPath}\0.txt`,
      `${brainRoot}-evil/task-1.log`,
    ];

    for (const badPath of traversalPaths) {
      const denied = await readLogTailWindow({
        brainRoot,
        request: { logPath: badPath, mode: "tail" },
      });
      expect(denied.ok).toBe(false);
      expect(denied.errorCode).toBe("PATH_OUTSIDE_BRAIN_ROOT");
    }
  });
});
