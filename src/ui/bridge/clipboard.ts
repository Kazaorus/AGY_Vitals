/**
 * Unified WebView clipboard helper for MCP App surfaces.
 * Attempts navigator.clipboard.writeText first, then falls back synchronously to
 * document.execCommand("copy") via an offscreen readonly textarea when the host
 * iframe sandbox blocks the Async Clipboard API via Permissions-Policy.
 * Only returns fallbackText when both strategies fail.
 */

export interface ClipboardCopyResult {
  ok: boolean;
  fallbackText?: string;
}

function tryExecCommandCopy(text: string): boolean {
  if (typeof document === "undefined" || !document.body) {
    return false;
  }
  const execCommand = (document as Document & { execCommand?: (commandId: string) => boolean })
    .execCommand;
  if (typeof execCommand !== "function") {
    return false;
  }

  const previousActive =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.tabIndex = -1;
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";

  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return execCommand.call(document, "copy") === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previousActive?.isConnected) {
      try {
        previousActive.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors in constrained WebView environments.
      }
    }
  }
}

export async function copyTextWithFallback(text: string): Promise<ClipboardCopyResult> {
  try {
    const clipboard = globalThis.navigator?.clipboard;
    if (clipboard && typeof clipboard.writeText === "function") {
      await clipboard.writeText(text);
      return { ok: true };
    }
  } catch {
    // Fall through to synchronous execCommand copy fallback.
  }

  if (tryExecCommandCopy(text)) {
    return { ok: true };
  }

  return { ok: false, fallbackText: text };
}
