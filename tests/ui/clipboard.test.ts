import { afterEach, describe, expect, it, vi } from "vitest";
import { copyTextWithFallback } from "../../src/ui/bridge/clipboard";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");

function restoreClipboardGlobals(): void {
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
}

afterEach(() => {
  restoreClipboardGlobals();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("copyTextWithFallback", () => {
  it("uses navigator.clipboard.writeText as primary path without calling execCommand", async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    const execCommandMock = vi.fn().mockReturnValue(true);

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: execCommandMock,
      configurable: true,
    });

    const result = await copyTextWithFallback("primary payload");

    expect(result).toEqual({ ok: true });
    expect(writeTextMock).toHaveBeenCalledWith("primary payload");
    expect(execCommandMock).not.toHaveBeenCalled();
  });

  it("falls back synchronously to document.execCommand('copy') when clipboard.writeText throws and restores focus", async () => {
    const writeTextMock = vi.fn().mockRejectedValue(new Error("Permissions-Policy blocked"));
    const observed: Array<{
      readOnly: boolean;
      value: string;
      position: string;
      opacity: string;
    }> = [];
    const execCommandMock = vi.fn((command: string) => {
      const textarea = document.querySelector("textarea");
      if (textarea) {
        observed.push({
          readOnly: textarea.readOnly,
          value: textarea.value,
          position: textarea.style.position,
          opacity: textarea.style.opacity,
        });
      }
      return command === "copy";
    });

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: execCommandMock,
      configurable: true,
    });

    const triggerButton = document.createElement("button");
    triggerButton.textContent = "Copy";
    document.body.appendChild(triggerButton);
    triggerButton.focus();

    const result = await copyTextWithFallback("sandbox fallback payload");

    expect(result).toEqual({ ok: true });
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(execCommandMock).toHaveBeenCalledWith("copy");
    expect(observed).toHaveLength(1);
    expect(observed[0]).toEqual({
      readOnly: true,
      value: "sandbox fallback payload",
      position: "fixed",
      opacity: "0",
    });
    // Temporary textarea must be cleaned up and prior focus restored.
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(triggerButton);
  });

  it("falls back to execCommand when navigator.clipboard is missing", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    const execCommandMock = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", {
      value: execCommandMock,
      configurable: true,
    });

    const result = await copyTextWithFallback("missing clipboard api");

    expect(result).toEqual({ ok: true });
    expect(execCommandMock).toHaveBeenCalledWith("copy");
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("returns { ok: false, fallbackText } only when both clipboard.writeText and execCommand fail", async () => {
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

    const resultWhenFalse = await copyTextWithFallback("both failed");
    expect(resultWhenFalse).toEqual({ ok: false, fallbackText: "both failed" });
    expect(document.querySelector("textarea")).toBeNull();

    execCommandMock.mockImplementationOnce(() => {
      throw new Error("execCommand blocked");
    });
    const resultWhenThrown = await copyTextWithFallback("both threw");
    expect(resultWhenThrown).toEqual({ ok: false, fallbackText: "both threw" });
    expect(document.querySelector("textarea")).toBeNull();
  });
});
