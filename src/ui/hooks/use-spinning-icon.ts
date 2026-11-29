import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export const REFRESH_SPIN_CYCLE_MS = 600;
export const REFRESH_SPIN_FALLBACK_GRACE_MS = 80;

export interface UseSpinningIconOptions {
  cycleMs?: number;
  graceMs?: number;
}

export interface UseSpinningIconResult {
  spinning: boolean;
  onAnimationIteration: () => void;
}

/**
 * Keeps a refresh icon spinning until the current CSS 360-degree iteration completes.
 * Prevents abrupt mid-rotation snap-back on fast local MCP tool responses while
 * letting multi-cycle requests settle cleanly on an iteration boundary.
 */
export function useSpinningIcon(
  active: boolean,
  options?: UseSpinningIconOptions,
): UseSpinningIconResult {
  const cycleMs = options?.cycleMs ?? REFRESH_SPIN_CYCLE_MS;
  const graceMs = options?.graceMs ?? REFRESH_SPIN_FALLBACK_GRACE_MS;

  const [settling, setSettling] = useState(false);
  const activeRef = useRef(active);
  activeRef.current = active;

  const cycleStartMsRef = useRef<number | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    if (active) {
      clearFallbackTimer();
      if (cycleStartMsRef.current === null) {
        cycleStartMsRef.current = Date.now();
      }
      setSettling(true);
    }
  }, [active, clearFallbackTimer]);

  useEffect(() => {
    clearFallbackTimer();

    if (active) {
      return;
    }

    if (!settling) {
      cycleStartMsRef.current = null;
      return;
    }

    const now = Date.now();
    const startedAt = cycleStartMsRef.current ?? now;
    const elapsed = Math.max(0, now - startedAt);
    const intoCycle = elapsed % cycleMs;
    const remainingInCycle = cycleMs - intoCycle;
    const delayMs = remainingInCycle + graceMs;

    fallbackTimerRef.current = setTimeout(() => {
      fallbackTimerRef.current = null;
      if (!activeRef.current) {
        cycleStartMsRef.current = null;
        setSettling(false);
      }
    }, delayMs);

    return () => {
      clearFallbackTimer();
    };
  }, [active, settling, cycleMs, graceMs, clearFallbackTimer]);

  useEffect(() => {
    return () => {
      clearFallbackTimer();
    };
  }, [clearFallbackTimer]);

  const onAnimationIteration = useCallback(() => {
    if (activeRef.current) {
      cycleStartMsRef.current = Date.now();
      return;
    }
    clearFallbackTimer();
    cycleStartMsRef.current = null;
    setSettling(false);
  }, [clearFallbackTimer]);

  return {
    spinning: active || settling,
    onAnimationIteration,
  };
}
