import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyLogLineSeverity,
  parseAnsiLine,
  parseAnsiLogText,
  redactLogForCopy,
  stripAnsiAndControl,
} from "../../src/shared/index";

describe("parseAnsiLine and parseAnsiLogText (SGR 16-color & styles)", () => {
  it("parses standard 16 foreground colors, bold, dim, reset, and compound SGR parameters", () => {
    const line = parseAnsiLine(
      "\x1b[1;31mERR\x1b[22;32mOK\x1b[2;96mCYAN\x1b[0mPLAIN\x1b[97mBRIGHT\x1b[39mDEF",
      7,
    );

    expect(line.lineNumber).toBe(7);
    expect(line.plainText).toBe("ERROKCYANPLAINBRIGHTDEF");
    expect(line.spans).toEqual([
      { text: "ERR", color: "red", bold: true, dim: false },
      { text: "OK", color: "green", bold: false, dim: false },
      { text: "CYAN", color: "brightCyan", bold: false, dim: true },
      { text: "PLAIN", color: "default", bold: false, dim: false },
      { text: "BRIGHT", color: "brightWhite", bold: false, dim: false },
      { text: "DEF", color: "default", bold: false, dim: false },
    ]);
  });

  it("ignores background SGR codes (40-47, 49, 100-107) and skips extended 256/RGB color params", () => {
    const line = parseAnsiLine(
      "\x1b[41;33mWARN_BG\x1b[107;94mINFO_BG\x1b[49m\x1b[38;2;1;2;3mRGB\x1b[0m",
    );

    expect(line.plainText).toBe("WARN_BGINFO_BGRGB");
    expect(line.spans).toEqual([
      { text: "WARN_BG", color: "yellow", bold: false, dim: false },
      { text: "INFO_BGRGB", color: "brightBlue", bold: false, dim: false },
    ]);
  });

  it("handles all standard 30-37 and bright 90-97 colors and empty lines cleanly", () => {
    const standard = parseAnsiLine(
      "\x1b[30m0\x1b[31m1\x1b[32m2\x1b[33m3\x1b[34m4\x1b[35m5\x1b[36m6\x1b[37m7\x1b[0m",
    );
    expect(standard.spans.map((s) => s.color)).toEqual([
      "black",
      "red",
      "green",
      "yellow",
      "blue",
      "magenta",
      "cyan",
      "white",
    ]);

    const bright = parseAnsiLine(
      "\x1b[90m0\x1b[91m1\x1b[92m2\x1b[93m3\x1b[94m4\x1b[95m5\x1b[96m6\x1b[97m7\x1b[0m",
    );
    expect(bright.spans.map((s) => s.color)).toEqual([
      "brightBlack",
      "brightRed",
      "brightGreen",
      "brightYellow",
      "brightBlue",
      "brightMagenta",
      "brightCyan",
      "brightWhite",
    ]);

    const empty = parseAnsiLine("");
    expect(empty.spans).toEqual([]);
    expect(empty.plainText).toBe("");
    expect(empty.severity).toBe("normal");
  });

  it("splits multi-line logs without creating a phantom trailing line for trailing LF", () => {
    const lines = parseAnsiLogText("\x1b[32mfirst\x1b[0m\r\nsecond\n", 10);
    expect(lines).toHaveLength(2);
    expect(lines[0].lineNumber).toBe(10);
    expect(lines[0].plainText).toBe("first");
    expect(lines[1].lineNumber).toBe(11);
    expect(lines[1].plainText).toBe("second");
    expect(parseAnsiLogText("")).toEqual([]);
  });
});

describe("stripAnsiAndControl and carriage-return collapsing", () => {
  it("strips non-SGR CSI, OSC titles/hyperlinks, charset escapes, and C0 control chars", () => {
    const raw =
      "\x1b]0;Build Terminal\x07\x1b]8;;https://example.com\x1b\\Link\x1b]8;;\x1b\\" +
      "\x1b[2J\x1b[H\x1b[?25l\x1b[2K\x1b(B\x00\x07\x1b[32mReady\x1b[0m";

    const parsed = parseAnsiLine(raw);
    expect(parsed.plainText).toBe("LinkReady");
    expect(parsed.spans).toEqual([
      { text: "Link", color: "default", bold: false, dim: false },
      { text: "Ready", color: "green", bold: false, dim: false },
    ]);
    expect(parsed.plainText).not.toContain("\x1b");
    expect(stripAnsiAndControl(raw)).toBe("LinkReady");
  });

  it("collapses carriage-return terminal overwrites to the final non-empty segment while keeping SGR continuity", () => {
    const progress = parseAnsiLine("\x1b[33mProgress: 10%\rProgress: 50%\rProgress: 100%\x1b[0m");
    expect(progress.plainText).toBe("Progress: 100%");
    expect(progress.spans).toEqual([
      { text: "Progress: 100%", color: "yellow", bold: false, dim: false },
    ]);

    const trailingCr = parseAnsiLine("Final state\r");
    expect(trailingCr.plainText).toBe("Final state");
  });
});

describe("classifyLogLineSeverity", () => {
  it("classifies explicit stderr and ERROR/FATAL/CRITICAL/PANIC/Exception lines as error", () => {
    expect(classifyLogLineSeverity("normal stdout line", true)).toEqual({
      severity: "error",
      isStderr: true,
    });
    expect(classifyLogLineSeverity("[stderr] permission denied")).toEqual({
      severity: "error",
      isStderr: true,
    });
    expect(classifyLogLineSeverity("stderr: socket hang up")).toEqual({
      severity: "error",
      isStderr: true,
    });
    expect(classifyLogLineSeverity("[FATAL] out of memory")).toEqual({
      severity: "error",
      isStderr: false,
    });
    expect(classifyLogLineSeverity("TypeError: NullPointerException at line 12")).toEqual({
      severity: "error",
      isStderr: false,
    });
    expect(classifyLogLineSeverity("UnhandledPromiseRejection in worker")).toEqual({
      severity: "error",
      isStderr: false,
    });
  });

  it("classifies WARN/WARNING/DEPRECATED as warn unless error takes precedence", () => {
    expect(classifyLogLineSeverity("[WARN] deprecated option")).toEqual({
      severity: "warn",
      isStderr: false,
    });
    expect(classifyLogLineSeverity("WARNING: slow disk")).toEqual({
      severity: "warn",
      isStderr: false,
    });
    expect(classifyLogLineSeverity("[ERROR] deprecated API failed")).toEqual({
      severity: "error",
      isStderr: false,
    });
    expect(classifyLogLineSeverity("[INFO] build succeeded")).toEqual({
      severity: "normal",
      isStderr: false,
    });
  });
});

describe("real spike ANSI fixture regression", () => {
  it("parses task-log-ansi-sample.log cleanly with zero ESC leaks, collapsed progress, and severity tags", () => {
    const fixturePath = resolve(process.cwd(), "tests/fixtures/telemetry/task-log-ansi-sample.log");
    const rawFixture = readFileSync(fixturePath, "utf8");
    const lines = parseAnsiLogText(rawFixture);

    expect(lines).toHaveLength(11);
    for (const line of lines) {
      expect(line.plainText).not.toContain("\x1b");
      expect(line.plainText).not.toContain("\x07");
    }

    expect(lines[0].spans[0]?.color).toBe("cyan");
    expect(lines[1].spans[0]).toEqual({
      text: "Step 1/3:",
      color: "blue",
      bold: true,
      dim: false,
    });
    expect(lines[2].spans[0]?.dim).toBe(true);
    expect(lines[4].severity).toBe("warn");
    expect(lines[5].severity).toBe("error");
    expect(lines[6].spans[0]?.color).toBe("brightBlack");
    expect(lines[8].plainText).toBe("Progress: 100%");
    expect(lines[9].spans.map((s) => s.color)).toContain("magenta");
    expect(lines[9].spans.map((s) => s.color)).toContain("cyan");
    expect(lines[10].plainText).toBe("Done");

    const redacted = redactLogForCopy(lines.map((l) => l.plainText).join("\n"));
    expect(redacted).not.toContain("alice");
    expect(redacted).toContain("C:\\Users\\<USER>\\");
  });
});
