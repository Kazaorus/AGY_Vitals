import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_HYGIENE_RULES,
  COMMUNITY_EXAMPLE_RULE_PACK,
  type CustomHygieneRule,
  MAX_EXEMPTION_PATTERN_CHARS,
  MAX_RULE_EXEMPTIONS,
  MAX_RULE_MESSAGE_CHARS,
  MAX_RULE_PACK_JSON_BYTES,
  MAX_RULE_PACKS,
  MAX_RULE_PATTERN_CHARS,
  MAX_RULES_PER_PACK,
  MAX_TOTAL_CUSTOM_RULES,
  type RuleConflictWarning,
  type RulePack,
} from "../../src/shared";
import type {
  DeleteRuleResult,
  RulesListSnapshot,
  SaveLocalRuleResult,
  SaveRulePackResult,
  TestRulesResult,
  ToggleRuleResult,
} from "../../src/ui/bridge/use-mcp-app";
import { RulesView, type RulesViewProps } from "../../src/ui/components/RulesView";
import { I18nProvider } from "../../src/ui/i18n/I18nProvider";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
const originalConfirmDescriptor = Object.getOwnPropertyDescriptor(window, "confirm");

afterEach(() => {
  cleanup();
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  if (originalExecCommandDescriptor) {
    Object.defineProperty(document, "execCommand", originalExecCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
  if (originalConfirmDescriptor) {
    Object.defineProperty(window, "confirm", originalConfirmDescriptor);
  } else {
    Reflect.deleteProperty(window, "confirm");
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeRulesSnapshot(overrides: Partial<RulesListSnapshot> = {}): RulesListSnapshot {
  const defaultPack: RulePack = {
    schemaVersion: 1,
    id: "team-safety",
    name: "Team Safety Guards",
    version: "1.0.0",
    description: "Avoid interactive hangs in CI and local terminals.",
    enabled: true,
    rules: [
      {
        id: "pip-no-input",
        title: "Require pip --no-input",
        enabled: true,
        matcher: "commandPrefix",
        pattern: "pip install",
        severity: "warn",
        message: "Pass --no-input so pip never blocks on hidden prompts.",
        exemptions: [{ matcher: "substring", pattern: "--no-input" }],
      },
      {
        id: "block-detached-curl",
        enabled: true,
        matcher: "regex",
        pattern: "^curl\\s+.*--no-buffer",
        flags: "i",
        severity: "deny",
        message: "Avoid unbuffered streaming curl without timeout.",
      },
    ],
  };

  const disabledPack: RulePack = {
    schemaVersion: 1,
    id: "experimental-hints",
    name: "Experimental Hints",
    version: "0.2.0",
    enabled: false,
    rules: [
      {
        id: "npm-init-hint",
        enabled: true,
        matcher: "substring",
        pattern: "npm init",
        severity: "hint",
        message: "Prefer npm init -y.",
      },
    ],
  };

  const defaultConflicts: RuleConflictWarning[] = [
    {
      kind: "prefix_shadow",
      packId: "team-safety",
      ruleId: "pip-no-input",
      relatedRuleId: "other-pack/pip-global",
      severity: "warn",
      detail: 'Prefix "pip install" may be shadowed by broader rule.',
    },
  ];

  return {
    builtinRules: BUILTIN_HYGIENE_RULES,
    packs: [defaultPack, disabledPack],
    activeRuleCount: 2,
    totalCustomRuleCount: 3,
    conflicts: defaultConflicts,
    governanceStrictPreToolUse: true,
    limits: {
      maxPacks: MAX_RULE_PACKS,
      maxTotalRules: MAX_TOTAL_CUSTOM_RULES,
      maxRulesPerPack: MAX_RULES_PER_PACK,
      maxPatternChars: MAX_RULE_PATTERN_CHARS,
      maxExemptions: MAX_RULE_EXEMPTIONS,
      maxExemptionPatternChars: MAX_EXEMPTION_PATTERN_CHARS,
      maxMessageChars: MAX_RULE_MESSAGE_CHARS,
    },
    ...overrides,
  };
}

function makeDefaultProps(overrides: Partial<RulesViewProps> = {}): RulesViewProps {
  return {
    surface: "aux_pane",
    rulesData: makeRulesSnapshot(),
    loading: false,
    refreshing: false,
    mutating: false,
    errorCode: null,
    dryRunResult: null,
    dryRunRunning: false,
    onRefresh: vi.fn(),
    onSaveRulePack: vi.fn(
      async (): Promise<SaveRulePackResult> => ({
        ok: true,
        pack: COMMUNITY_EXAMPLE_RULE_PACK,
        activeRuleCount: 4,
        conflicts: [],
      }),
    ),
    onSaveLocalRule: vi.fn(
      async ({ rule }): Promise<SaveLocalRuleResult> => ({
        ok: true,
        pack: {
          schemaVersion: 1,
          id: "local-custom",
          name: "Local Custom Rules",
          version: "1.0.0",
          enabled: true,
          rules: [rule as CustomHygieneRule],
        },
        rule: rule as CustomHygieneRule,
        activeRuleCount: 3,
        conflicts: [],
      }),
    ),
    onToggleRule: vi.fn(
      async ({ packId, enabled }): Promise<ToggleRuleResult> => ({
        ok: true,
        pack: {
          ...makeRulesSnapshot().packs[0],
          id: packId,
          enabled,
        },
        activeRuleCount: enabled ? 2 : 0,
        conflicts: [],
      }),
    ),
    onDeleteRule: vi.fn(
      async ({ packId, ruleId }): Promise<DeleteRuleResult> => ({
        ok: true,
        deletedPackId: packId,
        ...(ruleId ? { deletedRuleId: ruleId } : {}),
        deletedPack: !ruleId,
        activeRuleCount: 0,
        conflicts: [],
      }),
    ),
    onTestRules: vi.fn(
      async (): Promise<TestRulesResult> => ({
        ok: true,
        decision: "allow",
        hasAllowMarker: false,
        strictMode: true,
        winningMatch: null,
        shadowedMatches: [],
        exemptedMatches: [],
        hintMatches: [],
      }),
    ),
    ...overrides,
  };
}

describe("RulesView", () => {
  it("renders summary strip, 3-tab layout, responsive global vs aux_pane grid, readonly collapsed built-in guards, conflict badges, toggle switches, and in-place destructive delete confirm", async () => {
    const confirmSpy = vi.fn(() => true);
    Object.defineProperty(window, "confirm", {
      configurable: true,
      value: confirmSpy,
    });
    const onToggleRule = vi.fn(
      async ({ packId, enabled }): Promise<ToggleRuleResult> => ({
        ok: true,
        pack: { ...makeRulesSnapshot().packs[0], id: packId, enabled },
        activeRuleCount: 1,
        conflicts: [],
      }),
    );
    const onDeleteRule = vi.fn(
      async ({ packId, ruleId }): Promise<DeleteRuleResult> => ({
        ok: true,
        deletedPackId: packId,
        ...(ruleId ? { deletedRuleId: ruleId } : {}),
        deletedPack: !ruleId,
        activeRuleCount: 0,
        conflicts: [],
      }),
    );

    const { container, rerender } = render(
      <I18nProvider localePref="en">
        <RulesView
          {...makeDefaultProps({
            surface: "global",
            rulesData: makeRulesSnapshot({ governanceStrictPreToolUse: false }),
            onToggleRule,
            onDeleteRule,
          })}
        />
      </I18nProvider>,
    );

    // Zero nested interactive buttons anywhere in the DOM
    expect(container.querySelector("button button")).toBeNull();

    // Summary strip metrics
    const summaryStrip = screen.getByRole("region", { name: "Rules Summary" });
    expect(within(summaryStrip).getByText("Enabled Packs: 1/2")).toBeTruthy();
    expect(within(summaryStrip).getByText("Active Runtime Rules: 2/200")).toBeTruthy();
    expect(within(summaryStrip).getByText("Conflicts: 1")).toBeTruthy();

    // 3 WAI-ARIA tabs
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "Rule List",
      "Dry-Run Tester",
      "Import & Draft",
    ]);

    // Global uses 2-col responsive grid
    const packsLayout = screen.getByTestId("rules-packs-layout");
    expect(packsLayout.className).toContain("md:grid-cols-2");

    // Built-in core guards card is collapsed by default and shows governanceStrictPreToolUse readonly badge
    const builtinSection = screen.getByTestId("rules-builtin-card");
    const builtinToggleBtn = within(builtinSection).getByRole("button", {
      name: /Built-in Core Guards/,
    });
    expect(builtinToggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(within(builtinSection).getByText("5 locked")).toBeTruthy();
    expect(within(builtinSection).getByText("Strict PreToolUse: OFF (Bypassed)")).toBeTruthy();
    expect(within(builtinSection).queryByText("start_process_detached")).toBeNull();

    // Expanding shows all 5 built-in rules readonly with zero switches/edit/delete buttons inside
    fireEvent.click(builtinToggleBtn);
    expect(builtinToggleBtn.getAttribute("aria-expanded")).toBe("true");
    for (const rule of BUILTIN_HYGIENE_RULES) {
      expect(within(builtinSection).getByText(rule.id)).toBeTruthy();
    }
    expect(within(builtinSection).queryAllByRole("switch")).toHaveLength(0);
    expect(within(builtinSection).queryByRole("button", { name: /Delete/i })).toBeNull();

    // Toggle pack switch
    const packSwitch = screen.getByRole("switch", { name: "Toggle rule pack team-safety" });
    expect(packSwitch.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      fireEvent.click(packSwitch);
    });
    expect(onToggleRule).toHaveBeenCalledWith({ packId: "team-safety", enabled: false });

    // Expand custom pack -> shows conflict badge and per-rule switch & delete button
    const teamCard = screen.getByTestId("rules-pack-card-team-safety");
    const expandPackBtn = within(teamCard).getByRole("button", { name: /Team Safety Guards/ });
    fireEvent.click(expandPackBtn);

    const conflictBadges = within(teamCard).getAllByTestId("rules-conflict-badge");
    expect(conflictBadges.length).toBeGreaterThanOrEqual(1);
    expect(conflictBadges[0].textContent).toContain("May be shadowed by other-pack/pip-global");

    const ruleSwitch = within(teamCard).getByRole("switch", { name: "Toggle rule pip-no-input" });
    await act(async () => {
      fireEvent.click(ruleSwitch);
    });
    expect(onToggleRule).toHaveBeenCalledWith({
      packId: "team-safety",
      ruleId: "pip-no-input",
      enabled: false,
    });

    // Deleting single rule uses in-place red destructive confirmation bar (never window.confirm)
    fireEvent.click(within(teamCard).getByRole("button", { name: /Delete Rule.*pip-no-input/i }));
    const ruleConfirmBar = screen.getByTestId("rules-delete-confirm-bar");
    expect(ruleConfirmBar.textContent).toContain('Delete rule "team-safety/pip-no-input"?');
    await act(async () => {
      fireEvent.click(within(ruleConfirmBar).getByRole("button", { name: "Confirm Delete" }));
    });
    expect(onDeleteRule).toHaveBeenCalledWith({ packId: "team-safety", ruleId: "pip-no-input" });
    expect(confirmSpy).not.toHaveBeenCalled();

    // Deleting whole pack uses in-place red destructive confirmation bar
    fireEvent.click(within(teamCard).getByRole("button", { name: /Delete Pack.*team-safety/i }));
    const packConfirmBar = screen.getByTestId("rules-delete-confirm-bar");
    expect(packConfirmBar.textContent).toContain('Delete rule pack "team-safety"?');
    await act(async () => {
      fireEvent.click(within(packConfirmBar).getByRole("button", { name: "Confirm Delete" }));
    });
    expect(onDeleteRule).toHaveBeenCalledWith({ packId: "team-safety" });
    expect(confirmSpy).not.toHaveBeenCalled();

    // aux_pane switches packs layout to single-column stack
    rerender(
      <I18nProvider localePref="en">
        <RulesView
          {...makeDefaultProps({
            surface: "aux_pane",
            rulesData: makeRulesSnapshot(),
          })}
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId("rules-packs-layout").className).toContain("flex-col");
    expect(screen.getByTestId("rules-packs-layout").className).not.toContain("md:grid-cols-2");
    expect(container.querySelector("button button")).toBeNull();
  });

  it("supports sanitized JSON pack export with clipboard fallback, offline example & FileReader import with overwrite preview, and local-custom rule drafting with ReDoS validation", async () => {
    // 1. Export JSON: first clipboard succeeds (2s Copied state), then fails -> ClipboardFallback
    vi.useFakeTimers();
    const writeTextMock = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const packWithSensitivePath: RulePack = {
      schemaVersion: 1,
      id: "team-safety",
      name: "Team Safety",
      version: "1.0.0",
      description: "Guard C:\\Users\\Alice Smith\\secret.ps1",
      enabled: true,
      rules: [
        {
          id: "guard-token",
          enabled: true,
          matcher: "substring",
          pattern: "curl",
          severity: "warn",
          message: "Do not pass Bearer super-secret-token-12345 in C:\\Users\\Alice Smith\\run.ps1",
        },
      ],
    };

    let overwriteCalls = 0;
    const onSaveRulePack = vi.fn(async (input): Promise<SaveRulePackResult> => {
      overwriteCalls += 1;
      if (!input.confirmOverwrite && overwriteCalls === 1) {
        return {
          ok: false,
          requiresOverwriteConfirm: true,
          overwritePreview: {
            packId: "community-cli-hygiene",
            existingVersion: "1.0.0",
            incomingVersion: "2.0.0",
            existingRuleCount: 2,
            incomingRuleCount: 3,
          },
        };
      }
      return {
        ok: true,
        pack: COMMUNITY_EXAMPLE_RULE_PACK,
        activeRuleCount: 3,
        conflicts: [],
      };
    });

    const onSaveLocalRule = vi.fn(
      async ({ rule, allowOverwriteRuleId }): Promise<SaveLocalRuleResult> => {
        if (!allowOverwriteRuleId && (rule as CustomHygieneRule).id === "existing-local-rule") {
          return {
            ok: false,
            requiresOverwriteConfirm: true,
            existingRuleId: "existing-local-rule",
            issues: [
              {
                errorCode: "DUPLICATE_RULE_ID",
                path: "rule.id",
                ruleId: "existing-local-rule",
                detail: "Already exists",
              },
            ],
          };
        }
        return {
          ok: true,
          pack: {
            schemaVersion: 1,
            id: "local-custom",
            name: "Local Custom Rules",
            version: "1.0.0",
            enabled: true,
            rules: [rule as CustomHygieneRule],
          },
          rule: rule as CustomHygieneRule,
          activeRuleCount: 4,
          conflicts: [],
        };
      },
    );

    render(
      <I18nProvider localePref="en">
        <RulesView
          {...makeDefaultProps({
            rulesData: makeRulesSnapshot({ packs: [packWithSensitivePath] }),
            onSaveRulePack,
            onSaveLocalRule,
          })}
        />
      </I18nProvider>,
    );

    // Export JSON succeeds and redacts OS username + bearer token
    const teamCard = screen.getByTestId("rules-pack-card-team-safety");
    await act(async () => {
      fireEvent.click(within(teamCard).getByRole("button", { name: /Copy JSON/i }));
      await Promise.resolve();
    });
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    const copiedJson = writeTextMock.mock.calls[0]?.[0] as string;
    expect(copiedJson).not.toContain("Alice Smith");
    expect(copiedJson).not.toContain("super-secret-token-12345");
    expect(copiedJson).toContain("<USER>");
    expect(within(teamCard).getByText("Copied")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(within(teamCard).queryByText("Copied")).toBeNull();

    // Force clipboard failure -> shows readonly ClipboardFallback textarea
    writeTextMock.mockRejectedValueOnce(new Error("Clipboard blocked"));
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    await act(async () => {
      fireEvent.click(within(teamCard).getByRole("button", { name: /Copy JSON/i }));
      await Promise.resolve();
    });
    const fallbackBox = screen.getByTestId("rules-clipboard-fallback");
    expect(
      within(fallbackBox).getByLabelText("Rule pack JSON export fallback preview"),
    ).toBeTruthy();
    fireEvent.click(within(fallbackBox).getByRole("button", { name: "Dismiss Preview" }));
    expect(screen.queryByTestId("rules-clipboard-fallback")).toBeNull();

    vi.useRealTimers();

    // Switch to Import & Draft tab
    fireEvent.click(screen.getByRole("tab", { name: "Import & Draft" }));

    // Fill offline example template
    fireEvent.click(screen.getByRole("button", { name: "Load Offline Example" }));
    const jsonTextarea = screen.getByLabelText("Rule Pack JSON") as HTMLTextAreaElement;
    expect(jsonTextarea.value).toContain(COMMUNITY_EXAMPLE_RULE_PACK.id);

    // Submit -> hits overwrite preview comparison bar -> confirm overwrite
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Import Rule Pack" }));
    });
    const overwriteConfirm = screen.getByTestId("rules-pack-overwrite-confirm");
    expect(overwriteConfirm.textContent).toContain(
      'Rule pack "community-cli-hygiene" already exists',
    );
    expect(overwriteConfirm.textContent).toContain(
      "Version 1.0.0 (2 rules) -> Version 2.0.0 (3 rules)",
    );

    await act(async () => {
      fireEvent.click(within(overwriteConfirm).getByRole("button", { name: "Confirm Overwrite" }));
    });
    expect(onSaveRulePack).toHaveBeenCalledTimes(2);
    expect(onSaveRulePack).toHaveBeenLastCalledWith({
      packJson: expect.stringContaining("community-cli-hygiene"),
      confirmOverwrite: true,
    });
    expect(
      screen.getByText('Imported rule pack "community-cli-hygiene" (3 active runtime rule(s)).'),
    ).toBeTruthy();

    // Local .json file import via pure client-side FileReader.readAsText()
    const fileInput = screen.getByTestId("rules-import-file-input") as HTMLInputElement;
    const uploadedPackJson = JSON.stringify({
      ...COMMUNITY_EXAMPLE_RULE_PACK,
      id: "uploaded-pack",
      name: "Uploaded Local Pack",
    });
    const mockFile = new File([uploadedPackJson], "uploaded-pack.json", {
      type: "application/json",
    });
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [mockFile] } });
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    await waitFor(() => {
      expect(jsonTextarea.value).toContain("uploaded-pack");
    });

    // Draft single rule form: unsafe regex triggers ReDoS validation error without calling server
    fireEvent.change(screen.getByLabelText("Rule ID (slug)"), {
      target: { value: "existing-local-rule" },
    });
    fireEvent.change(screen.getByLabelText("Matcher"), {
      target: { value: "regex" },
    });
    fireEvent.change(screen.getByLabelText("Pattern"), {
      target: { value: "(a+)+" },
    });
    fireEvent.change(screen.getByLabelText("Guidance / Block Message"), {
      target: { value: "Unsafe regex check" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save to local-custom" }));
    });
    expect(
      screen.getByText(
        "Nested quantifiers (e.g. (a+)+) are forbidden to prevent catastrophic backtracking (ReDoS).",
      ),
    ).toBeTruthy();
    expect(onSaveLocalRule).not.toHaveBeenCalled();

    // Fix pattern -> triggers localOverwriteConfirm -> confirm overwrite saves cleanly
    fireEvent.change(screen.getByLabelText("Matcher"), {
      target: { value: "commandPrefix" },
    });
    fireEvent.change(screen.getByLabelText("Pattern"), {
      target: { value: "npm create" },
    });
    fireEvent.change(screen.getByLabelText("Exemptions (one substring per line, optional)"), {
      target: { value: "--yes" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save to local-custom" }));
    });
    const localConfirm = screen.getByTestId("rules-local-overwrite-confirm");
    expect(localConfirm.textContent).toContain(
      'Rule "existing-local-rule" already exists in local-custom',
    );
    await act(async () => {
      fireEvent.click(within(localConfirm).getByRole("button", { name: "Overwrite Rule" }));
    });
    expect(onSaveLocalRule).toHaveBeenLastCalledWith({
      rule: expect.objectContaining({
        id: "existing-local-rule",
        matcher: "commandPrefix",
        pattern: "npm create",
        severity: "warn",
        exemptions: [{ matcher: "substring", pattern: "--yes" }],
      }),
      allowOverwriteRuleId: true,
    });
    expect(screen.getByText('Saved rule "existing-local-rule" to local-custom.')).toBeTruthy();
  });

  it("renders Dry-Run Tester empty notice, zero-custom-rules hint, and winning/shadowed/exempted/hint breakdown", async () => {
    const dryRunSample: TestRulesResult = {
      ok: true,
      decision: "deny",
      matchedRuleId: "team-safety/block-cli",
      reason:
        "Blocked [team-safety/block-cli]: Use non-interactive flag. To bypass: # agy-vitals:allow",
      hasAllowMarker: false,
      strictMode: true,
      winningMatch: {
        fullId: "team-safety/block-cli",
        packId: "team-safety",
        ruleId: "block-cli",
        severity: "deny",
        matcher: "commandPrefix",
        message: "Use non-interactive flag.",
        tier: 2,
      },
      shadowedMatches: [
        {
          fullId: "local-custom/warn-cli",
          packId: "local-custom",
          ruleId: "warn-cli",
          severity: "warn",
          matcher: "substring",
          message: "Consider --yes.",
          tier: 4,
        },
      ],
      exemptedMatches: [
        {
          fullId: "community/pip-install",
          packId: "community",
          ruleId: "pip-install",
          severity: "warn",
          matcher: "commandPrefix",
          message: "Pass --no-input",
          tier: 4,
          exemptionMatched: "--no-input",
        },
      ],
      hintMatches: [
        {
          fullId: "community/npm-init-hint",
          packId: "community",
          ruleId: "npm-init-hint",
          severity: "hint",
          matcher: "regex",
          message: "Use npm init -y.",
          tier: 5,
        },
      ],
    };

    const onTestRules = vi.fn(async () => dryRunSample);

    render(
      <I18nProvider localePref="en">
        <RulesView
          {...makeDefaultProps({
            rulesData: makeRulesSnapshot({ activeRuleCount: 0, packs: [] }),
            dryRunResult: dryRunSample,
            onTestRules,
          })}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Dry-Run Tester" }));

    // Zero-custom-rules hint visible when activeRuleCount === 0
    expect(
      screen.getByText("No enabled custom rules yet; only built-in core guards will be evaluated."),
    ).toBeTruthy();

    // Empty command guard
    fireEvent.click(screen.getByRole("button", { name: "Run Dry-Run" }));
    expect(screen.getByText("Enter a command above to simulate rule matching.")).toBeTruthy();
    expect(onTestRules).not.toHaveBeenCalled();

    // Run non-empty command
    fireEvent.change(screen.getByLabelText("PowerShell Command to Simulate"), {
      target: { value: "pip install flask --no-input" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Run Dry-Run" }));
    });
    expect(onTestRules).toHaveBeenCalledWith({
      command: "pip install flask --no-input",
      strictMode: true,
    });

    // Breakdown rendered cleanly
    const resultPanel = screen.getByTestId("rules-tester-result");
    expect(within(resultPanel).getByText("Winning Rule: team-safety/block-cli")).toBeTruthy();
    expect(within(resultPanel).getByText("Shadowed Matches (1)")).toBeTruthy();
    expect(within(resultPanel).getByText("local-custom/warn-cli")).toBeTruthy();
    expect(within(resultPanel).getByText("Skipped by Exemption (1)")).toBeTruthy();
    expect(within(resultPanel).getByText(/--no-input/)).toBeTruthy();
    expect(within(resultPanel).getByText("Hint Matches (1)")).toBeTruthy();
    expect(within(resultPanel).getByText("community/npm-init-hint")).toBeTruthy();
  });

  it("localizes RulesView under zh-CN and satisfies static optical CSS, CSP, and zero-external-link hygiene", () => {
    const { container } = render(
      <I18nProvider localePref="zh-CN">
        <RulesView {...makeDefaultProps()} />
      </I18nProvider>,
    );

    expect(screen.getByText("防呆规则包管理")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "规则清单" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "试跑校验" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "导入与草拟" })).toBeTruthy();
    expect(screen.getByText("内置核心规则")).toBeTruthy();
    expect(screen.getByText("5 条已锁定")).toBeTruthy();
    expect(container.querySelector("button button")).toBeNull();

    // Static optical / CSP / modal / external-link scan on RulesView.tsx & App.tsx
    for (const relPath of ["src/ui/components/RulesView.tsx", "src/ui/App.tsx"]) {
      const content = fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
      expect(content).not.toMatch(/\bdark:/);
      expect(content).not.toMatch(/\bfont-medium\b/);
      expect(content).not.toMatch(/\bfont-bold\b/);
      expect(content).not.toMatch(/\blocalStorage\b/);
      expect(content).not.toMatch(/\bsessionStorage\b/);
      expect(content).not.toMatch(/\bnavigator\.language\b/);
      expect(content).not.toMatch(/dangerouslySetInnerHTML/);
      expect(content).not.toMatch(/window\.(?:confirm|alert|prompt)/);
      expect(content).not.toMatch(/https?:\/\//);
      expect(content).not.toMatch(/\bfetch\s*\(/);
    }
  });

  it("renders directional python_rewrite_order labels for deny vs warn/hint, resolves cleared-draft Tester deadlock, pre-validates file import size/type, and tracks fetch errorOperation (WR-02, WR-03, WR-04, IN-01)", async () => {
    const pythonConflicts: RuleConflictWarning[] = [
      {
        kind: "python_rewrite_order",
        packId: "team-safety",
        ruleId: "py-deny",
        relatedRuleId: "python_unbuffered",
        severity: "deny",
        detail: "Custom deny before python_unbuffered",
      },
      {
        kind: "python_rewrite_order",
        packId: "team-safety",
        ruleId: "py-warn",
        relatedRuleId: "python_unbuffered",
        severity: "warn",
        detail: "python_unbuffered before warn",
      },
    ];
    const pythonPack: RulePack = {
      schemaVersion: 1,
      id: "team-safety",
      name: "Team Safety",
      version: "1.0.0",
      enabled: true,
      rules: [
        {
          id: "py-deny",
          enabled: true,
          matcher: "commandPrefix",
          pattern: "python -c",
          severity: "deny",
          message: "Deny python -c",
        },
        {
          id: "py-warn",
          enabled: true,
          matcher: "commandPrefix",
          pattern: "python",
          severity: "warn",
          message: "Warn python",
        },
      ],
    };

    const onTestRules = vi.fn(
      async (): Promise<TestRulesResult> => ({
        ok: true,
        decision: "allow",
        hasAllowMarker: false,
        strictMode: true,
        winningMatch: null,
        shadowedMatches: [],
        exemptedMatches: [],
        hintMatches: [],
      }),
    );

    const { rerender } = render(
      <I18nProvider localePref="en">
        <RulesView
          {...makeDefaultProps({
            rulesData: makeRulesSnapshot({
              packs: [pythonPack],
              conflicts: pythonConflicts,
            }),
            onTestRules,
            draftSeed: {
              id: 1,
              draftRule: {
                id: "seeded-rule",
                enabled: true,
                matcher: "commandPrefix",
                pattern: "pip install",
                severity: "warn",
                message: "Seeded warn",
              },
              sampleCommand: "pip install requests",
            },
          })}
        />
      </I18nProvider>,
    );

    // WR-02: Rule List shows directional python_rewrite_order labels in English
    fireEvent.click(screen.getByRole("tab", { name: "Rule List" }));
    const teamCard = screen.getByTestId("rules-pack-card-team-safety");
    fireEvent.click(within(teamCard).getByRole("button", { name: /Team Safety/ }));
    expect(
      within(teamCard).getByText(
        "Order: team-safety/py-deny runs before python_unbuffered rewrite",
      ),
    ).toBeTruthy();
    expect(
      within(teamCard).getByText(
        "Order: python_unbuffered rewrite runs before team-safety/py-warn",
      ),
    ).toBeTruthy();

    // WR-03: Clearing all draft fields after draftSeed auto-checked includeDraftInDryRun must NOT deadlock Dry-Run
    fireEvent.click(screen.getByRole("tab", { name: "Import & Draft" }));
    fireEvent.change(screen.getByLabelText("Rule ID (slug)"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Pattern"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Guidance / Block Message"), { target: { value: "" } });

    fireEvent.click(screen.getByRole("tab", { name: "Dry-Run Tester" }));
    const includeSwitch = screen.getByRole("switch", { name: "Include Unsaved Draft Rule" });
    expect(includeSwitch.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Run Dry-Run" }));
    });
    expect(onTestRules).toHaveBeenCalledTimes(1);
    expect(onTestRules).toHaveBeenLastCalledWith({
      command: "pip install requests",
      strictMode: true,
    });

    // WR-04: Non-JSON file & oversized JSON file rejected BEFORE FileReader.readAsText is invoked
    fireEvent.click(screen.getByRole("tab", { name: "Import & Draft" }));
    const readAsTextSpy = vi.spyOn(FileReader.prototype, "readAsText");
    const fileInput = screen.getByTestId("rules-import-file-input") as HTMLInputElement;

    const badExtFile = new File(["not json"], "diagram.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [badExtFile] } });
    expect(readAsTextSpy).not.toHaveBeenCalled();
    expect(screen.getByText("Only local .json rule pack files are supported.")).toBeTruthy();
    expect(fileInput.value).toBe("");

    const oversizedFile = new File(["x".repeat(MAX_RULE_PACK_JSON_BYTES + 1)], "huge-pack.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput, { target: { files: [oversizedFile] } });
    expect(readAsTextSpy).not.toHaveBeenCalled();
    expect(screen.getByText("Selected file exceeds the 128 KiB JSON size limit.")).toBeTruthy();
    expect(fileInput.value).toBe("");

    // Windows empty file.type on valid .json file IS accepted
    const winEmptyMimeFile = new File(
      [JSON.stringify(COMMUNITY_EXAMPLE_RULE_PACK)],
      "win-pack.json",
      {
        type: "",
      },
    );
    fireEvent.change(fileInput, { target: { files: [winEmptyMimeFile] } });
    expect(readAsTextSpy).toHaveBeenCalledTimes(1);

    // IN-01 + WR-02 zh-CN: errorOperation="fetch" overrides local lastOp="test" after Dry-Run
    rerender(
      <I18nProvider localePref="zh-CN">
        <RulesView
          {...makeDefaultProps({
            rulesData: makeRulesSnapshot({
              packs: [pythonPack],
              conflicts: pythonConflicts,
            }),
            errorCode: "REFRESH_TIMEOUT",
            errorOperation: "fetch",
          })}
        />
      </I18nProvider>,
    );
    expect(screen.getByText("加载防呆规则失败（REFRESH_TIMEOUT）。")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "规则清单" }));
    const zhCard = screen.getByTestId("rules-pack-card-team-safety");
    expect(
      within(zhCard).getByText("顺序提示：python_unbuffered 改写先于 team-safety/py-warn 执行"),
    ).toBeTruthy();
  });
});
