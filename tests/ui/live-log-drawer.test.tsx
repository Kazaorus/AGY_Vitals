import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAnsiLine, type TelemetryTask } from "../../src/shared";
import { AnsiLogLine } from "../../src/ui/components/AnsiLogLine";
import { LiveLogDrawer, type LiveLogDrawerProps } from "../../src/ui/components/LiveLogDrawer";

const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");

afterEach(() => {
  cleanup();
  if (originalExecCommandDescriptor) {
    Object.defineProperty(document, "execCommand", originalExecCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
  vi.restoreAllMocks();
});

const SAMPLE_LOG_PATH =
  "C:\\Users\\Alice Smith\\.gemini\\antigravity\\brain\\conv-1\\tasks\\task-1.log";

function makeTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return {
    taskKey: "conv-1:step-1",
    conversationId: "conv-1111-2222-3333",
    taskStepIndex: 1,
    title: "Build & Verify",
    commandLine: "npm run build",
    status: "running",
    logPath: SAMPLE_LOG_PATH,
    logExists: true,
    logBytes: 163_840,
    quietDurationMs: 1_500,
    recentBytesPerSec: 2_048,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "running",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function renderDrawer(overrides: Partial<LiveLogDrawerProps> = {}) {
  const defaultProps: LiveLogDrawerProps = {
    task: makeTask(),
    surface: "aux_pane",
    layoutMode: "bottom",
    content: "Line 1 normal output\n\x1b[32mLine 2 green ok\x1b[0m\n",
    startOffset: 131_072,
    endOffset: 163_840,
    totalBytes: 163_840,
    hasEarlier: true,
    truncated: false,
    loadingInitial: false,
    loadingEarlier: false,
    errorCode: null,
    autoFollow: true,
    wrapLines: true,
    pendingNewBytes: 0,
    onAutoFollowChange: vi.fn(),
    onLoadEarlier: vi.fn(),
    onRefresh: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };

  return {
    props: defaultProps,
    ...render(<LiveLogDrawer {...defaultProps} />),
  };
}

describe("AnsiLogLine SGR 16-color mapping and semantic severity", () => {
  it("renders dual-theme ANSI 16 colors, bold as font-semibold, dim, and zero dangerouslySetInnerHTML", () => {
    const parsed = parseAnsiLine(
      "\x1b[35mmagenta\x1b[0m \x1b[36mcyan\x1b[0m \x1b[1mbold\x1b[0m \x1b[2mdim\x1b[0m \x1b[41mbg-ignored\x1b[0m <script>alert(1)</script>",
      4,
    );

    const { container } = render(<AnsiLogLine line={parsed} wrapLines={true} />);

    expect(screen.getByText("magenta").className).toContain("text-ansi-magenta");
    expect(screen.getByText("cyan").className).toContain("text-ansi-cyan");
    expect(screen.getByText("bold").className).toContain("font-semibold");
    expect(screen.getByText("bold").className).not.toContain("font-bold");
    expect(screen.getByText("dim").className).toContain("text-fg-2");
    expect(screen.getByText("dim").className).toContain("opacity-75");
    expect(screen.getByText(/<script>alert\(1\)<\/script>/).tagName).toBe("SPAN");
    expect(container.querySelector("script")).toBeNull();
  });

  it("highlights ERROR/stderr and WARN rows with non-color cues and accessible labels", () => {
    const errLine = parseAnsiLine("[stderr] FATAL: Connection refused", 12);
    const warnLine = parseAnsiLine("WARN: Deprecated option detected", 13);

    const { rerender } = render(<AnsiLogLine line={errLine} wrapLines={true} />);
    const errRow = screen.getByLabelText("Error log line");
    expect(errRow.className).toContain("bg-status-err-bg");
    expect(errRow.className).toContain("border-l-4");
    expect(errRow.className).toContain("border-status-err");
    expect(screen.getByText("ERR")).toBeTruthy();

    rerender(<AnsiLogLine line={warnLine} wrapLines={true} />);
    const warnRow = screen.getByLabelText("Warning log line");
    expect(warnRow.className).toContain("bg-status-warn-bg");
    expect(warnRow.className).toContain("border-status-warn");
    expect(screen.getByText("WARN")).toBeTruthy();
  });
});

describe("LiveLogDrawer pagination, Auto-Follow, redaction copy, and Backstops", () => {
  it("handles explicit Load Earlier 32 KB pagination, disabled states, and truncation notice (D-04)", () => {
    const onLoadEarlier = vi.fn();
    const { rerender, props } = renderDrawer({ onLoadEarlier });

    expect(
      screen.getByText("Showing 128.0 KB – 160.0 KB of 160.0 KB · 128.0 KB earlier"),
    ).toBeTruthy();
    const loadBtn = screen.getByRole("button", { name: "Load Earlier 32 KB" });
    fireEvent.click(loadBtn);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);

    rerender(<LiveLogDrawer {...props} loadingEarlier={true} />);
    const loadingBtn = screen.getByRole("button", {
      name: "Loading Earlier 32 KB…",
    }) as HTMLButtonElement;
    expect(loadingBtn.disabled).toBe(true);

    rerender(
      <LiveLogDrawer
        {...props}
        startOffset={0}
        endOffset={32_768}
        hasEarlier={false}
        truncated={true}
      />,
    );
    const startBtn = screen.getByRole("button", {
      name: "Start of Log Reached",
    }) as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);
    expect(screen.getByText("Showing 0 B – 32.0 KB (Start of log)")).toBeTruthy();
    expect(screen.getByText("Log file rotated or truncated — reloaded from byte 0.")).toBeTruthy();
  });

  it("pauses Auto-Follow on manual upward scroll, shows Resume pill with pending delta, and toggles Wrap (D-06)", () => {
    const onAutoFollowChange = vi.fn();
    const { rerender, props } = renderDrawer({ onAutoFollowChange });

    expect(screen.getByText("Following")).toBeTruthy();
    const lineText = screen.getByText("Line 1 normal output").parentElement;
    expect(lineText?.className).toContain("whitespace-pre-wrap");
    expect(lineText?.className).toContain("break-all");

    const viewport = screen.getByTestId("live-log-viewport");
    Object.defineProperty(viewport, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(viewport, "clientHeight", { value: 300, configurable: true });
    Object.defineProperty(viewport, "scrollTop", {
      value: 100,
      writable: true,
      configurable: true,
    });
    fireEvent.scroll(viewport);

    expect(onAutoFollowChange).toHaveBeenCalledWith(false);

    rerender(<LiveLogDrawer {...props} autoFollow={false} pendingNewBytes={12_698} />);
    expect(screen.getByText("Paused")).toBeTruthy();
    const resumeBtn = screen.getByRole("button", { name: "Resume Auto-Follow (+12.4 KB)" });
    fireEvent.click(resumeBtn);
    expect(onAutoFollowChange).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole("button", { name: "Toggle Line Wrap" }));
    const unwrappedLine = screen.getByText("Line 1 normal output").parentElement;
    expect(unwrappedLine?.className).toContain("whitespace-pre");
    expect(unwrappedLine?.className).not.toContain("whitespace-pre-wrap");
    expect(viewport.className).toContain("overflow-x-auto");
  });

  it("displays unredacted local path in UI while redacting <USER> and secrets on Copy Redacted Log with sandbox fallback (D-06)", async () => {
    const sensitiveContent =
      "Reading C:\\Users\\Alice Smith\\project\\app.ts\nAuthorization: Bearer top-secret-token-123456\n";
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const { rerender, props } = renderDrawer({ content: sensitiveContent });

    const localPathNode = screen.getByTitle(SAMPLE_LOG_PATH);
    expect(localPathNode.textContent).toBe(SAMPLE_LOG_PATH);
    expect(screen.getByText("task-1")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Redacted Log" }));
    });

    expect(writeTextMock).toHaveBeenCalledTimes(1);
    const copiedText = writeTextMock.mock.calls[0][0] as string;
    expect(copiedText).toContain("C:\\Users\\<USER>\\project\\app.ts");
    expect(copiedText).not.toContain("Alice Smith");
    expect(copiedText).not.toContain("top-secret-token-123456");
    expect(copiedText).toContain("<REDACTED>");
    expect(screen.getByText("Copied Redacted Log")).toBeTruthy();

    writeTextMock.mockRejectedValueOnce(new Error("NotAllowedError"));
    rerender(<LiveLogDrawer {...props} content={sensitiveContent} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Redacted Log" }));
    });

    await waitFor(() => {
      expect(
        screen.getByText(
          /Clipboard write blocked by iframe sandbox\. Select the redacted log text/,
        ),
      ).toBeTruthy();
    });
    const fallbackTextarea = screen.getByLabelText(
      "Redacted log fallback preview",
    ) as HTMLTextAreaElement;
    expect(fallbackTextarea.readOnly).toBe(true);
    expect(fallbackTextarea.value).toContain("<USER>");
    expect(fallbackTextarea.value).not.toContain("Alice Smith");
    expect(fallbackTextarea.value).not.toContain("top-secret-token-123456");

    const dismissBtn = screen.getByRole("button", { name: "Dismiss Notice" });
    fireEvent.click(dismissBtn);
    expect(screen.queryByTestId("drawer-clipboard-fallback")).toBeNull();
  });

  it("unifies external and local clipboard fallback inside the drawer with Dismiss Notice and prevents header badge overlap", async () => {
    const writeTextMock = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
    const execCommandMock = vi.fn().mockReturnValue(false);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: execCommandMock,
      configurable: true,
    });

    const onDismissClipboardFallback = vi.fn();
    const { rerender, props } = renderDrawer({
      task: makeTask({
        status: "completed",
        title: "Long Running Verification Command Title That Must Truncate Cleanly",
        health: {
          healthState: "DONE",
          wakeupNeeded: false,
          probeMode: "win32_cim",
          probeConfidence: "high",
          listeningPorts: [],
          consecutiveZeroGrowth: 0,
          evaluatedAt: "2026-11-28T10:02:00.000Z",
        },
      }),
      clipboardFallback: {
        label: "Redacted JSON report fallback preview",
        text: '{"healthState":"DONE"}',
      },
      onDismissClipboardFallback,
    });

    // Header left metadata container enforces basis-[280px] + overflow-hidden so Done badge never overlaps Following.
    const titleEl = screen.getByRole("heading", { level: 3 });
    const titleRow = titleEl.parentElement;
    const leftMetaCol = titleRow?.parentElement;
    expect(titleRow?.className).toContain("overflow-hidden");
    expect(leftMetaCol?.className).toContain("min-w-[min(100%,260px)]");
    expect(leftMetaCol?.className).toContain("basis-[280px]");
    expect(leftMetaCol?.className).toContain("overflow-hidden");

    // External fallback box renders inside the drawer with a working Dismiss Notice button.
    expect(screen.getAllByTestId("drawer-clipboard-fallback")).toHaveLength(1);
    const jsonFallback = screen.getByLabelText(
      "Redacted JSON report fallback preview",
    ) as HTMLTextAreaElement;
    expect(jsonFallback.value).toBe('{"healthState":"DONE"}');

    fireEvent.click(screen.getByRole("button", { name: "Dismiss Notice" }));
    expect(onDismissClipboardFallback).toHaveBeenCalledTimes(1);

    // Clicking Copy Redacted Log dismisses external fallback and shows only ONE fallback box.
    onDismissClipboardFallback.mockClear();
    rerender(
      <LiveLogDrawer
        {...props}
        clipboardFallback={{
          label: "Redacted Markdown report fallback preview",
          text: "## Report",
        }}
        onDismissClipboardFallback={onDismissClipboardFallback}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Redacted Log" }));
    });
    expect(onDismissClipboardFallback).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId("drawer-clipboard-fallback")).toHaveLength(1);
    expect(screen.getByLabelText("Redacted log fallback preview")).toBeTruthy();
  });

  it("enforces inline height cap, drawer roles, Escape close, empty/error states, and unbroken 2000-char line Backstops (D-07)", () => {
    const onClose = vi.fn();
    const { rerender, props } = renderDrawer({
      surface: "inline",
      layoutMode: "inline",
      inlineMaxHeightPx: 240,
      onClose,
    });

    const inlineDrawer = screen.getByRole("region", { name: "Live Log Drawer" });
    expect(inlineDrawer.style.maxHeight).toBe("240px");
    expect(screen.queryByRole("button", { name: "Expand Full Height" })).toBeNull();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <LiveLogDrawer
        {...props}
        surface="aux_pane"
        layoutMode="bottom"
        totalBytes={0}
        content=""
        hasEarlier={false}
      />,
    );
    const auxDrawer = screen.getByRole("complementary", { name: "Live Log Drawer" });
    expect(auxDrawer.getAttribute("data-expanded")).toBe("false");
    expect(auxDrawer.className).toContain("max-h-[360px]");
    fireEvent.click(screen.getByRole("button", { name: "Expand Full Height" }));
    expect(auxDrawer.getAttribute("data-expanded")).toBe("true");
    expect(auxDrawer.className).toContain("max-h-[75vh]");
    expect(screen.getByRole("button", { name: "Restore Drawer Height" })).toBeTruthy();
    expect(screen.getByText("Log File Is Empty")).toBeTruthy();

    rerender(
      <LiveLogDrawer
        {...props}
        surface="aux_pane"
        layoutMode="bottom"
        errorCode="ENOENT"
        content=""
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("Unable to read task log (ENOENT).");

    const unbroken2000Chars = `{"payload":"${"x".repeat(2000)}"}`;
    rerender(
      <LiveLogDrawer
        {...props}
        surface="aux_pane"
        layoutMode="bottom"
        errorCode={null}
        content={unbroken2000Chars}
        wrapLines={true}
      />,
    );
    const longSpanParent = screen.getByText(unbroken2000Chars).parentElement;
    expect(longSpanParent?.className).toContain("break-all");
    expect(longSpanParent?.className).toContain("whitespace-pre-wrap");
  });

  it("renders calm neutral empty state when logExists is false instead of red FILE_NOT_FOUND alert, while preserving red alert when logExists is true", () => {
    const onRefresh = vi.fn();
    const { rerender, props } = renderDrawer({
      task: makeTask({ logExists: false, logBytes: 0 }),
      surface: "aux_pane",
      layoutMode: "bottom",
      errorCode: "FILE_NOT_FOUND",
      content: "",
      totalBytes: 0,
      hasEarlier: false,
      onRefresh,
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Unable to read task log/)).toBeNull();
    expect(screen.getByText("No Log Output Yet")).toBeTruthy();
    expect(
      screen.getByText(
        "No log output yet — this task has not written a log file to disk yet. Output will stream here automatically once available.",
      ),
    ).toBeTruthy();

    rerender(
      <LiveLogDrawer
        {...props}
        task={makeTask({ logExists: false, logBytes: 0 })}
        errorCode={null}
        content=""
        totalBytes={0}
        hasEarlier={false}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("No Log Output Yet")).toBeTruthy();

    rerender(
      <LiveLogDrawer
        {...props}
        task={makeTask({ logExists: true, logBytes: 4096 })}
        errorCode="FILE_NOT_FOUND"
        content=""
        totalBytes={0}
        hasEarlier={false}
        onRefresh={onRefresh}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Unable to read task log (FILE_NOT_FOUND).");
    fireEvent.click(screen.getByRole("button", { name: "Refresh Telemetry" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("defaults inline layoutMode maxHeight to 260px and resyncs wrapLines when switching tasks (Phase 5)", () => {
    const taskA = makeTask({ taskKey: "conv-1:step-1", title: "Task Alpha" });
    const taskB = makeTask({ taskKey: "conv-1:step-2", title: "Task Beta" });

    const { rerender, props } = renderDrawer({
      task: taskA,
      surface: "inline",
      layoutMode: "inline",
      inlineMaxHeightPx: undefined,
      wrapLines: true,
    });

    const inlineDrawer = screen.getByRole("region", { name: "Live Log Drawer" });
    expect(inlineDrawer.style.maxHeight).toBe("260px");

    const wrapBtn = screen.getByRole("button", { name: "Toggle Line Wrap" });
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(wrapBtn);
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");

    rerender(
      <LiveLogDrawer
        {...props}
        task={taskB}
        surface="inline"
        layoutMode="inline"
        inlineMaxHeightPx={undefined}
        wrapLines={true}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Toggle Line Wrap" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("renders Copy JSON Report and Open Raw Log header actions when enabled (Phase 6 D-07 / RESC-02)", () => {
    const onCopyJsonReport = vi.fn();
    const onOpenRawLog = vi.fn();

    const { rerender, props } = renderDrawer({
      task: makeTask({
        logFileUri:
          "file:///C:/Users/Alice%20Smith/.gemini/antigravity/brain/conv-1/tasks/task-1.log",
      }),
      onCopyJsonReport,
      copiedJsonFeedback: false,
      canOpenRawLog: true,
      onOpenRawLog,
    });

    const jsonBtn = screen.getByRole("button", { name: "Copy JSON Report" });
    expect(jsonBtn.textContent).toContain("Copy JSON");
    fireEvent.click(jsonBtn);
    expect(onCopyJsonReport).toHaveBeenCalledTimes(1);

    const openRawBtn = screen.getByRole("button", { name: "Open Raw Log" });
    fireEvent.click(openRawBtn);
    expect(onOpenRawLog).toHaveBeenCalledTimes(1);

    rerender(
      <LiveLogDrawer
        {...props}
        copiedJsonFeedback={true}
        canOpenRawLog={false}
        onCopyJsonReport={onCopyJsonReport}
        onOpenRawLog={onOpenRawLog}
      />,
    );
    expect(screen.getByRole("button", { name: "Copy JSON Report" }).textContent).toContain(
      "Copied JSON",
    );
    expect(screen.queryByRole("button", { name: "Open Raw Log" })).toBeNull();
  });

  it("disambiguates subagent task-N header badge with 4-char conversation prefix and taskKey tooltip", () => {
    const { rerender, props } = renderDrawer({
      task: makeTask({
        taskKey: "root-1111/task-5",
        conversationId: "root-1111",
        taskStepIndex: 5,
        parentConversationId: undefined,
      }),
    });

    const rootLeaf = screen.getByText("task-5");
    const rootBadge = rootLeaf.closest("span[title]") as HTMLElement;
    expect(rootBadge.getAttribute("title")).toBe("root-1111/task-5");
    expect(rootBadge.textContent).toBe("task-5");

    rerender(
      <LiveLogDrawer
        {...props}
        task={makeTask({
          taskKey: "9b8c7d6e-sub/task-5",
          conversationId: "9b8c7d6e-sub",
          parentConversationId: "root-1111",
          taskStepIndex: 5,
        })}
      />,
    );

    const subLeaf = screen.getByText("task-5");
    const subBadge = subLeaf.closest("span[title]") as HTMLElement;
    expect(subBadge.getAttribute("title")).toBe("9b8c7d6e-sub/task-5");
    expect(subBadge.textContent).toBe("9b8c/task-5");
    expect(within(subBadge).getByText("9b8c/").getAttribute("aria-hidden")).toBe("true");
  });

  it("renders lightweight info banners for opaque boundary (D-04) and exitDeliveryPending (D-10)", () => {
    const { rerender, props } = renderDrawer({
      task: makeTask({
        status: "silent",
        health: {
          healthState: "SILENT_COMPUTING",
          boundaryKind: "wsl_vm",
          exitDeliveryPending: true,
          wakeupNeeded: false,
          probeMode: "win32_cim",
          probeConfidence: "medium",
          listeningPorts: [],
          consecutiveZeroGrowth: 1,
          evaluatedAt: "2026-12-23T01:00:00.000Z",
        },
      }),
    });

    const boundaryBanner = screen.getByTestId("drawer-boundary-hint");
    expect(boundaryBanner.textContent).toBe("WSL2 proxy boundary (guest activity opaque)");
    expect(boundaryBanner.className).toContain("bg-status-info-bg");
    expect(boundaryBanner.className).toContain("text-status-info");

    const pendingBanner = screen.getByTestId("drawer-exit-pending-hint");
    expect(pendingBanner.textContent).toBe("Exit delivery pending (session busy)");
    expect(pendingBanner.className).toContain("bg-status-info-bg");
    expect(pendingBanner.className).toContain("text-status-info");

    rerender(
      <LiveLogDrawer
        {...props}
        task={makeTask({
          status: "silent",
          health: {
            healthState: "SILENT_COMPUTING",
            boundaryKind: "none",
            exitDeliveryPending: false,
            wakeupNeeded: false,
            probeMode: "win32_cim",
            probeConfidence: "high",
            listeningPorts: [],
            consecutiveZeroGrowth: 0,
            evaluatedAt: "2026-12-23T01:00:00.000Z",
          },
        })}
      />,
    );

    expect(screen.queryByTestId("drawer-boundary-hint")).toBeNull();
    expect(screen.queryByTestId("drawer-exit-pending-hint")).toBeNull();
  });

  it("renders structured WSL2 guest evidence when probeStatus is ok and soft fallback otherwise (D-08)", () => {
    const { props, rerender } = renderDrawer({
      task: makeTask({
        status: "silent",
        health: {
          healthState: "SILENT_COMPUTING",
          boundaryKind: "wsl_vm",
          wakeupNeeded: false,
          probeMode: "win32_cim",
          probeConfidence: "high",
          listeningPorts: [],
          consecutiveZeroGrowth: 0,
          evaluatedAt: "2026-12-24T12:00:00.000Z",
          wslGuest: {
            probeStatus: "ok",
            verdict: "remote_wait",
            distro: "Ubuntu",
            leafPid: 5123,
            leafComm: "python3",
            wchan: "do_poll",
            stdinKind: "dev_null",
            establishedTcpCount: 2,
            sampledAt: "2026-12-24T12:00:00.000Z",
            consecutiveZeroGrowth: 1,
          },
        },
      }),
    });

    const okSummary = screen.getByText(/WSL2 Ubuntu/).textContent ?? "";
    expect(okSummary).toContain("WSL2 Ubuntu");
    expect(okSummary).toContain("python3 (PID 5123)");
    expect(okSummary).toContain("wchan do_poll");
    expect(okSummary).toContain("stdin dev_null");
    expect(okSummary).toContain("2 TCP");

    rerender(
      <LiveLogDrawer
        {...props}
        task={makeTask({
          status: "silent",
          health: {
            healthState: "SILENT_COMPUTING",
            boundaryKind: "wsl_vm",
            wakeupNeeded: false,
            probeMode: "win32_cim",
            probeConfidence: "medium",
            listeningPorts: [],
            consecutiveZeroGrowth: 1,
            evaluatedAt: "2026-12-24T12:00:00.000Z",
            wslGuest: {
              probeStatus: "timeout",
              verdict: "inconclusive",
              sampledAt: "2026-12-24T12:00:00.000Z",
              consecutiveZeroGrowth: 0,
            },
          },
        })}
      />,
    );

    expect(
      screen.getByText(/WSL2 probe fallback \(timeout\); keeping cross-boundary guard/),
    ).not.toBeNull();
  });
});
