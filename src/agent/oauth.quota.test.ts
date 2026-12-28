/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthAccount, OAuthKind } from "./oauth/types";

vi.mock("vscode", () => ({ EventEmitter: class { event = () => ({ dispose() {} }); fire() {} } }));
vi.mock("../stores/featureStore", () => ({ MODEL_CATALOG: [] }));
import { clearOAuthCooldowns, consumeCodexResetCredit, disconnect, getAccountLimits, getOAuthQuotaLimits, initOAuth, listAccounts, streamOAuthChat } from "./oauth";

const saved = new Map<string, string>();

async function seed(kind: OAuthKind = "codex", extra: Partial<OAuthAccount> = {}): Promise<OAuthAccount> {
  const account: OAuthAccount = { id: `quota-${kind}`, kind, accessToken: "fixture-access", refreshToken: "fixture-refresh",
    accountId: "fixture-workspace", projectId: "fixture-project", expiresAt: Date.now() + 3_600_000, ...extra };
  saved.set(`ocursor.oauth.acct.${account.id}`, JSON.stringify(account));
  initOAuth({
    globalState: { get: (key: string, fallback: unknown) => key === "ocursor.oauth.accountIds" ? [account.id] : fallback, update: async () => {} },
    secrets: { get: async (key: string) => saved.get(key), store: async (key: string, value: string) => { saved.set(key, value); }, delete: async (key: string) => { saved.delete(key); } },
  } as unknown as Parameters<typeof initOAuth>[0]);
  await vi.waitFor(() => expect(listAccounts().some(item => item.id === account.id)).toBe(true));
  return account;
}

beforeEach(async () => {
  for (const account of listAccounts()) await disconnect(account.id);
  saved.clear();
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("bounded OAuth quota operations", () => {
  it("rejects unknown refresh accounts instead of showing an empty successful snapshot", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    await expect(getAccountLimits("unknown")).rejects.toThrow("not connected");
    await expect(consumeCodexResetCredit("unknown")).resolves.toMatchObject({ ok: false, message: "This account is no longer connected" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("times out an unresponsive quota transport and aborts its signal after 20 seconds", async () => {
    const account = await seed();
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      requestSignal = init?.signal as AbortSignal;
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetchMock);
    const rejected = expect(getAccountLimits(account.id)).rejects.toMatchObject({ name: "TimeoutError", message: "Quota refresh timed out after 20 seconds" });
    await vi.advanceTimersByTimeAsync(20_000);
    await rejected;
    expect(requestSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the same deadline for a response body that never finishes", async () => {
    const account = await seed();
    vi.useFakeTimers();
    const cancel = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"rate_limit":'));
          init?.signal?.addEventListener("abort", () => { cancel(); controller.error(init.signal!.reason); }, { once: true });
        },
      });
      return new Response(stream);
    }));
    const rejected = expect(getAccountLimits(account.id)).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(20_000);
    await rejected;
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a quota wait during shared refresh without cancelling token rotation", async () => {
    const account = await seed("codex", { expiresAt: Date.now() - 1 });
    let release!: (value: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const rejected = expect(getAccountLimits(account.id, controller.signal)).rejects.toMatchObject({ name: "AbortError", message: "Quota refresh cancelled" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    controller.abort();
    await rejected;
    release(Response.json({ access_token: "rotated-fixture", expires_in: 3600 }));
    await vi.waitFor(() => expect(JSON.parse(saved.get(`ocursor.oauth.acct.${account.id}`)!).accessToken).toBe("rotated-fixture"));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("cancels while resolving an Antigravity project and never sends the quota request", async () => {
    const account = await seed("antigravity", { projectId: undefined });
    let release!: (value: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const rejected = expect(getAccountLimits(account.id, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    controller.abort(); await rejected;
    release(Response.json({ cloudaicompanionProject: "resolved-fixture-project" }));
    await vi.waitFor(() => expect(JSON.parse(saved.get(`ocursor.oauth.acct.${account.id}`)!).projectId).toBe("resolved-fixture-project"));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects a completed refresh response after its account was disconnected", async () => {
    const account = await seed();
    let release!: (value: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const rejected = expect(getAccountLimits(account.id)).rejects.toThrow("no longer connected");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await disconnect(account.id);
    release(Response.json({ rate_limit: { primary_window: { used_percent: 25 } } }));
    await rejected;
  });

  it.each(["codex", "claude-code", "antigravity"] as const)("reports malformed %s quota JSON and cleans its deadline", async kind => {
    const account = await seed(kind);
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>not JSON</html>")));
    await expect(getAccountLimits(account.id)).rejects.toThrow("invalid JSON response");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the deadline and parent abort listener after a successful quota refresh", async () => {
    const account = await seed();
    vi.useFakeTimers();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json({ rate_limit: { primary_window: { used_percent: 25, reset_at: 1_900_000_000 } }, rate_limit_reset_credits: { available_count: 2 } });
    }));
    await expect(getAccountLimits(account.id, controller.signal)).resolves.toMatchObject({ limits: [{ remaining: 75 }], resetCredits: 2 });
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

describe("shared quota readings", () => {
  const usage = () => Response.json({ rate_limit: { primary_window: { used_percent: 25 } } });

  it("sends one request for concurrent agents and reuses it briefly", async () => {
    await seed();
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => usage()); vi.stubGlobal("fetch", fetchMock);
    const results = await Promise.all(Array.from({ length: 8 }, () => getOAuthQuotaLimits("codex")));
    expect(results.every(limits => limits[0].remaining === 75)).toBe(true);
    await getOAuthQuotaLimits("codex");
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(45_000);
    await getOAuthQuotaLimits("codex");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not fail other agents when one stops waiting", async () => {
    await seed();
    let release!: (value: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { release = resolve; })); vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const stopped = getOAuthQuotaLimits("codex", controller.signal);
    const other = getOAuthQuotaLimits("codex");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    controller.abort();
    await expect(stopped).resolves.toEqual([]);
    release(usage());
    await expect(other).resolves.toMatchObject([{ remaining: 75 }]);
  });

  it("backs off after a 429, doubling and honoring Retry-After", async () => {
    await seed();
    vi.useFakeTimers();
    let headers: Record<string, string> = {};
    const fetchMock = vi.fn(async () => new Response("slow down", { status: 429, headers })); vi.stubGlobal("fetch", fetchMock);
    const callsAfter = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await getOAuthQuotaLimits("codex"); return fetchMock.mock.calls.length; };
    expect(await callsAfter(0)).toBe(1);
    expect(await callsAfter(59_000)).toBe(1);
    expect(await callsAfter(1_000)).toBe(2);
    headers = { "retry-after": "600" };
    expect(await callsAfter(119_000)).toBe(2);
    expect(await callsAfter(1_000)).toBe(3);
    expect(await callsAfter(599_000)).toBe(3);
    expect(await callsAfter(1_000)).toBe(4);
  });
});

describe("Codex reset credit is sent once", () => {
  it("keeps the existing endpoint, method, account header, and redemption body", async () => {
    const account = await seed();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume");
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("fixture-workspace");
      expect(Object.keys(JSON.parse(String(init?.body)))).toEqual(["redeem_request_id"]);
      expect(JSON.parse(String(init?.body)).redeem_request_id).toMatch(/^[a-f\d-]{36}$/);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json({ code: "reset", windows_reset: 1 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(consumeCodexResetCredit(account.id)).resolves.toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not replay or refresh after a rejected consume request", async () => {
    const account = await seed();
    const fetchMock = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(consumeCodexResetCredit(account.id)).resolves.toMatchObject({ ok: false, message: "Codex reset credit HTTP 401" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("bounds reset requests and reports that a timed-out dispatched request may have consumed a credit", async () => {
    const account = await seed();
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => { requestSignal = init?.signal as AbortSignal; return new Promise<Response>(() => {}); });
    vi.stubGlobal("fetch", fetchMock);
    const rejected = expect(consumeCodexResetCredit(account.id)).rejects.toMatchObject({ name: "TimeoutError", message: expect.stringContaining("may have consumed a credit") });
    await vi.advanceTimersByTimeAsync(20_000); await rejected;
    expect(requestSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports malformed success bodies as ambiguous and never retries", async () => {
    const account = await seed();
    const fetchMock = vi.fn(async () => new Response("malformed"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(consumeCodexResetCredit(account.id)).rejects.toThrow("invalid JSON response. The request may have consumed a credit");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("cancels before dispatch without sending a credit request", async () => {
    const account = await seed();
    const controller = new AbortController(); controller.abort();
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    await expect(consumeCodexResetCredit(account.id, controller.signal)).rejects.toMatchObject({ name: "AbortError", message: "Codex reset credit cancelled" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches Claude Code quota limits and clears account cooldowns on manual or timer resume", async () => {
    await seed("claude-code");
    const resetSec = Math.floor((Date.now() + 4_500_000) / 1000);
    let limited = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/api/oauth/usage")) {
        return Response.json({
          five_hour: { utilization: 100, resets_at: resetSec },
          seven_day: { utilization: 40, resets_at: resetSec + 86_400 },
        });
      }
      if (limited) {
        return new Response(JSON.stringify({ error: { message: "Rate limit reached" } }), {
          status: 429,
          headers: { "anthropic-ratelimit-unified-reset": String(resetSec) },
        });
      }
      return new Response(
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Resumed"}}\n\ndata: {"type":"message_stop"}\n\n',
        { status: 200 },
      );
    }));
    const signal = new AbortController().signal;
    const consume = async () => {
      const out = [];
      for await (const ev of streamOAuthChat("claude-code", { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }], signal })) {
        out.push(ev);
      }
      return out;
    };
    await expect(consume()).rejects.toMatchObject({ status: 429 });
    const limits = await getOAuthQuotaLimits("claude-code", signal);
    expect(limits).toContainEqual(expect.objectContaining({ label: "Session (5h)", remaining: 0, resetsAt: resetSec * 1000 }));
    limited = false;
    clearOAuthCooldowns("claude-code");
    await expect(consume()).resolves.toContainEqual({ type: "text-delta", text: "Resumed" });
  });

  it("shows Claude Code model-specific windows such as the Fable weekly cap", async () => {
    const account = await seed("claude-code");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      five_hour: { utilization: 10, resets_at: null },
      seven_day: { utilization: 30, resets_at: null },
      seven_day_fable: { utilization: 64, resets_at: null },
      extra_usage: { is_enabled: false },
    })));
    const usage = await getAccountLimits(account.id);
    expect(usage.limits.map((l) => [l.label, l.remaining])).toEqual([
      ["Session (5h)", 90],
      ["Weekly (7d)", 70],
      ["Weekly fable (7d)", 36],
    ]);
  });

  it("sorts Antigravity per-model quota limits best-to-worst regardless of upstream map order", async () => {
    const account = await seed("antigravity");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      models: {
        "gemini-3.8-flash-low": { displayName: "Gemini 3.8 Flash (Low)", quotaInfo: { remainingFraction: 0.9 } },
        "claude-sonnet-5-5-medium": { displayName: "Claude Sonnet 5.5 (Medium)", quotaInfo: { remainingFraction: 0.7 } },
        "gemini-4-argon-high": { displayName: "Gemini 4 Argon (High)", quotaInfo: { remainingFraction: 0.8 } },
        "claude-opus-5-5-high": { displayName: "Claude Opus 5.5 (High)", quotaInfo: { remainingFraction: 0.5 } },
        "claude-opus-5-5-low": { displayName: "Claude Opus 5.5 (Low)", quotaInfo: { remainingFraction: 0.6 } },
        "claude-sonnet-5-5-high": { displayName: "Claude Sonnet 5.5 (High)", quotaInfo: { remainingFraction: 0.75 } },
      },
    })));
    const usage = await getAccountLimits(account.id);
    expect(usage.limits.map((l) => l.label)).toEqual([
      "Claude Opus 5.5 (High)",
      "Claude Opus 5.5 (Low)",
      "Claude Sonnet 5.5 (High)",
      "Claude Sonnet 5.5 (Medium)",
      "Gemini 4 Argon (High)",
      "Gemini 3.8 Flash (Low)",
    ]);
  });
});
