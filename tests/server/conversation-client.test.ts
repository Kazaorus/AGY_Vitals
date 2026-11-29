import { describe, expect, it, vi } from "vitest";
import {
  ConversationClient,
  normalizeLsBaseUrl,
} from "../../src/server/conversation/conversation-client";

const TEST_CSRF_TOKEN = "csrf-secret-uuid-9876-5432-abcdef";

describe("normalizeLsBaseUrl", () => {
  it("prepends http://, strips userinfo credentials, and removes trailing slashes", () => {
    expect(normalizeLsBaseUrl("localhost:9335")).toBe("http://localhost:9335");
    expect(normalizeLsBaseUrl("  http://localhost:9335///  ")).toBe("http://localhost:9335");
    expect(normalizeLsBaseUrl("https://user:secretPass@127.0.0.1:5387/")).toBe(
      "https://127.0.0.1:5387",
    );
    expect(normalizeLsBaseUrl("admin:hunter2@127.0.0.1:9335/api/")).toBe(
      "http://127.0.0.1:9335/api",
    );
    expect(normalizeLsBaseUrl("   ")).toBe("");
  });
});

describe("ConversationClient", () => {
  it("sends Connect HTTP+JSON headers with x-antigravity-csrf-token and parses ListConversations and GetConversation", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, init });

      if (url.endsWith("/ListConversations")) {
        return new Response(
          JSON.stringify({
            conversations: [
              {
                id: "conv-root-1",
                annotations: { title: "Primary Workspace", archived: false },
                metadata: {
                  createTime: "2026-11-27T01:00:00Z",
                  rootConversationId: "conv-root-1",
                },
                state: {
                  summary: "Fallback Summary",
                  runState: "RUN_STATE_RUNNING",
                  updateTime: "2026-11-27T01:05:00Z",
                },
              },
              {
                id: "conv-child-1",
                metadata: {
                  createTime: "2026-11-27T01:02:00Z",
                  parentConversationId: "conv-root-1",
                  rootConversationId: "conv-root-1",
                },
                state: {
                  summary: "Child Worker Summary",
                  runState: "RUN_STATE_CUSTOM_FUTURE",
                  updateTime: "2026-11-27T01:04:00Z",
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          id: "conv-root-1",
          annotations: { title: "Primary Workspace" },
          metadata: {
            createTime: "2026-11-27T01:00:00Z",
            parentConversationId: "conv-parent-0",
            rootConversationId: "conv-parent-0",
          },
          state: {
            runState: "RUN_STATE_IDLE",
            updateTime: "2026-11-27T01:06:00Z",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const client = new ConversationClient({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "http://user:pass@localhost:9335/",
        ANTIGRAVITY_CSRF_TOKEN: TEST_CSRF_TOKEN,
      },
      fetchFn: fetchMock,
      nowFn: () => Date.parse("2026-11-27T01:10:00Z"),
    });

    const list = await client.listConversations();
    expect(list).toEqual([
      {
        id: "conv-root-1",
        title: "Primary Workspace",
        runState: "RUN_STATE_RUNNING",
        updateTime: "2026-11-27T01:05:00Z",
        createTime: "2026-11-27T01:00:00Z",
        rootConversationId: "conv-root-1",
        archived: false,
      },
      {
        id: "conv-child-1",
        title: "Child Worker Summary",
        runState: "RUN_STATE_UNKNOWN",
        updateTime: "2026-11-27T01:04:00Z",
        createTime: "2026-11-27T01:02:00Z",
        parentConversationId: "conv-root-1",
        rootConversationId: "conv-root-1",
      },
    ]);

    const single = await client.getConversation("conv-root-1");
    expect(single).toEqual({
      id: "conv-root-1",
      title: "Primary Workspace",
      runState: "RUN_STATE_IDLE",
      updateTime: "2026-11-27T01:06:00Z",
      createTime: "2026-11-27T01:00:00Z",
      parentConversationId: "conv-parent-0",
      rootConversationId: "conv-parent-0",
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(
      "http://localhost:9335/product.v1.ConversationService/ListConversations",
    );
    expect(calls[1]?.url).toBe(
      "http://localhost:9335/product.v1.ConversationService/GetConversation",
    );

    for (const call of calls) {
      expect(call.init?.method).toBe("POST");
      const headers = call.init?.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/json");
      expect(headers["Connect-Protocol-Version"]).toBe("1");
      expect(headers["x-antigravity-csrf-token"]).toBe(TEST_CSRF_TOKEN);
      expect(headers["x-codeium-csrf-token"]).toBeUndefined();
      expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    }

    const status = client.getStatus();
    expect(status).toEqual({
      mode: "ls_and_fs",
      lastAttemptAt: "2026-11-27T01:10:00.000Z",
      lastSuccessAt: "2026-11-27T01:10:00.000Z",
      endpoint: "localhost:9335",
    });
    expect(JSON.stringify(status)).not.toContain(TEST_CSRF_TOKEN);
    expect(JSON.stringify(status)).not.toContain("user:pass");
  });

  it("queries child subagent conversations when parentConversationId is provided", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        parentConversationId: "conv-root-99",
        pageSize: 20,
      });

      return new Response(
        JSON.stringify({
          conversations: [
            {
              id: "subagent-1",
              metadata: {
                parentConversationId: "conv-root-99",
                rootConversationId: "conv-root-99",
              },
              state: { summary: "Worker A", runState: "RUN_STATE_RUNNING" },
            },
          ],
        }),
        { status: 200 },
      );
    });

    const client = new ConversationClient({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "localhost:9335",
        ANTIGRAVITY_CSRF_TOKEN: TEST_CSRF_TOKEN,
      },
      fetchFn: fetchMock,
    });

    const children = await client.listConversations({ parentConversationId: "conv-root-99" });
    expect(children).toHaveLength(1);
    expect(children[0]?.id).toBe("subagent-1");
    expect(children[0]?.parentConversationId).toBe("conv-root-99");
  });

  it("degrades immediately to fs_only (missing_env) without calling fetch when env vars are missing", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new ConversationClient({
      env: { ANTIGRAVITY_LS_ADDRESS: "localhost:9335" },
      fetchFn: fetchMock,
      nowFn: () => Date.parse("2026-11-27T01:20:00Z"),
    });

    const conversations = await client.listConversations();
    const single = await client.getConversation("conv-1");

    expect(conversations).toEqual([]);
    expect(single).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    const status = client.getStatus();
    expect(status.mode).toBe("fs_only");
    expect(status.degradedReason).toBe("missing_env");
    expect(status.degradedDetail).toContain("ANTIGRAVITY_CSRF_TOKEN");
    expect(status.endpoint).toBe("localhost:9335");
  });

  it("maps timeout, auth_error, unreachable, and invalid_response cleanly without leaking CSRF tokens", async () => {
    const baseEnv = {
      ANTIGRAVITY_LS_ADDRESS: "localhost:9335",
      ANTIGRAVITY_CSRF_TOKEN: TEST_CSRF_TOKEN,
    };

    // 1. timeout
    const timeoutClient = new ConversationClient({
      env: baseEnv,
      fetchFn: vi.fn<typeof fetch>(async () => {
        const err = new Error(`Timeout hitting endpoint with ${TEST_CSRF_TOKEN}`);
        err.name = "TimeoutError";
        throw err;
      }),
    });
    expect(await timeoutClient.listConversations()).toEqual([]);
    const timeoutStatus = timeoutClient.getStatus();
    expect(timeoutStatus.mode).toBe("fs_only");
    expect(timeoutStatus.degradedReason).toBe("timeout");
    expect(JSON.stringify(timeoutStatus)).not.toContain(TEST_CSRF_TOKEN);

    // 2. auth_error (401 / 403)
    const authClient = new ConversationClient({
      env: baseEnv,
      fetchFn: vi.fn<typeof fetch>(async () => new Response("Unauthorized", { status: 401 })),
    });
    expect(await authClient.listConversations()).toEqual([]);
    expect(authClient.getStatus().degradedReason).toBe("auth_error");

    const forbiddenClient = new ConversationClient({
      env: baseEnv,
      fetchFn: vi.fn<typeof fetch>(async () => new Response("Forbidden", { status: 403 })),
    });
    expect(await forbiddenClient.listConversations()).toEqual([]);
    expect(forbiddenClient.getStatus().degradedReason).toBe("auth_error");

    // 3. unreachable (ECONNREFUSED + HTTP 503)
    const refusedClient = new ConversationClient({
      env: baseEnv,
      fetchFn: vi.fn<typeof fetch>(async () => {
        throw new Error(`connect ECONNREFUSED 127.0.0.1:9335 token=${TEST_CSRF_TOKEN}`);
      }),
    });
    expect(await refusedClient.listConversations()).toEqual([]);
    const refusedStatus = refusedClient.getStatus();
    expect(refusedStatus.degradedReason).toBe("unreachable");
    expect(JSON.stringify(refusedStatus)).not.toContain(TEST_CSRF_TOKEN);

    // 4. invalid_response (malformed JSON and wrong payload shape)
    const malformedJsonClient = new ConversationClient({
      env: baseEnv,
      fetchFn: vi.fn<typeof fetch>(async () => new Response("not-json{{{", { status: 200 })),
    });
    expect(await malformedJsonClient.listConversations()).toEqual([]);
    expect(malformedJsonClient.getStatus().degradedReason).toBe("invalid_response");

    const badShapeClient = new ConversationClient({
      env: baseEnv,
      fetchFn: vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ conversations: "invalid" }), { status: 200 }),
      ),
    });
    expect(await badShapeClient.listConversations()).toEqual([]);
    expect(badShapeClient.getStatus().degradedReason).toBe("invalid_response");
  });

  it("throttles automatic retries within cooldown and recovers immediately via retryConnection()", async () => {
    let nowMs = Date.parse("2026-11-27T02:00:00Z");
    let shouldFail = true;

    const fetchMock = vi.fn<typeof fetch>(async () => {
      if (shouldFail) {
        throw new Error("ECONNREFUSED");
      }
      return new Response(
        JSON.stringify({
          conversations: [
            {
              id: "conv-recovered",
              annotations: { title: "Recovered Session" },
              state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-11-27T02:00:04Z" },
            },
          ],
        }),
        { status: 200 },
      );
    });

    const client = new ConversationClient({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "localhost:9335",
        ANTIGRAVITY_CSRF_TOKEN: TEST_CSRF_TOKEN,
      },
      fetchFn: fetchMock,
      retryCooldownMs: 10_000,
      nowFn: () => nowMs,
    });

    // Initial failure triggers fs_only
    expect(await client.listConversations()).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getStatus().mode).toBe("fs_only");

    // Within 10s cooldown (t + 4000ms), regular calls do not hit network
    nowMs += 4_000;
    shouldFail = false;
    expect(await client.listConversations()).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // retryConnection() bypasses cooldown and restores ls_and_fs
    nowMs += 1_000;
    const retryResult = await client.retryConnection();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(retryResult.status.mode).toBe("ls_and_fs");
    expect(retryResult.status.degradedReason).toBeUndefined();
    expect(retryResult.status.lastSuccessAt).toBe("2026-11-27T02:00:05.000Z");
    expect(retryResult.conversations).toHaveLength(1);
    expect(retryResult.conversations[0]?.id).toBe("conv-recovered");
  });
});
