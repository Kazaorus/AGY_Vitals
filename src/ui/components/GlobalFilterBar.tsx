import { RotateCcw, Search, X } from "lucide-react";

export interface GlobalSessionOption {
  conversationId: string;
  label: string;
}

export interface GlobalFilterBarProps {
  sessions: readonly GlobalSessionOption[];
  selectedSessionId: string;
  keyword: string;
  hasActiveFilters: boolean;
  matchedTaskCount: number;
  totalTaskCount: number;
  onSessionChange: (sessionId: string) => void;
  onKeywordChange: (keyword: string) => void;
  onResetFilters: () => void;
}

/**
 * Global dashboard 3D filter toolbar providing session selector, live keyword search with clear button,
 * one-click Reset Filters action, and aria-live task count feedback.
 */
export function GlobalFilterBar({
  sessions,
  selectedSessionId,
  keyword,
  hasActiveFilters,
  matchedTaskCount,
  totalTaskCount,
  onSessionChange,
  onKeywordChange,
  onResetFilters,
}: GlobalFilterBarProps) {
  return (
    <div className="rounded-lg border border-line-1 bg-surface-2 p-2">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Filter by Session"
          value={selectedSessionId}
          onChange={(event) => onSessionChange(event.target.value)}
          className="h-8 min-w-[160px] max-w-[260px] rounded border border-line-1 bg-surface-1 px-2 text-sm font-normal text-fg-1"
        >
          <option value="all">All Sessions</option>
          {sessions.map((session) => (
            <option key={session.conversationId} value={session.conversationId}>
              {session.label}
            </option>
          ))}
        </select>

        <div className="flex min-w-[180px] flex-1 items-center gap-2">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search
              size={16}
              className="pointer-events-none absolute left-2 text-fg-3"
              aria-hidden="true"
            />
            <input
              type="search"
              aria-label="Filter tasks by keyword"
              placeholder="Search tasks, commands, or sessions..."
              value={keyword}
              onChange={(event) => onKeywordChange(event.target.value)}
              className="h-8 w-full min-w-0 rounded border border-line-1 bg-surface-1 pl-8 pr-2 text-sm font-normal text-fg-1 placeholder:text-fg-3"
            />
          </div>

          {keyword.length > 0 ? (
            <button
              type="button"
              aria-label="Clear Search"
              title="Clear Search"
              onClick={() => onKeywordChange("")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-line-1 bg-surface-1 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
            >
              <X size={16} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {hasActiveFilters ? (
          <button
            type="button"
            onClick={onResetFilters}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded border border-line-1 bg-surface-1 px-2 text-xs font-semibold text-fg-1 transition-colors hover:bg-surface-3"
          >
            <RotateCcw size={16} aria-hidden="true" />
            <span>Reset Filters</span>
          </button>
        ) : null}

        <span
          aria-live="polite"
          className="ml-auto whitespace-nowrap text-xs font-semibold text-fg-2"
        >
          Showing {matchedTaskCount} of {totalTaskCount} tasks
        </span>
      </div>
    </div>
  );
}
