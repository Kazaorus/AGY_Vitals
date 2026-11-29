import {
  CONVERSATION_RETRY_COOLDOWN_MS,
  CONVERSATION_RPC_TIMEOUT_MS,
  type ConversationDegradedReason,
  type ConversationRecord,
  type ConversationRunState,
  type ConversationServiceStatus,
  MAX_ACTIVE_SESSIONS,
  redactLogForCopy,
} from "../../shared/index";

/**
 * Configuration options for ConversationClient.
 */
export interface ConversationClientOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  retryCooldownMs?: number;
  nowFn?: () => number;
}

interface RawConversationMetadata {
  createTime?: unknown;
  parentConversationId?: unknown;
  rootConversationId?: unknown;
}

interface RawConversationAnnotations {
  title?: unknown;
  archived?: unknown;
}

interface RawConversationState {
  summary?: unknown;
  runState?: unknown;
  updateTime?: unknown;
}

interface RawConversationPayload {
  id?: unknown;
  metadata?: RawConversationMetadata;
  annotations?: RawConversationAnnotations;
  state?: RawConversationState;
}

interface RawListConversationsResponse {
  conversations?: unknown;
  nextPageToken?: unknown;
}

interface RawGetConversationResponse {
  conversation?: unknown;
}

const VALID_RUN_STATES = new Set<ConversationRunState>([
  "RUN_STATE_IDLE",
  "RUN_STATE_RUNNING",
  "RUN_STATE_CANCELLING",
  "RUN_STATE_UNKNOWN",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function normalizeRunState(value: unknown): ConversationRunState {
  if (typeof value === "string" && VALID_RUN_STATES.has(value as ConversationRunState)) {
    return value as ConversationRunState;
  }
  return "RUN_STATE_UNKNOWN";
}

function stripUserInfoFallback(raw: string): string {
  const withScheme = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/@\s]+@)(.+)$/.exec(raw);
  if (withScheme) {
    return `${withScheme[1]}${withScheme[3]}`;
  }
  const bare = /^([^/@\s]+@)(.+)$/.exec(raw);
  if (bare) {
    return bare[2];
  }
  return raw;
}

/**
 * Normalizes a raw Antigravity Language Server address into a clean HTTP/HTTPS base URL
 * without trailing slashes or embedded userinfo credentials.
 */
export function normalizeLsBaseUrl(rawAddress: string): string {
  const trimmed = rawAddress.trim();
  if (trimmed.length === 0) {
    return "";
  }

  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${stripUserInfoFallback(trimmed)}`;

  try {
    const parsed = new URL(withScheme);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    const stripped = stripUserInfoFallback(trimmed).replace(/\/+$/, "");
    const ensuredScheme = /^https?:\/\//i.test(stripped) ? stripped : `http://${stripped}`;
    return ensuredScheme.replace(/\/+$/, "");
  }
}

function extractSafeEndpoint(baseUrl: string): string | undefined {
  if (!baseUrl) {
    return undefined;
  }
  try {
    const parsed = new URL(baseUrl);
    return parsed.host || undefined;
  } catch {
    const withoutScheme = baseUrl.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    const stripped = stripUserInfoFallback(withoutScheme);
    return stripped.length > 0 ? redactLogForCopy(stripped) : undefined;
  }
}

function sanitizeDetail(detail: string, csrfToken: string): string {
  let sanitized = detail;
  if (csrfToken.length > 0) {
    sanitized = sanitized.split(csrfToken).join("<REDACTED>");
  }
  return redactLogForCopy(sanitized).slice(0, 300);
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function parseConversationRecord(raw: unknown): ConversationRecord | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const payload = raw as RawConversationPayload;
  const id = asNonEmptyString(payload.id);
  if (!id) {
    return null;
  }

  const metadata = isPlainObject(payload.metadata) ? payload.metadata : undefined;
  const annotations = isPlainObject(payload.annotations) ? payload.annotations : undefined;
  const state = isPlainObject(payload.state) ? payload.state : undefined;

  const title = asNonEmptyString(annotations?.title) ?? asNonEmptyString(state?.summary);
  const runState = normalizeRunState(state?.runState);
  const updateTime = asNonEmptyString(state?.updateTime);
  const createTime = asNonEmptyString(metadata?.createTime);
  const parentConversationId = asNonEmptyString(metadata?.parentConversationId);
  const rootConversationId = asNonEmptyString(metadata?.rootConversationId);
  const archived = typeof annotations?.archived === "boolean" ? annotations.archived : undefined;

  return {
    id,
    ...(title !== undefined ? { title } : {}),
    runState,
    ...(updateTime !== undefined ? { updateTime } : {}),
    ...(createTime !== undefined ? { createTime } : {}),
    ...(parentConversationId !== undefined ? { parentConversationId } : {}),
    ...(rootConversationId !== undefined ? { rootConversationId } : {}),
    ...(archived !== undefined ? { archived } : {}),
  };
}

/**
 * Connect HTTP+JSON client for Antigravity ConversationService with a hard 2000ms timeout,
 * automatic FS-Only Mode fallback, cooldown throttling, and manual retry probing.
 */
export class ConversationClient {
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retryCooldownMs: number;
  private readonly nowFn: () => number;

  private status: ConversationServiceStatus;
  private lastFailureAtMs = Number.NEGATIVE_INFINITY;

  constructor(options: ConversationClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? CONVERSATION_RPC_TIMEOUT_MS;
    this.retryCooldownMs = options.retryCooldownMs ?? CONVERSATION_RETRY_COOLDOWN_MS;
    this.nowFn = options.nowFn ?? (() => Date.now());

    const nowIso = new Date(this.nowFn()).toISOString();
    const rawAddress = this.env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? "";
    const csrfToken = this.env.ANTIGRAVITY_CSRF_TOKEN?.trim() ?? "";
    const baseUrl = normalizeLsBaseUrl(rawAddress);
    const endpoint = extractSafeEndpoint(baseUrl);

    if (!rawAddress || !csrfToken || !baseUrl) {
      this.status = {
        mode: "fs_only",
        degradedReason: "missing_env",
        degradedDetail: this.describeMissingEnv(rawAddress, csrfToken),
        lastAttemptAt: nowIso,
        ...(endpoint ? { endpoint } : {}),
      };
    } else {
      this.status = {
        mode: "ls_and_fs",
        lastAttemptAt: nowIso,
        ...(endpoint ? { endpoint } : {}),
      };
    }
  }

  /**
   * Returns an immutable snapshot of the current ConversationService connection status.
   */
  getStatus(): ConversationServiceStatus {
    return { ...this.status };
  }

  /**
   * Lists conversations from ConversationService, returning an empty array on FS-Only fallback.
   */
  async listConversations(options?: {
    pageSize?: number;
    parentConversationId?: string;
    includeArchived?: boolean;
    forceProbe?: boolean;
  }): Promise<ConversationRecord[]> {
    const body: Record<string, unknown> = {
      pageSize: options?.pageSize ?? MAX_ACTIVE_SESSIONS,
    };
    if (options?.parentConversationId !== undefined) {
      body.parentConversationId = options.parentConversationId;
    }
    if (options?.includeArchived !== undefined) {
      body.includeArchived = options.includeArchived;
    }

    const payload = await this.postRpc<ConversationRecord[]>(
      "ListConversations",
      body,
      options?.forceProbe ?? false,
      (raw) => {
        if (!isPlainObject(raw)) {
          return null;
        }
        const typed = raw as RawListConversationsResponse;
        if ("conversations" in typed) {
          if (!Array.isArray(typed.conversations)) {
            return null;
          }
          const records: ConversationRecord[] = [];
          for (const item of typed.conversations) {
            const record = parseConversationRecord(item);
            if (!record) {
              return null;
            }
            records.push(record);
          }
          return records;
        }
        // Proto3 omits empty repeated fields when serialized to JSON.
        if (Object.keys(typed).length === 0 || "nextPageToken" in typed) {
          return [];
        }
        return null;
      },
    );

    return payload ?? [];
  }

  /**
   * Fetches a single conversation record by ID, returning null if unavailable or degraded.
   */
  async getConversation(
    conversationId: string,
    options?: { forceProbe?: boolean },
  ): Promise<ConversationRecord | null> {
    if (!conversationId.trim()) {
      return null;
    }

    return this.postRpc<ConversationRecord>(
      "GetConversation",
      { conversationId },
      options?.forceProbe ?? false,
      (raw) => {
        if (!isPlainObject(raw)) {
          return null;
        }
        const wrapper = raw as RawGetConversationResponse;
        const candidate = "conversation" in wrapper ? wrapper.conversation : raw;
        return parseConversationRecord(candidate);
      },
    );
  }

  /**
   * Bypasses cooldown throttling to actively probe ConversationService connectivity.
   */
  async retryConnection(): Promise<{
    status: ConversationServiceStatus;
    conversations: ConversationRecord[];
  }> {
    const conversations = await this.listConversations({
      pageSize: MAX_ACTIVE_SESSIONS,
      forceProbe: true,
    });
    return {
      status: this.getStatus(),
      conversations,
    };
  }

  private describeMissingEnv(rawAddress: string, csrfToken: string): string {
    const missing: string[] = [];
    if (!rawAddress) {
      missing.push("ANTIGRAVITY_LS_ADDRESS");
    }
    if (!csrfToken) {
      missing.push("ANTIGRAVITY_CSRF_TOKEN");
    }
    return `Missing required environment variable(s): ${missing.join(", ")}`;
  }

  private markDegraded(
    reason: ConversationDegradedReason,
    detail: string,
    nowMs: number,
    endpoint: string | undefined,
    csrfToken: string,
  ): void {
    this.lastFailureAtMs = nowMs;
    this.status = {
      mode: "fs_only",
      degradedReason: reason,
      degradedDetail: sanitizeDetail(detail, csrfToken),
      lastAttemptAt: new Date(nowMs).toISOString(),
      ...(this.status.lastSuccessAt !== undefined
        ? { lastSuccessAt: this.status.lastSuccessAt }
        : {}),
      ...(endpoint !== undefined ? { endpoint } : {}),
    };
  }

  private markSuccess(nowMs: number, endpoint: string | undefined): void {
    const nowIso = new Date(nowMs).toISOString();
    this.lastFailureAtMs = Number.NEGATIVE_INFINITY;
    this.status = {
      mode: "ls_and_fs",
      lastAttemptAt: nowIso,
      lastSuccessAt: nowIso,
      ...(endpoint !== undefined ? { endpoint } : {}),
    };
  }

  private async postRpc<T>(
    method: "ListConversations" | "GetConversation",
    body: Record<string, unknown>,
    forceProbe: boolean,
    validateAndTransform: (raw: unknown) => T | null,
  ): Promise<T | null> {
    const nowMs = this.nowFn();
    const rawAddress = this.env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? "";
    const csrfToken = this.env.ANTIGRAVITY_CSRF_TOKEN?.trim() ?? "";
    const baseUrl = normalizeLsBaseUrl(rawAddress);
    const endpoint = extractSafeEndpoint(baseUrl);

    if (!rawAddress || !csrfToken || !baseUrl) {
      this.markDegraded(
        "missing_env",
        this.describeMissingEnv(rawAddress, csrfToken),
        nowMs,
        endpoint,
        csrfToken,
      );
      return null;
    }

    if (
      this.status.mode === "fs_only" &&
      !forceProbe &&
      nowMs - this.lastFailureAtMs < this.retryCooldownMs
    ) {
      return null;
    }

    let response: Response;
    try {
      response = await this.fetchFn(`${baseUrl}/product.v1.ConversationService/${method}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (isTimeoutError(error)) {
        const message =
          error instanceof Error
            ? `Request timed out after ${this.timeoutMs}ms (${error.message})`
            : `Request timed out after ${this.timeoutMs}ms`;
        this.markDegraded("timeout", message, nowMs, endpoint, csrfToken);
        return null;
      }

      const message = error instanceof Error ? error.message : String(error);
      this.markDegraded("unreachable", `Network error: ${message}`, nowMs, endpoint, csrfToken);
      return null;
    }

    if (response.status === 401 || response.status === 403) {
      this.markDegraded(
        "auth_error",
        `HTTP ${response.status} authentication rejected by ConversationService`,
        nowMs,
        endpoint,
        csrfToken,
      );
      return null;
    }

    if (!response.ok) {
      this.markDegraded(
        "unreachable",
        `HTTP ${response.status} ${response.statusText || "error"}`.trim(),
        nowMs,
        endpoint,
        csrfToken,
      );
      return null;
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.markDegraded(
        "invalid_response",
        `Malformed JSON payload: ${message}`,
        nowMs,
        endpoint,
        csrfToken,
      );
      return null;
    }

    const transformed = validateAndTransform(rawJson);
    if (transformed === null) {
      this.markDegraded(
        "invalid_response",
        `Unexpected ${method} response structure`,
        nowMs,
        endpoint,
        csrfToken,
      );
      return null;
    }

    this.markSuccess(nowMs, endpoint);
    return transformed;
  }
}
