import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GlobalFilterBar } from "../../src/ui/components/GlobalFilterBar";

afterEach(() => {
  cleanup();
});

const SAMPLE_SESSIONS = [
  { conversationId: "sess-1", label: "agy-vitals · Build UI · sess-1" },
  { conversationId: "sess-2", label: "api-server · Run Tests · sess-2" },
];

describe("GlobalFilterBar", () => {
  it("renders All Sessions + session options and triggers onSessionChange", () => {
    const onSessionChange = vi.fn();

    render(
      <GlobalFilterBar
        sessions={SAMPLE_SESSIONS}
        selectedSessionId="all"
        keyword=""
        hasActiveFilters={false}
        matchedTaskCount={12}
        totalTaskCount={12}
        onSessionChange={onSessionChange}
        onKeywordChange={vi.fn()}
        onResetFilters={vi.fn()}
      />,
    );

    const select = screen.getByRole("combobox", { name: "Filter by Session" });
    expect(screen.getByRole("option", { name: "All Sessions" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "agy-vitals · Build UI · sess-1" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "api-server · Run Tests · sess-2" })).toBeTruthy();

    fireEvent.change(select, { target: { value: "sess-2" } });
    expect(onSessionChange).toHaveBeenCalledWith("sess-2");

    // Reset Filters hidden when no filter is active
    expect(screen.queryByRole("button", { name: "Reset Filters" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Clear Search" })).toBeNull();
  });

  it("handles live keyword search, 32x32 Clear Search button, Reset Filters, and aria-live count", () => {
    const onKeywordChange = vi.fn();
    const onResetFilters = vi.fn();

    render(
      <GlobalFilterBar
        sessions={SAMPLE_SESSIONS}
        selectedSessionId="sess-1"
        keyword="vitest"
        hasActiveFilters={true}
        matchedTaskCount={3}
        totalTaskCount={12}
        onSessionChange={vi.fn()}
        onKeywordChange={onKeywordChange}
        onResetFilters={onResetFilters}
      />,
    );

    const input = screen.getByRole("searchbox", { name: "Filter tasks by keyword" });
    fireEvent.change(input, { target: { value: "playwright" } });
    expect(onKeywordChange).toHaveBeenCalledWith("playwright");

    const clearBtn = screen.getByRole("button", { name: "Clear Search" });
    expect(clearBtn.className).toContain("w-8");
    expect(clearBtn.className).toContain("h-8");
    fireEvent.click(clearBtn);
    expect(onKeywordChange).toHaveBeenCalledWith("");

    const resetBtn = screen.getByRole("button", { name: "Reset Filters" });
    fireEvent.click(resetBtn);
    expect(onResetFilters).toHaveBeenCalledTimes(1);

    const countEl = screen.getByText("Showing 3 of 12 tasks");
    expect(countEl.getAttribute("aria-live")).toBe("polite");
  });
});
