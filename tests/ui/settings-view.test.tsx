import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_UI_PREFS, type UiPrefs } from "../../src/shared";
import { resetLocaleRegistryForTests } from "../../src/shared/i18n";
import { formatValidationErrorCode, SettingsView } from "../../src/ui/components/SettingsView";
import { I18nProvider } from "../../src/ui/i18n/I18nProvider";

afterEach(() => {
  cleanup();
  resetLocaleRegistryForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makePrefs(overrides: Partial<UiPrefs> = {}): UiPrefs {
  return {
    schemaVersion: 1,
    updatedAt: "2026-11-28T09:00:00Z",
    ...DEFAULT_UI_PREFS,
    ...overrides,
  };
}

describe("SettingsView", () => {
  it("renders loading skeleton when loading=true & prefs=null, then renders 4 groups and Phase 6 notice", () => {
    const onBackToTasks = vi.fn();
    const { rerender } = render(
      <SettingsView
        surface="aux_pane"
        prefs={null}
        loading={true}
        saving={false}
        loadError={null}
        saveError={null}
        onBackToTasks={onBackToTasks}
        onReloadPrefs={vi.fn()}
        onUpdatePrefs={vi.fn(async () => true)}
        onResetPrefs={vi.fn(async () => true)}
      />,
    );

    const busyRegion = screen.getByLabelText("Preferences Loading");
    expect(busyRegion.getAttribute("aria-busy")).toBe("true");

    rerender(
      <SettingsView
        surface="global"
        prefs={makePrefs()}
        loading={false}
        saving={false}
        loadError={null}
        saveError={null}
        onBackToTasks={onBackToTasks}
        onReloadPrefs={vi.fn()}
        onUpdatePrefs={vi.fn(async () => true)}
        onResetPrefs={vi.fn(async () => true)}
      />,
    );

    expect(screen.getByRole("heading", { name: "Preferences" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Diagnostics Thresholds" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "View & Log Defaults" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Source-Level Governance" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Auto-Escalate to Model" })).toBeTruthy();

    expect(
      screen.getByText(
        "Applied when opening AGY Vitals. Clicking summary capsules in the main view does not overwrite this default.",
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText(
        "Preference saved to ui-prefs.json; the controlled model auto-escalation engine activates in Phase 6.",
      ),
    ).toBeNull();
    expect(screen.getByLabelText("Task Cooldown (minutes)")).toBeTruthy();
    expect(screen.getByLabelText("Session Cooldown (minutes)")).toBeTruthy();
    expect(screen.getByLabelText("Max Escalations per Session")).toBeTruthy();
    expect(screen.getAllByText("0 = no cooldown")).toHaveLength(2);
    expect(screen.getByText("0 = unlimited")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back to Tasks" }));
    expect(onBackToTasks).toHaveBeenCalledTimes(1);
  });

  it("validates and saves Auto-Escalate cooldown/cap rules (including 0 = unlimited/no cooldown) and resets circuit breaker (D-16)", async () => {
    const onUpdatePrefs = vi.fn(async () => true);
    const onResetEscalation = vi.fn(async () => true);

    render(
      <SettingsView
        surface="aux_pane"
        prefs={makePrefs()}
        loading={false}
        saving={false}
        loadError={null}
        saveError={null}
        onBackToTasks={vi.fn()}
        onReloadPrefs={vi.fn()}
        onUpdatePrefs={onUpdatePrefs}
        onResetPrefs={vi.fn(async () => true)}
        activeConversationId="root-1"
        escalationState={{
          enabled: true,
          countdownSeconds: 5,
          taskCooldownMs: 600_000,
          sessionCooldownMs: 180_000,
          maxPerSession: 3,
          readyCandidates: [],
          sessions: {
            "root-1": {
              rootSessionId: "root-1",
              escalationCount: 3,
              maxPerSession: 3,
              circuitBreakerTripped: true,
            },
          },
        }}
        onResetEscalation={onResetEscalation}
      />,
    );

    const taskInput = screen.getByLabelText("Task Cooldown (minutes)") as HTMLInputElement;
    const sessionInput = screen.getByLabelText("Session Cooldown (minutes)") as HTMLInputElement;
    const maxInput = screen.getByLabelText("Max Escalations per Session") as HTMLInputElement;
    const applyBtn = screen.getByRole("button", {
      name: "Apply Escalation Rules",
    }) as HTMLButtonElement;

    expect(taskInput.value).toBe("10");
    expect(sessionInput.value).toBe("3");
    expect(maxInput.value).toBe("3");
    expect(applyBtn.disabled).toBe(true);

    // Out-of-range validation errors prevent submission.
    fireEvent.change(taskInput, { target: { value: "2000" } });
    expect(
      screen.getByText("Task cooldown must be an integer between 0 and 1440 minutes."),
    ).toBeTruthy();
    expect(applyBtn.disabled).toBe(true);

    fireEvent.change(taskInput, { target: { value: "0" } });
    fireEvent.change(sessionInput, { target: { value: "-1" } });
    expect(
      screen.getByText("Session cooldown must be an integer between 0 and 1440 minutes."),
    ).toBeTruthy();
    expect(applyBtn.disabled).toBe(true);

    fireEvent.change(sessionInput, { target: { value: "0" } });
    fireEvent.change(maxInput, { target: { value: "101" } });
    expect(
      screen.getByText("Max escalations per session must be an integer between 0 and 100."),
    ).toBeTruthy();
    expect(applyBtn.disabled).toBe(true);

    // Setting all three to 0 (no cooldown / unlimited) is valid and persists cleanly.
    fireEvent.change(maxInput, { target: { value: "0" } });
    expect(applyBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(applyBtn);
    });
    expect(onUpdatePrefs).toHaveBeenCalledWith({
      autoEscalateTaskCooldownMs: 0,
      autoEscalateSessionCooldownMs: 0,
      autoEscalateMaxPerSession: 0,
    });

    // Circuit breaker status and Reset Circuit Breaker action.
    expect(screen.getByText("Circuit Breaker: 3 / 3 escalations used")).toBeTruthy();
    expect(screen.getByText("Limit Reached")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reset Circuit Breaker" }));
    });
    expect(onResetEscalation).toHaveBeenCalledWith("root-1");
  });

  it("handles threshold preset capsules, deadlock >= silence conflict without silent mutation, range errors, and onBlur/Apply saves", async () => {
    const onUpdatePrefs = vi.fn(async () => true);

    const { rerender } = render(
      <SettingsView
        surface="aux_pane"
        prefs={makePrefs({ silenceThresholdMs: 15_000, deadlockConfirmMs: 30_000 })}
        loading={false}
        saving={false}
        loadError={null}
        saveError={null}
        onBackToTasks={vi.fn()}
        onReloadPrefs={vi.fn()}
        onUpdatePrefs={onUpdatePrefs}
        onResetPrefs={vi.fn(async () => true)}
      />,
    );

    // Valid Silence 10s preset triggers immediate save
    const silencePresets = screen.getByRole("group", { name: "Silence Threshold Presets" });
    await act(async () => {
      fireEvent.click(within(silencePresets).getByRole("button", { name: "10s" }));
    });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ silenceThresholdMs: 10_000 });
    onUpdatePrefs.mockClear();

    // Update prefs to 10s / 30s
    rerender(
      <SettingsView
        surface="aux_pane"
        prefs={makePrefs({ silenceThresholdMs: 10_000, deadlockConfirmMs: 30_000 })}
        loading={false}
        saving={false}
        loadError={null}
        saveError={null}
        onBackToTasks={vi.fn()}
        onReloadPrefs={vi.fn()}
        onUpdatePrefs={onUpdatePrefs}
        onResetPrefs={vi.fn(async () => true)}
      />,
    );

    // Clicking Silence 60s when Deadlock is 30s must NOT mutate Deadlock and must NOT submit
    fireEvent.click(within(silencePresets).getByRole("button", { name: "60s" }));
    expect(onUpdatePrefs).not.toHaveBeenCalled();

    const silenceInput = screen.getByLabelText("Silence Threshold (seconds)") as HTMLInputElement;
    const deadlockInput = screen.getByLabelText(
      "Deadlock Confirmation (seconds)",
    ) as HTMLInputElement;
    expect(deadlockInput.value).toBe("30");
    expect(deadlockInput.getAttribute("aria-invalid")).toBe("true");
    expect(
      screen.getByText("Deadlock confirmation must be greater than or equal to silence threshold."),
    ).toBeTruthy();

    const applyBtn = screen.getByRole("button", { name: "Apply Thresholds" }) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);

    // Out-of-range silence (3) shows range error and keeps Apply disabled
    fireEvent.change(silenceInput, { target: { value: "3" } });
    expect(silenceInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Silence threshold must be between 5 and 120 seconds.")).toBeTruthy();
    expect(applyBtn.disabled).toBe(true);

    // Out-of-range deadlock (400) shows range error
    fireEvent.change(silenceInput, { target: { value: "20" } });
    fireEvent.change(deadlockInput, { target: { value: "400" } });
    expect(deadlockInput.getAttribute("aria-invalid")).toBe("true");
    expect(
      screen.getByText("Deadlock confirmation must be between 10 and 300 seconds."),
    ).toBeTruthy();
    expect(applyBtn.disabled).toBe(true);

    // Fix deadlock to 45 and blur -> atomic save of changed fields
    fireEvent.change(deadlockInput, { target: { value: "45" } });
    expect(applyBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.blur(deadlockInput);
    });
    expect(onUpdatePrefs).toHaveBeenCalledWith({
      silenceThresholdMs: 20_000,
      deadlockConfirmMs: 45_000,
    });
    onUpdatePrefs.mockClear();

    // Also test clicking Apply Thresholds when dirty and valid
    fireEvent.change(silenceInput, { target: { value: "25" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply Thresholds" }));
    });
    expect(onUpdatePrefs).toHaveBeenCalledWith({
      silenceThresholdMs: 25_000,
      deadlockConfirmMs: 45_000,
    });
  });

  it("saves Default Health Filter and all 5 switch toggles immediately and shows 2000ms Saved status", async () => {
    vi.useFakeTimers();
    const onUpdatePrefs = vi.fn(async () => true);

    render(
      <SettingsView
        surface="aux_pane"
        prefs={makePrefs()}
        loading={false}
        saving={false}
        loadError={null}
        saveError={null}
        onBackToTasks={vi.fn()}
        onReloadPrefs={vi.fn()}
        onUpdatePrefs={onUpdatePrefs}
        onResetPrefs={vi.fn(async () => true)}
      />,
    );

    const select = screen.getByLabelText("Default Health Filter") as HTMLSelectElement;
    expect(select.options.length).toBe(8);

    await act(async () => {
      fireEvent.change(select, { target: { value: "NEEDS_APPROVAL" } });
    });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ defaultHealthFilter: "NEEDS_APPROVAL" });

    // Saved status badge appears with role="status" aria-live="polite" and clears after 2000ms
    const statusBadge = screen.getByRole("status");
    expect(statusBadge.getAttribute("aria-live")).toBe("polite");
    expect(statusBadge.textContent).toContain("Saved");

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.queryByRole("status")).toBeNull();

    const switches = screen.getAllByRole("switch");
    expect(switches.length).toBe(5);

    await act(async () => {
      fireEvent.click(
        screen.getByRole("switch", { name: "Collapse Completed Tasks & Past Subagents" }),
      );
      fireEvent.click(screen.getByRole("switch", { name: "Auto-Follow Live Logs" }));
      fireEvent.click(screen.getByRole("switch", { name: "Wrap Log Lines" }));
      fireEvent.click(screen.getByRole("switch", { name: "Strict PreToolUse Guard" }));
      fireEvent.click(screen.getByRole("switch", { name: "Enable Auto-Escalate to Model" }));
    });

    expect(onUpdatePrefs).toHaveBeenCalledWith({ collapseTerminalDefault: false });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ autoFollowDefault: false });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ wrapLinesDefault: false });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ governanceStrictPreToolUse: false });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ autoEscalateEnabled: true });
  });

  it("renders loadError and saveError rollback banners with retry, and confirms Reset to Defaults inline", async () => {
    let shouldFailSave = true;
    const onReloadPrefs = vi.fn();
    const onUpdatePrefs = vi.fn(async () => !shouldFailSave);
    const onResetPrefs = vi.fn(async () => true);

    const { rerender } = render(
      <SettingsView
        surface="aux_pane"
        prefs={makePrefs()}
        loading={false}
        saving={false}
        loadError="PREFS_READ_ERR"
        saveError={null}
        onBackToTasks={vi.fn()}
        onReloadPrefs={onReloadPrefs}
        onUpdatePrefs={onUpdatePrefs}
        onResetPrefs={onResetPrefs}
      />,
    );

    const loadAlert = screen.getByRole("alert");
    expect(loadAlert.textContent).toContain(
      'Unable to load persisted preferences (PREFS_READ_ERR). Showing default values until "Reload Preferences" succeeds.',
    );
    fireEvent.click(within(loadAlert).getByRole("button", { name: "Reload Preferences" }));
    expect(onReloadPrefs).toHaveBeenCalledTimes(1);

    // Trigger a failing switch update
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "Wrap Log Lines" }));
    });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ wrapLinesDefault: false });

    rerender(
      <SettingsView
        surface="aux_pane"
        prefs={makePrefs()}
        loading={false}
        saving={false}
        loadError={null}
        saveError="EIO_DISK"
        onBackToTasks={vi.fn()}
        onReloadPrefs={onReloadPrefs}
        onUpdatePrefs={onUpdatePrefs}
        onResetPrefs={onResetPrefs}
      />,
    );

    const saveAlert = screen.getByRole("alert");
    expect(saveAlert.textContent).toContain(
      'Unable to save preferences (EIO_DISK). Reverted to last saved settings — click "Retry Save Preferences" to try again.',
    );

    shouldFailSave = false;
    onUpdatePrefs.mockClear();
    await act(async () => {
      fireEvent.click(within(saveAlert).getByRole("button", { name: "Retry Save Preferences" }));
    });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ wrapLinesDefault: false });

    // Inline Reset to Defaults confirmation
    fireEvent.click(screen.getByRole("button", { name: "Reset to Defaults" }));
    expect(screen.getByText("Reset all preferences to factory defaults?")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Keep Current Settings" }));
    expect(screen.queryByText("Reset all preferences to factory defaults?")).toBeNull();
    expect(onResetPrefs).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Reset to Defaults" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm Reset Defaults" }));
    });
    expect(onResetPrefs).toHaveBeenCalledTimes(1);
  });

  it("renders segmented aria-pressed language switcher preserving 5 switches and triggers onUpdatePrefs({ locale })", async () => {
    const onUpdatePrefs = vi.fn(async () => true);

    render(
      <SettingsView
        surface="aux_pane"
        prefs={makePrefs({ locale: "auto" })}
        hostLocale="en-US"
        loading={false}
        saving={false}
        loadError={null}
        saveError={null}
        onBackToTasks={vi.fn()}
        onReloadPrefs={vi.fn()}
        onUpdatePrefs={onUpdatePrefs}
        onResetPrefs={vi.fn(async () => true)}
      />,
    );

    // Language selector must use aria-pressed pills, keeping role="switch" count strictly 5.
    expect(screen.getAllByRole("switch")).toHaveLength(5);

    const langGroup = screen.getByRole("group", { name: "Display Language" });
    const autoBtn = within(langGroup).getByRole("button", { name: "Auto (Host)" });
    const enBtn = within(langGroup).getByRole("button", { name: "English" });
    const zhBtn = within(langGroup).getByRole("button", { name: "简体中文" });

    expect(autoBtn.getAttribute("aria-pressed")).toBe("true");
    expect(enBtn.getAttribute("aria-pressed")).toBe("false");
    expect(zhBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Following host locale (en-US -> English (en))")).toBeTruthy();

    await act(async () => {
      fireEvent.click(zhBtn);
    });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ locale: "zh-CN" });
  });

  it("renders Chinese labels, host locale hints, and code-mapped validation errors (including INVALID_LOCALE_PREF) under zh-CN", () => {
    render(
      <I18nProvider locale="zh-CN">
        <SettingsView
          surface="aux_pane"
          prefs={makePrefs({
            locale: "invalid_locale!" as UiPrefs["locale"],
            silenceThresholdMs: 10_000,
            deadlockConfirmMs: 30_000,
          })}
          hostLocale="zh-CN"
          loading={false}
          saving={false}
          loadError={null}
          saveError={null}
          onBackToTasks={vi.fn()}
          onReloadPrefs={vi.fn()}
          onUpdatePrefs={vi.fn(async () => true)}
          onResetPrefs={vi.fn(async () => true)}
        />
      </I18nProvider>,
    );

    expect(screen.getAllByRole("switch")).toHaveLength(5);
    expect(screen.getByRole("heading", { name: "偏好设置" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "界面语言" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "诊断阈值" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "视图与日志默认项" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "源头治理护栏" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "自动升级唤醒模型" })).toBeTruthy();
    expect(screen.getByText("当前跟随宿主语言（zh-CN -> 简体中文 (zh-CN)）")).toBeTruthy();
    expect(screen.getByText("语言偏好必须为 'auto' 或受支持的语言代码。")).toBeTruthy();

    const silenceInput = screen.getByLabelText("静默阈值（秒）") as HTMLInputElement;
    fireEvent.change(silenceInput, { target: { value: "3" } });
    expect(screen.getByText("静默阈值必须在 5 到 120 秒之间。")).toBeTruthy();

    const taskCooldownInput = screen.getByLabelText("单任务冷却时间（分钟）") as HTMLInputElement;
    fireEvent.change(taskCooldownInput, { target: { value: "2000" } });
    expect(screen.getByText("单任务冷却时间必须为 0 到 1440 分钟之间的整数。")).toBeTruthy();

    expect(
      formatValidationErrorCode("INVALID_LOCALE_PREF", (key) =>
        key === "settings.validation.INVALID_LOCALE_PREF"
          ? "语言偏好必须为 'auto' 或受支持的语言代码。"
          : key,
      ),
    ).toBe("语言偏好必须为 'auto' 或受支持的语言代码。");
  });

  it("renders segmented Model Context Granularity selector preserving 5 switches, persists selection, and displays validation error", async () => {
    const onUpdatePrefs = vi.fn(async () => true);

    const { rerender } = render(
      <SettingsView
        surface="aux_pane"
        prefs={makePrefs({ contextAttachGranularity: "compact" })}
        loading={false}
        saving={false}
        loadError={null}
        saveError={null}
        onBackToTasks={vi.fn()}
        onReloadPrefs={vi.fn()}
        onUpdatePrefs={onUpdatePrefs}
        onResetPrefs={vi.fn(async () => true)}
      />,
    );

    expect(screen.getAllByRole("switch")).toHaveLength(5);
    expect(screen.getByRole("heading", { name: "Model Context Granularity" })).toBeTruthy();

    const granularityGroup = screen.getByRole("group", {
      name: "Default Model Context Granularity",
    });
    const compactBtn = within(granularityGroup).getByRole("button", {
      name: "Compact (<= 2 KB)",
    });
    const withLogTailBtn = within(granularityGroup).getByRole("button", {
      name: "With Log Tail (<= 6 KB)",
    });

    expect(compactBtn.getAttribute("aria-pressed")).toBe("true");
    expect(withLogTailBtn.getAttribute("aria-pressed")).toBe("false");

    // Clicking the already active option must not fire a redundant update.
    await act(async () => {
      fireEvent.click(compactBtn);
    });
    expect(onUpdatePrefs).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(withLogTailBtn);
    });
    expect(onUpdatePrefs).toHaveBeenCalledWith({ contextAttachGranularity: "with_log_tail" });

    // Invalid persisted granularity surfaces INVALID_CONTEXT_GRANULARITY via formatValidationErrorCode.
    rerender(
      <SettingsView
        surface="aux_pane"
        prefs={makePrefs({
          contextAttachGranularity: "invalid_mode" as UiPrefs["contextAttachGranularity"],
        })}
        loading={false}
        saving={false}
        loadError={null}
        saveError={null}
        onBackToTasks={vi.fn()}
        onReloadPrefs={vi.fn()}
        onUpdatePrefs={onUpdatePrefs}
        onResetPrefs={vi.fn(async () => true)}
      />,
    );
    expect(
      screen.getByText("Context attachment granularity must be 'compact' or 'with_log_tail'."),
    ).toBeTruthy();

    // zh-CN localization keeps 5 switches and renders translated labels and validation message.
    rerender(
      <I18nProvider locale="zh-CN">
        <SettingsView
          surface="aux_pane"
          prefs={makePrefs({
            contextAttachGranularity: "invalid_mode" as UiPrefs["contextAttachGranularity"],
          })}
          loading={false}
          saving={false}
          loadError={null}
          saveError={null}
          onBackToTasks={vi.fn()}
          onReloadPrefs={vi.fn()}
          onUpdatePrefs={onUpdatePrefs}
          onResetPrefs={vi.fn(async () => true)}
        />
      </I18nProvider>,
    );
    expect(screen.getAllByRole("switch")).toHaveLength(5);
    expect(screen.getByRole("heading", { name: "模型上下文附着粒度" })).toBeTruthy();
    expect(
      screen.getByText("模型上下文附着粒度必须为 'compact' 或 'with_log_tail'。"),
    ).toBeTruthy();
  });
});
