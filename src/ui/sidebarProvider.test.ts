/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider } from "./sidebarProvider";
import { ConversationStore } from "../stores/conversationStore";
import { runAgent } from "../agent/loop";
import { generateTitle } from "../agent/provider";
import * as oauth from "../agent/oauth";
import { PROVIDER_PRESETS } from "../shared/providerCatalog";
import { recordUsage } from "../stores/usageStore";
import { DEFAULT_APPROVAL, type ApprovalPolicy } from "../agent/approvalPolicy";
import { MODEL_CATALOG, type ModelDef } from "../stores/featureStore";
import * as vscode from "vscode";
import { pendingChanges } from "../stores/pendingChanges";
import type { RunSession } from "./sidebar/session";
import * as fsp from "node:fs/promises";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

vi.mock("vscode", () => ({ window: { showWarningMessage: vi.fn(), showErrorMessage: vi.fn(), state: { focused: true } }, commands: { executeCommand: vi.fn() } }));
vi.mock("../agent/loop", () => ({ runAgent: vi.fn() }));
vi.mock("../agent/provider", () => ({ generateTitle: vi.fn(), listModels: vi.fn() }));
vi.mock("../stores/featureStore", () => ({ MODEL_CATALOG: [], optionsToParams: () => ({}), kindMatches: (a: string, b: string) => a === b, providerEnabled: (p: any) => p.enabled !== false }));
vi.mock("../agent/llamacpp", () => ({ ensureLoaded: vi.fn(), serverUrlFor: () => "http://local" }));
vi.mock("../agent/ollama", () => ({ ollamaOpenAIBase: () => "http://ollama" }));
vi.mock("../agent/oauth", () => ({ isConnected: vi.fn(() => true), previewAccount: vi.fn(), OAUTH_LABEL: { codex: "Codex" } }));
vi.mock("../stores/usageStore", () => ({ recordUsage: vi.fn() }));
vi.mock("../integrations/hooksRunner", () => ({ runHooks: vi.fn(), runBlockingHooks: vi.fn(async () => undefined) }));
vi.mock("../context/workspaceUtils", () => ({ getWorkspaceRoot: () => "/workspace", findWorkspaceRoot: () => "/workspace", safePath: (p: string) => p, withWorkspaceRoot: (_root: string | undefined, work: () => unknown) => work() }));
vi.mock("../agent/personas", () => ({ allPersonas: () => [] }));
vi.mock("../stores/pendingChanges", () => ({ pendingChanges: { rejectAll: vi.fn(), list: vi.fn(() => []), snapshots: vi.fn(() => []), get: vi.fn(), has: vi.fn(() => false) }, computeHunks: vi.fn(() => []) }));
vi.mock("./fileIcons", () => ({}));
vi.mock("../context/mentions", () => ({ resolveMentions: vi.fn() }));
vi.mock("../logging", () => ({ getLog: () => ({ appendLine: vi.fn() }), logError: vi.fn() }));

function memento() {
  const values = new Map<string, any>();
  return {
    get: (key: string, fallback?: any) => values.has(key) ? structuredClone(values.get(key)) : fallback,
    update: async (key: string, value: any) => {
      if (value === undefined) values.delete(key);
      else values.set(key, structuredClone(value));
    },
  };
}
async function fixture(approvalPolicy: ApprovalPolicy = structuredClone(DEFAULT_APPROVAL)) {
  const context = { globalState: memento(), workspaceState: memento() };
  const store = new ConversationStore(context as any);
  const a = await store.create(), b = await store.create();
  const features = { providers: [{ id: "api", kind: "anthropic", enabled: true, baseUrl: "https://api.example.test" }], llamacppModels: [], autoGenerateTitles: false, hooks: [], subagents: [], approvalPolicy, maxAgentSteps: 10 };
  const host = new SidebarProvider(context as any, { getSettings: () => ({ model: "api::model", maxResponseLength: 0 }), getProviderKey: async () => "test-key" } as any, { get: () => features, allModels: () => [], optionsFor: () => [] } as any) as any;
  host._activeId = b.id;
  host._view = { webview: { postMessage: vi.fn() } };
  host._sendConversations = vi.fn();
  host._personaPromptFor = () => "test prompt";
  host._contextTokensFor = () => 8000;
  host._modelsForProvider = () => [];
  host.featureStore.optionsFor = () => [];
  return { host, store, a, b, features };
}
function session() {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  return { abort: new AbortController(), pendingApprovals: new Map(), pendingQuestions: new Map(), subagentAborts: new Map(), turns: [], history: [], contextState: {}, stopSignal: {} as import("../agent/loopTypes").StopSignal, done, resolveDone };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(oauth.isConnected).mockReturnValue(true);
  MODEL_CATALOG.length = 0;
});

describe("composer approval presets", () => {
  it("updates only known modes, preserves pattern rules and ignores malformed presets", async () => {
    const saved = structuredClone(DEFAULT_APPROVAL);
    saved.shell.denylist = ["git push"];
    saved.outside.allowlist = ["/approved/**"];
    const { host } = await fixture(saved);
    host.featureStore.set = vi.fn();
    for (const invalid of ["deny", "custom", "constructor", undefined, {}, ["allow"]]) await host._setApprovalPreset(invalid);
    expect(host.featureStore.set).not.toHaveBeenCalled();
    for (const preset of ["allow", "review", "ask"]) {
      await host._setApprovalPreset(preset);
      const next = host.featureStore.set.mock.calls.at(-1)[0].approvalPolicy as ApprovalPolicy;
      expect(Object.values(next).every((rule) => rule.mode === preset)).toBe(true);
      expect(next.shell.denylist).toEqual(["git push"]);
      expect(next.outside.allowlist).toEqual(["/approved/**"]);
    }
    expect(saved.shell.mode).toBe("ask");
  });

  it("uses the normal feature-change path to resolve outstanding approvals", async () => {
    const { host, a, features } = await fixture();
    const s = session(); host._sessions.set(a.id, s);
    host.featureStore.set = vi.fn(async (update) => {
      Object.assign(features, update);
      host._reevaluatePendingApprovals();
    });
    const pending = host._approveTool(a.id, s, "Shell", { command: "npm test" }, "composer-preset");
    expect(s.pendingApprovals.size).toBe(1);
    await host._setApprovalPreset("allow");
    expect(await pending).toBe(true);
    expect(s.pendingApprovals.size).toBe(0);
  });
});

describe("production sidebar saved Allow policy", () => {
  const variableCommand = [
    "cd /project &&",
    'FILE="src/example.ts"; sed -n 1,10p "$FILE"; echo ---; sed -n 20,30p "$FILE"',
  ].join("\n");

  function savedAllowPolicy(): ApprovalPolicy {
    const policy = structuredClone(DEFAULT_APPROVAL);
    for (const rule of Object.values(policy)) rule.mode = "allow";
    policy.shell.denylist = ["git push", "git reset --hard", "npm publish", "rm -rf"];
    return policy;
  }

  it("runs variable-based shell commands without a card when Allow and unrelated deny rules were saved before the run", async () => {
    const { host, a } = await fixture(savedAllowPolicy());
    const s = session();
    host._sessions.set(a.id, s);
    const approval = host._approveTool(a.id, s, "Shell", { command: variableCommand }, "shell-allow");
    try {
      expect(s.pendingApprovals.size).toBe(0);
      expect(host._view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "approvalRequest" }));
      expect(await approval).toBe(true);
    } finally {
      s.abort.abort();
    }
  });

  it("still blocks an explicitly denied chained command under the saved Allow policy", async () => {
    const { host, a } = await fixture(savedAllowPolicy());
    const s = session();
    host._sessions.set(a.id, s);
    expect(await host._approveTool(a.id, s, "Shell", { command: `${variableCommand}; git push origin main` }, "shell-deny")).toEqual({
      approved: false,
      blockedSubject: "git push origin main",
    });
    expect(s.pendingApprovals.size).toBe(0);
    expect(host._view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "approvalRequest" }));
  });
});

describe("production sidebar session lifecycle", () => {
  it("saves live tool history and waits for Stop cleanup before sending a follow-up", async () => {
    const { host, a, store } = await fixture();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(runAgent).mockImplementationOnce(async (opts) => {
      opts.history.push(
        { kind: "user", text: opts.prompt },
        { kind: "assistant", text: "Found the failing branch", calls: [{ id: "read", name: "Read", arguments: '{"path":"src/issue.ts"}' }] },
        { kind: "tool-result", callId: "read", name: "Read", status: "completed", output: "The exact source already inspected" },
      );
      opts.contextState!.todos = [{ id: "fix", content: "Fix the failing branch", status: "in_progress" }];
      opts.emit({ type: "tool-call-completed", callId: "read", name: "Read", status: "completed", result: "The exact source already inspected" });
      host._persistTurnsNow(a.id, host._sessions.get(a.id));
      entered();
      await new Promise<void>((resolve) => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
      await cleanup;
      opts.history.push({ kind: "assistant", text: "Interrupted while preparing the fix", calls: [] });
    });
    const running = host._handleMessage("Fix this issue", undefined, { convId: a.id });
    await started;
    // A persisted snapshot must contain model history before runAgent returns.
    expect(store.get(a.id)?.steps.at(-1)).toMatchObject({ kind: "tool-result", output: "The exact source already inspected" });
    expect(store.get(a.id)?.contextState?.todos?.[0].id).toBe("fix");
    host._cancelSession(a.id);
    const followup = host._handleMessage("Continue", undefined, { convId: a.id });
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([running, followup]);
    const resumed = vi.mocked(runAgent).mock.calls[1][0];
    expect(resumed.history).toEqual(store.get(a.id)?.steps);
    expect(resumed.history).toContainEqual(expect.objectContaining({ kind: "tool-result", output: "The exact source already inspected" }));
    expect(resumed.history.at(-1)).toMatchObject({ text: "Interrupted while preparing the fix" });
    expect(resumed.contextState?.todos?.[0].id).toBe("fix");
  });

  it("Stop resolves pending approval and remains idempotent", async () => {
    const { host, a } = await fixture();
    const s = session();
    host._sessions.set(a.id, s);
    const pending = host._approveTool(a.id, s, "Shell", { command: "npm test" }, "shell-1");
    expect(s.pendingApprovals.size).toBe(1);
    host._cancelSession(a.id);
    host._cancelSession(a.id);
    expect(await pending).toBe(false);
    expect(s.pendingApprovals.size).toBe(0);
    expect(s.abort.signal.aborted).toBe(true);
  });

  it("settles an approval requested after the signal was already aborted", async () => {
    const { host, a } = await fixture();
    const s = session();
    s.abort.abort();
    expect(await host._approveTool(a.id, s, "Shell", { command: "npm test" }, "shell-1")).toBe(false);
  });

  it("routes explicit background sends with their original mode/model", async () => {
    const { host, a, b, store } = await fixture();
    host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "https://api.example.test", apiKey: "test", model: id, anthropic: false }));
    await host._handleMessage("queued for A", undefined, { convId: a.id, model: "queued-model", mode: "ask" });
    const opts = vi.mocked(runAgent).mock.calls[0][0];
    expect(opts).toMatchObject({ prompt: "queued for A", model: "queued-model", mode: "ask", promptCacheKey: a.id });
    expect(store.get(a.id)?.turns[0]).toMatchObject({ text: "queued for A", model: "queued-model", mode: "ask" });
    expect(store.get(b.id)?.turns).toEqual([]);
    expect(host._activeId).toBe(b.id);
  });

  it("deleting a live conversation waits for cancellation and final cleanup", async () => {
    const { host, a, store } = await fixture();
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    vi.mocked(runAgent).mockImplementationOnce(async (opts) => {
      entered();
      await new Promise<void>((resolve) => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
      await cleanup;
    });
    const running = host._handleMessage("work", undefined, { convId: a.id });
    await started;
    const deleting = host._deleteConversation(a.id);
    expect(host._sessions.get(a.id).abort.signal.aborted).toBe(true);
    expect(store.get(a.id)).toBeDefined();
    release();
    await Promise.all([running, deleting]);
    expect(store.get(a.id)).toBeUndefined();
    expect(host._sessions.has(a.id)).toBe(false);
  });

  it("records title usage and cancels a pending title when its completed chat is deleted", async () => {
    const { host, a, features } = await fixture();
    features.autoGenerateTitles = true;
    let titleSignal!: AbortSignal;
    vi.mocked(generateTitle).mockImplementationOnce(async (...args: any[]) => {
      const options = args[6];
      titleSignal = options.signal;
      options.onUsage({ type: "usage", promptTokens: 11, completionTokens: 3, requestId: "title-request", model: "title-model" });
      await new Promise<void>((resolve) => titleSignal.addEventListener("abort", () => resolve(), { once: true }));
      return "Fixture title";
    });
    await host._handleMessage("work", undefined, { convId: a.id });
    expect(vi.mocked(recordUsage)).toHaveBeenCalledWith("title-model", 11, 3, expect.objectContaining({ requestId: "title-request" }));
    expect(host._sessions.has(a.id)).toBe(false);
    expect(titleSignal.aborted).toBe(false);
    await host._deleteConversation(a.id);
    expect(titleSignal.aborted).toBe(true);
  });

  it("stores nested question answers in the authoritative snapshot", async () => {
    const { host, a, store } = await fixture();
    const s = session() as any;
    s.turns = [{ role: "assistant", blocks: [{ kind: "tool", callId: "task", name: "Task", status: "running", input: {}, subBlocks: [{ kind: "tool", callId: "q", name: "AskQuestion", status: "running", input: {} }] }] }];
    const answer = host._askUser(s, "q", s.abort.signal);
    host._sessions.set(a.id, s);
    host._answerQuestion("q", { "0": ["Keep main"] });
    expect(await answer).toEqual({ "0": ["Keep main"] });
    expect((store.get(a.id)!.turns[0] as any).blocks[0].subBlocks[0].answers).toEqual({ "0": ["Keep main"] });
  });
});

describe("production scoped provider routing", () => {
  it("explicit API scope wins over OAuth and local model collisions", async () => {
    const { host, features } = await fixture();
    host._oauthModelKind.set("claude", "claude-code");
    host._ollamaModelIds.add("claude");
    features.llamacppModels.push({ id: "claude" } as never);
    expect(await host._resolveProviderForModel("api::claude")).toMatchObject({ providerId: "api", apiKey: "test-key", baseUrl: "https://api.example.test", model: "claude" });
    expect((await host._resolveProviderForModel("claude")).oauthKind).toBe("claude-code");
  });
  it("keeps the explicit API endpoint through run startup despite a local model collision", async () => {
    const { host, features, a } = await fixture();
    features.llamacppModels.push({ id: "model" } as never);
    await host._handleMessage("use API", undefined, { convId: a.id, model: "api::model" });
    expect(vi.mocked(runAgent).mock.calls[0][0]).toMatchObject({ apiBaseUrl: "https://api.example.test", apiKey: "test-key", model: "model" });
  });
  it("does not silently substitute another provider when the chosen one is disabled", async () => {
    const { host, features } = await fixture();
    features.providers[0].enabled = false;
    await expect(host._resolveProviderForModel("api::claude")).rejects.toThrow("unavailable or disabled");
  });

  it("keeps synthetic Ollama options local in the picker, parent run and child model resolution", async () => {
    const { host, features, a } = await fixture();
    Object.assign(features, { enabledModels: [], disabledModels: [], disabledLocalModels: [] });
    const model = "gpt-6-sol";
    host._ollamaModelIds.add(model);
    const localOptions = [{ key: "max_context", label: "Context budget", type: "select", values: ["32k"], value: "32k" }];
    host.featureStore.optionsFor = vi.fn((_id: string, kind?: string) => kind === "ollama" ? localOptions : [
      ...localOptions, { key: "speed", label: "Speed", type: "select", values: ["standard", "fast"], value: "fast" },
    ]);
    const models = host._buildModelList([{ providerId: "__ollama__", ids: [model] }]);
    expect(models[0]).toMatchObject({ id: `ollama::${model}`, options: localOptions });
    expect(host.featureStore.optionsFor).toHaveBeenLastCalledWith(model, "ollama");
    host.featureStore.optionsFor.mockClear();
    await host._handleMessage("use local model", undefined, { convId: a.id, model: `ollama::${model}` });
    const run = vi.mocked(runAgent).mock.calls[0][0];
    expect(run).toMatchObject({ apiBaseUrl: "http://ollama", model });
    expect(host.featureStore.optionsFor).toHaveBeenLastCalledWith(model, "ollama");
    run.resolveModelOptions!("gpt-6-luna");
    expect(host.featureStore.optionsFor).toHaveBeenLastCalledWith("gpt-6-luna", "ollama");
  });
});

describe("production catalog update visibility", () => {
  async function modelsFixture(disabledModels: string[] = []) {
    const { host, features } = await fixture();
    const catalog: ModelDef[] = [
      { id: "old-model", name: "Old model", kind: "anthropic" },
      { id: "new-model", name: "New model", kind: "anthropic" },
      { id: "optional-model", name: "Optional model", kind: "anthropic", enabled: false },
    ];
    MODEL_CATALOG.push(...catalog);
    Object.assign(features, {
      providers: [{ id: "popular:anthropic", name: "Anthropic", kind: "anthropic", enabled: true, baseUrl: "https://api.example.test" }],
      enabledModels: ["old-model"], disabledModels, disabledLocalModels: [],
    });
    host.featureStore.allModels = () => catalog;
    host.featureStore.nameFor = (id: string) => id;
    return host;
  }

  it("shows newly shipped catalog defaults with an old saved allowlist before provider discovery", async () => {
    const host = await modelsFixture();
    expect(host._buildModelList([]).map((model: ModelDef) => model.id)).toEqual([
      "popular:anthropic::old-model", "popular:anthropic::new-model",
    ]);
  });

  it("preserves explicit user opt-outs even when the model is a new default or fetched", async () => {
    const host = await modelsFixture(["new-model"]);
    expect(host._buildModelList([{ providerId: "popular:anthropic", ids: ["old-model", "new-model", "uncurated-model"] }]).map((model: ModelDef) => model.id)).toEqual([
      "popular:anthropic::old-model",
    ]);
  });

  it.each(["openrouter", "ollama", "llamacpp"])("does not present cloud catalog IDs as installed or available through %s", async (kind) => {
    const host = await modelsFixture();
    host.featureStore.get().providers.splice(0, 1, { id: `popular:${kind}`, name: kind, kind, enabled: true, baseUrl: "http://fixture.local/v1" });
    expect(host._buildModelList([])).toEqual([]);
    await expect(host._resolveProviderForModel("new-model")).rejects.toThrow("No enabled provider serves");
  });

  it("routes a catalog ID to a custom endpoint only after it advertises that exact ID", async () => {
    const host = await modelsFixture();
    host.featureStore.get().providers.splice(0, 1, { id: "my-proxy", name: "Proxy", kind: "openai", enabled: true, baseUrl: "https://proxy.example/v1" });
    host._modelProvider.set("new-model", "my-proxy");
    expect(await host._resolveProviderForModel("new-model")).toMatchObject({ providerId: "my-proxy", model: "new-model", baseUrl: "https://proxy.example/v1" });
    expect(host._buildModelList([{ providerId: "my-proxy", ids: ["new-model"] }]).map((model: ModelDef) => model.id)).toEqual(["my-proxy::new-model"]);
  });
});

describe("live model availability in the sidebar", () => {
  async function availabilityFixture() {
    const { host, features } = await fixture();
    Object.assign(features, { enabledModels: [], disabledModels: [], disabledLocalModels: [] });
    const model: ModelDef = { id: "chat-model", name: "Chat model", kind: "openai" };
    MODEL_CATALOG.push(model);
    host.featureStore.allModels = () => [model];
    host.featureStore.nameFor = (id: string) => id;
    return { host, features };
  }

  it.each([
    { label: "empty", apiKeys: [] },
    { label: "disabled", apiKeys: [{ id: "popular:openai:key:one", enabled: false }] },
    { label: "missing", apiKeys: [{ id: "popular:openai:key:one", hasKey: false }] },
    { label: "foreign", apiKeys: [{ id: "another-provider:key:one", enabled: true }] },
  ])("hides a $label API key pool and rejects its saved selection", async ({ apiKeys }) => {
    const { host, features } = await availabilityFixture();
    features.providers = [{ id: "popular:openai", name: "OpenAI", kind: "openai", enabled: true,
      baseUrl: PROVIDER_PRESETS.openai.baseUrl, apiKeys }] as any;
    expect(host._buildModelList([{ providerId: "popular:openai", ids: ["chat-model"] }])).toEqual([]);
    await expect(host._resolveProviderForModel("popular:openai::chat-model")).rejects.toThrow("unavailable or disabled");
  });

  it("preserves legacy secrets, custom anonymous endpoints, local providers and connected no-auth presets", async () => {
    const { host, features } = await availabilityFixture();
    features.providers = [
      { id: "popular:openai", kind: "openai", baseUrl: PROVIDER_PRESETS.openai.baseUrl },
      { id: "custom", kind: "openai", baseUrl: "http://localhost:9000/v1", hasKey: false },
      { id: "local", kind: "ollama", baseUrl: "http://localhost:11434/v1" },
      { id: "popular:opencode", kind: "opencode", baseUrl: PROVIDER_PRESETS.opencode.baseUrl, apiKeys: [] },
      { id: "popular:opencode-fake", kind: "opencode", baseUrl: "https://other.example", apiKeys: [] },
      { id: "popular:anthropic", kind: "anthropic", baseUrl: PROVIDER_PRESETS.anthropic.baseUrl, apiKeys: [{ id: "popular:anthropic:key:one", enabled: true }] },
    ] as any;
    expect(host._enabledProviders().map((provider: { id: string }) => provider.id)).toEqual([
      "popular:openai", "custom", "local", "popular:opencode", "popular:anthropic",
    ]);
  });

  it("drops cached OAuth models immediately after accounts are disabled or disconnected", async () => {
    const { host, features } = await availabilityFixture();
    features.providers = [];
    host.featureStore.allModels = () => [{ id: "chat-model", name: "Chat model", kind: "codex" }];
    const fetched = [{ providerId: "__oauth__:codex", ids: ["chat-model"] }];
    expect(host._buildModelList(fetched).map((model: ModelDef) => model.id)).toEqual(["__oauth__:codex::chat-model"]);
    vi.mocked(oauth.isConnected).mockReturnValue(false);
    expect(host._buildModelList(fetched)).toEqual([]);
    await expect(host._resolveProviderForModel("__oauth__:codex::chat-model")).rejects.toThrow("unavailable or disabled");
  });

  it("shows only advertised Antigravity variants even when unavailable variants were saved as enabled", async () => {
    const { host, features } = await availabilityFixture();
    features.providers = [];
    const models: ModelDef[] = ["high", "medium", "low"].map((variant) => ({
      id: `gemini-3.8-flash-${variant}`, name: `Flash ${variant}`, kind: "antigravity",
    }));
    MODEL_CATALOG.push(...models);
    Object.assign(features, { enabledModels: models.map((m) => m.id) });
    host.featureStore.allModels = () => models;
    const fetched = [{ providerId: "__oauth__:antigravity", ids: ["gemini-3.8-flash-high", "gemini-3.8-flash-medium"] }];
    expect(host._buildModelList(fetched).map((model: ModelDef) => model.id)).toEqual([
      "__oauth__:antigravity::gemini-3.8-flash-high", "__oauth__:antigravity::gemini-3.8-flash-medium",
    ]);
    expect(host._buildModelList([{ providerId: "__oauth__:antigravity", ids: [] }])).toEqual([]);
    expect(host._buildModelList([])).toEqual([]);
  });

  it("keeps Antigravity custom models within their advertised provider scope", async () => {
    const { host, features } = await availabilityFixture();
    features.providers = [];
    const models: ModelDef[] = [
      { id: "project-model", name: "Available custom", kind: "antigravity", providerId: "oauth:antigravity" },
      { id: "missing-model", name: "Unavailable custom", kind: "antigravity", providerId: "oauth:antigravity" },
      { id: "foreign-model", name: "API custom", kind: "antigravity", providerId: "custom-api" },
    ];
    host.featureStore.allModels = () => models;
    expect(host._buildModelList([{ providerId: "__oauth__:antigravity", ids: ["project-model"] }]).map((model: ModelDef) => ({ id: model.id, name: model.name }))).toEqual([
      { id: "__oauth__:antigravity::project-model", name: "Available custom" },
    ]);
  });

  it("continues supplementing other OAuth providers with their enabled catalogs", async () => {
    const { host, features } = await availabilityFixture();
    features.providers = [];
    host.featureStore.allModels = () => [{ id: "chat-model", name: "Chat model", kind: "codex" }];
    expect(host._buildModelList([{ providerId: "__oauth__:codex", ids: [] }]).map((model: ModelDef) => model.id)).toEqual([
      "__oauth__:codex::chat-model",
    ]);
  });

  it("keeps OAuth-only connections in automatic model selection", async () => {
    const { host, features } = await availabilityFixture();
    features.providers = [];
    host.featureStore.allModels = () => [{ id: "chat-model", name: "Chat model", kind: "codex" }];
    host._fetchedCache = [{ providerId: "__oauth__:codex", ids: ["chat-model"] }];
    expect(await host._resolveAutoModel("Write tests")).toBe("__oauth__:codex::chat-model");
  });

  it("does not move a disabled custom provider's model onto another endpoint of the same kind", async () => {
    const { host, features } = await availabilityFixture();
    features.providers = [
      { id: "custom", kind: "openai", baseUrl: "https://custom.example/v1", enabled: false },
      { id: "popular:openai", kind: "openai", baseUrl: PROVIDER_PRESETS.openai.baseUrl },
    ] as any;
    host.featureStore.allModels = () => [{ id: "chat-model", name: "Custom model", kind: "openai", providerId: "custom" }];
    expect(host._buildModelList([])).toEqual([]);
    await expect(host._resolveProviderForModel("chat-model")).rejects.toThrow("unavailable or disabled");
  });

  it("does not expose API-tagged custom models under an OAuth account of the same kind", async () => {
    const { host, features } = await availabilityFixture();
    features.providers = [];
    host.featureStore.allModels = () => [{ id: "chat-model", name: "Custom model", kind: "xai", providerId: "custom-xai" }];
    expect(host._buildModelList([{ providerId: "__oauth__:xai", ids: [] }])).toEqual([]);
  });

  it("refreshes again when a connection changes while model discovery is in flight", async () => {
    const { host } = await availabilityFixture();
    let finish!: () => void;
    host._publishFetched = vi.fn();
    host._networkFetchModels = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; })).mockResolvedValue(undefined);
    const first = host._handleFetchModels();
    const changed = host._handleFetchModels();
    expect(host._networkFetchModels).toHaveBeenCalledOnce();
    finish();
    await Promise.all([first, changed]);
    expect(host._networkFetchModels).toHaveBeenCalledTimes(2);
  });
});

describe("forking from a response", () => {
  const conversation = {
    turns: [
      { role: "user", text: "First" }, { role: "assistant", blocks: [] }, { role: "assistant", blocks: [] },
      { role: "user", text: "Second" }, { role: "assistant", blocks: [] },
    ],
    steps: [
      { kind: "user", text: "First" }, { kind: "assistant", text: "a", calls: [] }, { kind: "assistant", text: "b", calls: [] },
      { kind: "user", text: "Second" }, { kind: "assistant", text: "c", calls: [] },
    ],
  } as any;

  it("keeps the whole response the button sits under and nothing after it", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { ...conversation, usedTokens: 500, contextState: { lastPromptTokens: 500, savedCheckpoint: { path: "/cp.md", at: 1, reason: "manual" } } as any });
    const fork = await store.fork(a.id, host._forkSnapshot(a.id, 2));
    expect(fork.turns).toEqual(conversation.turns.slice(0, 3));
    expect(fork.steps).toEqual(conversation.steps.slice(0, 3));
    expect(fork.contextState).toBeUndefined();
    expect(fork.usedTokens).toBeUndefined();
    expect(store.get(a.id)?.turns).toHaveLength(5);
  });

  it("copies everything when forking from the last response or an invalid index", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, conversation);
    expect(host._forkSnapshot(a.id, 4)).toBeUndefined();
    expect(host._forkSnapshot(a.id, 99)).toBeUndefined();
    expect(host._forkSnapshot(a.id, "1")).toBeUndefined();
    expect(host._forkSnapshot(a.id, 1)?.turns).toHaveLength(3);
  });
});

describe("durable host-owned follow-up queue", () => {
  it("opens the real file for in-place review instead of a diff picker", async () => {
    const { host } = await fixture();
    vi.mocked(pendingChanges.get).mockReturnValueOnce({ path: "file.ts", before: "before", after: "after", existedBefore: true });
    await host._showDiff("file.ts");
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("ocursor.openChangedFile", "file.ts");
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("ocursor.viewDiff", expect.anything(), expect.anything());
  });

  it("reports the latest editing turn per file so the webview can scope message reverts", async () => {
    const { host, b } = await fixture();
    vi.mocked(pendingChanges.list).mockReturnValueOnce([
      { path: "old.ts", before: "a", after: "b", existedBefore: true },
      { path: "new.ts", before: "a", after: "b", existedBefore: true },
    ]);
    vi.mocked(pendingChanges.snapshots).mockImplementation((file: string) => file === "old.ts"
      ? [{ path: "old.ts", before: "a", after: "b", existedBefore: true, owner: { conversationId: b.id, turnIndex: 0 } }]
      : [
        { path: "new.ts", before: "a", after: "x", existedBefore: true, owner: { conversationId: b.id, turnIndex: 0 } },
        { path: "new.ts", before: "x", after: "b", existedBefore: true, owner: { conversationId: b.id, turnIndex: 4 } },
      ]);
    host._sendPendingChanges();
    expect(host._view.webview.postMessage).toHaveBeenCalledWith({ type: "pendingChanges", changes: [
      expect.objectContaining({ path: "old.ts", lastTurn: 0 }),
      expect.objectContaining({ path: "new.ts", lastTurn: 4 }),
    ] });
    vi.mocked(pendingChanges.snapshots).mockReset().mockReturnValue([]);
  });

  it("persists interrupted request edits as drafts before removing them from the queue", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { queue: [{ id: "edit-me", text: "Apply migration", status: "interrupted", createdAt: 1 }] });
    await host._queueAction(a.id, "edit-me", "edit");
    await store.flush();
    expect(store.get(a.id)?.queue).toEqual([]);
    const drafts = Object.values(store.getWorkspaceState().drafts) as Array<{ text: string }>;
    expect(drafts).toHaveLength(1);
    expect(drafts[0].text).toContain("Apply migration");
    expect(drafts[0].text).toContain("Reconcile any already completed work");
  });

  it("keeps an edited queued request until its replacement draft is durably saved", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { queue: [{ id: "edit-me", text: "Preserve the request", status: "queued", createdAt: 1 }] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const saveDraft = store.setWorkspaceState.bind(store);
    const save = vi.spyOn(store, "setWorkspaceState").mockImplementation(async patch => { await gate; await saveDraft(patch); });
    // The host uses another store instance sharing the same workspace state.
    host._store = store;
    const editing = host._queueAction(a.id, "edit-me", "edit");
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(store.getMetadata(a.id)?.queue?.[0].id).toBe("edit-me");
    release(); await editing;
    expect(store.getMetadata(a.id)?.queue).toEqual([]);
    expect(Object.values(store.getWorkspaceState().drafts)[0].text).toBe("Preserve the request");
  });

  it("executes FIFO with the original model and mode after the webview disappears", async () => {
    const { host, store, a } = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    host._handleMessage = vi.fn().mockImplementationOnce(async () => { await gate; return "finished"; }).mockResolvedValue("finished");
    await host._submitMessage({ convId: a.id, text: "First", requestId: "first", model: "model-a", mode: "ask" });
    await host._submitMessage({ convId: a.id, text: "Second", requestId: "second", model: "model-b", mode: "agent" });
    expect(store.get(a.id)?.queue?.map((item) => item.status)).toEqual(["running", "queued"]);
    expect(host._handleMessage).toHaveBeenCalledTimes(1);
    host._view = undefined;
    const worker = host._queueWorkers.get(a.id);
    release();
    await worker;
    expect(host._handleMessage.mock.calls.map((args: any[]) => [args[0], args[2].model, args[2].mode])).toEqual([["First", "model-a", "ask"], ["Second", "model-b", "agent"]]);
    expect(store.get(a.id)?.queue).toEqual([]);
    await host._submitMessage({ convId: a.id, text: "Second", requestId: "second" });
    await host._queueWorkers.get(a.id);
    expect(host._handleMessage).toHaveBeenCalledTimes(2);
  });

  it("publishes an idle submission as sending immediately without a transient queued row", async () => {
    const { host, a } = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    host._handleMessage = vi.fn(async () => { await gate; return "finished"; });
    await host._submitMessage({ convId: a.id, text: "First", requestId: "direct" });
    await host._submitMessage({ convId: a.id, text: "Second", requestId: "waiting" });
    const states = host._view.webview.postMessage.mock.calls.map(([message]: any[]) => message).filter((message: any) => message.type === "workflowState");
    expect(states.every((message: any) => !(message.queues[a.id] ?? []).some((item: any) => item.id === "direct" && item.status === "queued"))).toBe(true);
    expect(states.some((message: any) => message.queues[a.id]?.some((item: any) => item.id === "waiting" && item.status === "queued"))).toBe(true);
    release();
    await host._queueWorkers.get(a.id);
  });

  it("does not flash the next request while a finished run is still cleaning up", async () => {
    const { host, a } = await fixture();
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(runAgent).mockImplementationOnce(async opts => {
      opts.emit({ type: "run-status", status: "finished" });
      await cleanup;
    });
    await host._submitMessage({ convId: a.id, text: "First", requestId: "finished" });
    await vi.waitFor(() => expect(host._sessions.get(a.id)?.settled).toBe(true));
    await host._submitMessage({ convId: a.id, text: "Next", requestId: "direct-next" });
    const states = host._view.webview.postMessage.mock.calls.map(([message]: any[]) => message).filter((message: any) => message.type === "workflowState");
    expect(states.every((message: any) => !message.queues[a.id]?.some((item: any) => item.id === "direct-next" && item.status === "queued"))).toBe(true);
    release();
    await host._queueWorkers.get(a.id);
  });

  it("publishes the working start immediately and persists the final reply after the finished status", async () => {
    const { host, store, a } = await fixture();
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      vi.mocked(runAgent).mockImplementationOnce(async opts => {
        const started = host._view.webview.postMessage.mock.calls.map(([message]: any[]) => message).find((message: any) => message.type === "runStarted");
        expect(started.turns.at(-1)).toEqual({ role: "assistant", blocks: [], startedAt: 1000 });
        opts.emit({ type: "run-status", status: "running" });
        opts.emit({ type: "text-delta", text: "Checking. Complete." });
        now.mockReturnValue(5000);
        opts.emit({ type: "run-status", status: "finished" });
        opts.emit({ type: "run-result", text: "Complete.", durationMs: 4000 });
      });
      await host._submitMessage({ convId: a.id, text: "Inspect", requestId: "timing" });
      await host._queueWorkers.get(a.id);
      expect(store.get(a.id)?.turns.at(-1)).toMatchObject({
        role: "assistant", startedAt: 1000, endedAt: 5000, durationMs: 4000, finalText: "Complete.",
        blocks: [{ kind: "text", text: "Checking. Complete." }],
      });
    } finally {
      now.mockRestore();
    }
  });

  it("does not execute a request whose running claim cannot be persisted", async () => {
    const { host, a } = await fixture();
    host._handleMessage = vi.fn().mockResolvedValue("finished");
    vi.spyOn(host._store, "updateQueue").mockRejectedValueOnce(new Error("disk unavailable"));
    await host._submitMessage({ convId: a.id, text: "Change a file", requestId: "persist-failure" });
    await host._queueWorkers.get(a.id);
    expect(host._handleMessage).not.toHaveBeenCalled();
    expect(host._queuePaused.has(a.id)).toBe(true);
  });

  it("requires explicit reconciliation of interrupted work and preserves queued follow-ups", async () => {
    const { host, store, a } = await fixture();
    host._handleMessage = vi.fn().mockResolvedValue("finished");
    await store.update(a.id, { queue: [
      { id: "interrupted", text: "Apply migration", status: "interrupted", createdAt: 1 },
      { id: "later", text: "Inspect result", status: "queued", createdAt: 2 },
    ] });
    await host._drainQueue(a.id);
    expect(host._handleMessage).not.toHaveBeenCalled();
    await host._queueAction(a.id, "interrupted", "run");
    await host._queueWorkers.get(a.id);
    expect(host._handleMessage.mock.calls[0][0]).toContain("Do not blindly repeat commands or external side effects");
    expect(host._handleMessage.mock.calls[1][0]).toBe("Inspect result");
    expect(store.get(a.id)?.queue).toEqual([]);
  });

  it("halts the queue after a cancelled request instead of starting later tasks", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { queue: [
      { id: "cancel", text: "Long task", status: "queued", createdAt: 1 },
      { id: "later", text: "Next task", status: "queued", createdAt: 2 },
    ] });
    host._handleMessage = vi.fn().mockResolvedValue("cancelled");
    await host._drainQueue(a.id);
    expect(host._handleMessage).toHaveBeenCalledTimes(1);
    expect(store.get(a.id)?.queue?.map((item) => item.status)).toEqual(["interrupted", "queued"]);
  });

  it("manual Stop retires the active request, preserves unsent messages and survives restart without recovery", async () => {
    const { host, store, a, b } = await fixture();
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    let activeSignal!: AbortSignal;
    vi.mocked(runAgent).mockImplementationOnce(async opts => {
      activeSignal = opts.signal;
      opts.emit({ type: "text-delta", text: "Completed part of the work." });
      await new Promise<void>(resolve => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
      await cleanup;
      opts.emit({ type: "run-status", status: "cancelled" });
    });
    await store.update(b.id, { queue: [{ id: "unexpected", text: "Other task", status: "interrupted", createdAt: 1 }] });
    await host._submitMessage({ convId: a.id, text: "Original request", requestId: "manual" });
    await vi.waitFor(() => expect(activeSignal).toBeDefined());
    await host._submitMessage({ convId: a.id, text: "Next task", requestId: "next" });
    const stopping = host._stopRun(a.id);
    await vi.waitFor(() => expect(activeSignal.aborted).toBe(true));
    await host._submitMessage({ convId: a.id, text: "Later task", requestId: "later" });
    expect(store.get(a.id)?.queue?.map(item => [item.id, item.status])).toEqual([["next", "queued"], ["later", "queued"]]);
    release();
    await stopping;
    await host._stopRun(a.id);
    await host._submitMessage({ convId: a.id, text: "Original request", requestId: "manual" });
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(host._queuePaused.has(a.id)).toBe(true);
    expect(store.get(a.id)?.turns).toContainEqual(expect.objectContaining({ role: "assistant" }));
    expect(store.get(a.id)?.runEvents).toContainEqual(expect.objectContaining({ runId: "manual", type: "queue.cancelled" }));
    await store.flush();
    const saved = host.context.workspaceState;
    const reopened = new ConversationStore({ ...host.context, workspaceState: { get: saved.get.bind(saved), update: saved.update.bind(saved) } } as any);
    await reopened.recoverInterruptedRuns();
    expect(reopened.get(a.id)?.queue?.map(item => [item.id, item.status])).toEqual([["next", "queued"], ["later", "queued"]]);
    expect(reopened.get(b.id)?.queue?.[0].status).toBe("interrupted");
    expect(await reopened.enqueue(a.id, { id: "manual", text: "Original request", status: "queued", createdAt: 1 })).toBe(false);
  });

  it("manual Stop during a running claim prevents execution without manufacturing recovery", async () => {
    const { host, store, a } = await fixture();
    let release!: () => void;
    const claim = new Promise<void>(resolve => { release = resolve; });
    const update = host._store.updateQueue.bind(host._store);
    vi.spyOn(host._store, "updateQueue").mockImplementationOnce(async (id, transform) => {
      await update(id, transform);
      await claim;
    });
    host._handleMessage = vi.fn();
    await host._submitMessage({ convId: a.id, text: "Starting task", requestId: "claim" });
    await vi.waitFor(() => expect(store.get(a.id)?.queue?.[0].status).toBe("running"));
    const stopping = host._stopRun(a.id);
    await vi.waitFor(() => expect(store.get(a.id)?.queue).toEqual([]));
    release();
    await stopping;
    expect(host._handleMessage).not.toHaveBeenCalled();
    expect(store.get(a.id)?.queue).toEqual([]);
  });

  it("Send now retires the interrupted request and preserves follow-ups submitted during cleanup", async () => {
    const { host, store, a } = await fixture();
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    let activeSignal!: AbortSignal;
    vi.mocked(runAgent).mockImplementationOnce(async opts => {
      activeSignal = opts.signal;
      opts.emit({ type: "text-delta", text: "Completed part of the original work." });
      await new Promise<void>(resolve => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
      await cleanup;
      opts.emit({ type: "run-status", status: "cancelled" });
    });
    await host._submitMessage({ convId: a.id, text: "Original request", requestId: "original" });
    await vi.waitFor(() => expect(activeSignal).toBeDefined());
    await host._submitMessage({ convId: a.id, text: "Earlier follow-up", requestId: "earlier" });
    await host._submitMessage({ convId: a.id, text: "Replacement request", requestId: "replacement" });
    const handoff = host._queueAction(a.id, "replacement", "run");
    await vi.waitFor(() => expect(activeSignal.aborted).toBe(true));
    await host._submitMessage({ convId: a.id, text: "Later follow-up", requestId: "later" });
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(store.get(a.id)?.queue?.some(item => item.id === "original")).toBe(false);
    expect(store.get(a.id)?.queue?.map(item => item.id)).toEqual(["replacement", "earlier", "later"]);
    release();
    await handoff;
    await host._queueWorkers.get(a.id);
    expect(vi.mocked(runAgent).mock.calls.map(([opts]) => opts.prompt)).toEqual(["Original request", "Replacement request", "Earlier follow-up", "Later follow-up"]);
    expect(store.get(a.id)?.queue).toEqual([]);
    expect(store.get(a.id)?.turns).toContainEqual(expect.objectContaining({ role: "assistant", blocks: expect.arrayContaining([expect.objectContaining({ text: "Completed part of the original work." })]) }));
    expect(store.get(a.id)?.runEvents).toContainEqual(expect.objectContaining({ runId: "original", type: "queue.superseded" }));
    await host._submitMessage({ convId: a.id, text: "Original request", requestId: "original" });
    await host._queueWorkers.get(a.id);
    expect(runAgent).toHaveBeenCalledTimes(4);
  });

  it("Send now during provider startup prevents the old request from starting and ignores duplicate clicks", async () => {
    const { host, store, a } = await fixture();
    let release!: () => void;
    const startup = new Promise<void>(resolve => { release = resolve; });
    const resolveProvider = host._resolveProviderForModel.bind(host);
    host._resolveProviderForModel = vi.fn().mockImplementationOnce(async (...args) => { await startup; return resolveProvider(...args); }).mockImplementation(resolveProvider);
    await host._submitMessage({ convId: a.id, text: "Still starting", requestId: "starting" });
    await vi.waitFor(() => expect(host._resolveProviderForModel).toHaveBeenCalledOnce());
    expect(host._sessions.has(a.id)).toBe(false);
    await host._submitMessage({ convId: a.id, text: "Do this instead", requestId: "instead" });
    const first = host._queueAction(a.id, "instead", "run");
    const duplicate = host._queueAction(a.id, "instead", "run");
    await vi.waitFor(() => expect(store.get(a.id)?.queue?.some(item => item.id === "starting")).toBe(false));
    release();
    await Promise.all([first, duplicate]);
    await host._queueWorkers.get(a.id);
    expect(vi.mocked(runAgent).mock.calls.map(([opts]) => opts.prompt)).toEqual(["Do this instead"]);
    expect(store.get(a.id)?.queue).toEqual([]);
  });

  it("steers the exact queued text without cancelling and atomically persists its history on consumption", async () => {
    const { host, store, a } = await fixture();
    let running!: Parameters<typeof runAgent>[0];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(runAgent).mockImplementationOnce(async opts => { running = opts; await gate; });
    await host._submitMessage({ convId: a.id, text: "Build it", requestId: "main" });
    await vi.waitFor(() => expect(running).toBeDefined());
    await host._submitMessage({ convId: a.id, text: "Keep the API unchanged", requestId: "guidance", model: "api::saved-model", mode: "ask" });
    await host._queueAction(a.id, "guidance", "steer");
    await host._queueAction(a.id, "guidance", "steer");
    expect(running.signal.aborted).toBe(false);
    expect(store.get(a.id)?.queue?.map(item => item.id)).toEqual(["main"]);
    expect(store.get(a.id)?.steeringQueue).toEqual([expect.objectContaining({ id: "guidance", text: "Keep the API unchanged", model: "api::saved-model", mode: "ask" })]);
    const visible = host._view.webview.postMessage.mock.calls.map(([message]: any[]) => message).filter((message: any) => message.type === "workflowState").at(-1);
    expect(visible.steeringQueues[a.id]).toContainEqual(expect.objectContaining({ id: "guidance" }));
    expect(await running.drainSteering?.()).toEqual(["Keep the API unchanged"]);
    expect(store.get(a.id)?.steeringQueue).toHaveLength(1);
    await running.onRunEvent?.({ type: "steering", at: 1, data: { runId: "child-run", text: "Child guidance" } });
    expect(store.get(a.id)?.steeringQueue).toHaveLength(1);
    running.history.push({ kind: "user", text: "Keep the API unchanged" });
    await running.onRunEvent?.({ type: "steering", at: 2, data: { runId: running.runId, text: "Keep the API unchanged" } });
    expect(store.get(a.id)?.steeringQueue).toEqual([]);
    const delivered = host._view.webview.postMessage.mock.calls.map(([message]: any[]) => message).filter((message: any) => message.type === "workflowState").at(-1);
    expect(delivered.steeringQueues[a.id]).toEqual([]);
    expect(store.get(a.id)?.steps).toContainEqual({ kind: "user", text: "Keep the API unchanged" });
    expect(store.get(a.id)?.turns.at(-1)).toMatchObject({ role: "assistant", blocks: expect.arrayContaining([expect.objectContaining({ kind: "steering", text: "Keep the API unchanged" })]) });
    expect(store.get(a.id)?.turns.filter(turn => turn.role === "user")).toHaveLength(1);
    expect(host._view.webview.postMessage).toHaveBeenCalledWith({ type: "agentEvent", convId: a.id, event: { type: "user-steering", text: "Keep the API unchanged", requestId: "guidance" } });
    expect(await running.drainSteering?.()).toEqual([]);
    release();
    await host._queueWorkers.get(a.id);
    expect(runAgent).toHaveBeenCalledOnce();
    await host._submitMessage({ convId: a.id, text: "Keep the API unchanged", requestId: "guidance" });
    await host._queueWorkers.get(a.id);
    expect(runAgent).toHaveBeenCalledOnce();
  });

  it("persists consumed steering with its history before awaiting journal I/O", async () => {
    const { host, store, a } = await fixture();
    let running!: Parameters<typeof runAgent>[0];
    let finishRun!: () => void;
    const runGate = new Promise<void>(resolve => { finishRun = resolve; });
    let finishJournal!: () => void;
    const journalGate = new Promise<void>(resolve => { finishJournal = resolve; });
    const append = vi.fn(async () => { await journalGate; });
    host.context.storageUri = { fsPath: "/mock-storage" };
    host._journals.set(a.id, { append });
    vi.mocked(runAgent).mockImplementationOnce(async opts => { running = opts; await runGate; });
    let consumed: Promise<void> | undefined;
    try {
      await host._submitMessage({ convId: a.id, text: "Build it", requestId: "main" });
      await vi.waitFor(() => expect(running).toBeDefined());
      await host._submitMessage({ convId: a.id, text: "Preserve the public API", requestId: "guidance" });
      await host._queueAction(a.id, "guidance", "steer");
      expect(await running.drainSteering?.()).toEqual(["Preserve the public API"]);
      running.history.push({ kind: "user", text: "Preserve the public API" });
      consumed = running.onRunEvent?.({ type: "steering", at: 1, data: { runId: running.runId, text: "Preserve the public API" } });
      await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());

      // Model history is already mutable here. A timer or Stop can persist it
      // while the journal is blocked, so consumption must be in that snapshot.
      host._persistTurnsNow(a.id, host._sessions.get(a.id));
      await store.flush();
      const persisted = host.context.workspaceState.get("ocursor.conversations").find((conversation: { id: string }) => conversation.id === a.id);
      expect(persisted.steeringQueue).toEqual([]);
      expect(persisted.steps).toContainEqual({ kind: "user", text: "Preserve the public API" });
      expect(persisted.turns.at(-1)).toMatchObject({ role: "assistant", blocks: expect.arrayContaining([expect.objectContaining({ kind: "steering", text: "Preserve the public API" })]) });
      expect(persisted.queue.map((item: { id: string }) => item.id)).toEqual(["main"]);
    } finally {
      finishJournal();
      await consumed;
      finishRun();
      await host._queueWorkers.get(a.id);
    }
    expect(runAgent).toHaveBeenCalledOnce();
    expect(store.get(a.id)?.queue).toEqual([]);
  });

  it("keeps undelivered steering queued when a run stops, and refuses to lose attachments", async () => {
    const { host, store, a } = await fixture();
    let running!: Parameters<typeof runAgent>[0];
    vi.mocked(runAgent).mockImplementationOnce(async opts => {
      running = opts;
      await new Promise<void>(resolve => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    await host._submitMessage({ convId: a.id, text: "Original", requestId: "main" });
    await vi.waitFor(() => expect(running).toBeDefined());
    const attachments = [{ id: "file", name: "notes.txt", mime: "text/plain", data: "Keep this", kind: "text" as const }];
    await host._submitMessage({ convId: a.id, text: "Attached", requestId: "attached", attachments });
    await expect(host._queueAction(a.id, "attached", "steer")).rejects.toThrow("attached files");
    expect(store.get(a.id)?.queue?.find(item => item.id === "attached")?.attachments).toEqual(attachments);
    await host._submitMessage({ convId: a.id, text: "Pending guidance", requestId: "pending" });
    await host._queueAction(a.id, "pending", "steer");
    host._queuePaused.add(a.id);
    host._cancelSession(a.id);
    await host._queueWorkers.get(a.id);
    expect(store.get(a.id)?.steeringQueue).toEqual([]);
    expect(store.get(a.id)?.queue?.map(item => [item.id, item.status])).toEqual([["main", "interrupted"], ["attached", "queued"], ["pending", "queued"]]);
    expect(runAgent).toHaveBeenCalledOnce();
  });
});

describe("checkpoint box outside a run", () => {
  const warm = () => ({ lastPromptAt: Date.now() - 3_300_000, lastPromptTokens: 150_000, cacheTtlMs: 3_600_000 });
  const record = { path: "/workspace/.opencursor/checkpoints/c/1.md", at: 5, reason: "idle" as const };

  it("appends the idle checkpoint box to the stored turns without overwriting newer state", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { steps: [{ kind: "user", text: "go" }], turns: [{ role: "user", text: "go" }, { role: "assistant", blocks: [{ kind: "text", text: "Done." }] }], contextState: warm() });
    vi.mocked(runAgent).mockImplementationOnce(async opts => {
      opts.emit({ type: "checkpoint", status: "running", reason: "idle" });
      await store.update(a.id, { title: "changed" });
      opts.contextState!.savedCheckpoint = record;
      opts.emit({ type: "checkpoint", status: "done", reason: "idle", path: record.path, at: record.at });
    });
    await host._writeIdleCheckpoint(a.id);
    const saved = store.get(a.id)!;
    expect(saved.title).toBe("changed");
    expect(saved.contextState?.savedCheckpoint).toEqual(record);
    expect((saved.turns.at(-1) as any).blocks).toEqual([{ kind: "text", text: "Done." }, { kind: "checkpoint", status: "done", reason: "idle", path: record.path, at: 5 }]);
    const events = host._view.webview.postMessage.mock.calls.map(([message]: any[]) => message).filter((message: any) => message.type === "agentEvent");
    expect(events.map((message: any) => [message.convId, message.event.status])).toEqual([[a.id, "running"], [a.id, "done"]]);
  });

  it("leaves the transcript alone once a run owns the conversation", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { steps: [{ kind: "user", text: "go" }], turns: [{ role: "user", text: "go" }], contextState: warm() });
    vi.mocked(runAgent).mockImplementationOnce(async opts => {
      host._sessions.set(a.id, session());
      opts.emit({ type: "checkpoint", status: "running", reason: "idle" });
    });
    await host._writeIdleCheckpoint(a.id);
    expect(store.get(a.id)!.turns).toEqual([{ role: "user", text: "go" }]);
    expect(host._view.webview.postMessage.mock.calls.some(([message]: any[]) => message.type === "agentEvent")).toBe(false);
    host._sessions.delete(a.id);
  });

  it("opens a checkpoint file from its box", async () => {
    const { host } = await fixture();
    let onMessage!: (data: any) => Promise<void>;
    const webview = { options: {}, html: "", postMessage: vi.fn(), onDidReceiveMessage: (fn: any) => { onMessage = fn; } };
    (vscode as any).workspace = { onDidChangeConfiguration: () => ({ dispose() {} }) };
    (vscode as any).Uri = { joinPath: () => ({}) };
    host.context.extensionUri = {};
    (pendingChanges as any).onChange = () => () => {};
    host.featureStore.onDidChange = () => ({ dispose() {} });
    (oauth as any).onOAuthStatus = () => ({ dispose() {} });
    host._getHtmlForWebview = () => "";
    host.resolveWebviewView({ webview, onDidDispose: () => {} }, {}, {});
    host._openFile = vi.fn();
    await onMessage({ type: "openCheckpoint", path: record.path });
    expect(host._openFile).toHaveBeenCalledWith(record.path);
    delete (vscode as any).workspace; delete (vscode as any).Uri; delete (pendingChanges as any).onChange; delete (oauth as any).onOAuthStatus;
  });
});

describe("manual checkpoints and continuations on another account", () => {
  const HOUR = 3_600_000;
  const checkpointFile = async () => {
    const file = nodePath.join(await fsp.mkdtemp(nodePath.join(nodeOs.tmpdir(), "oc-host-")), "1.md");
    await fsp.writeFile(file, "## Goal\nFinish the parser");
    return file;
  };
  const continued = (store: ConversationStore, from: string) => store.listMetadata().find(c => c.continuedFrom === from)!;

  const prompts = (host: any) => host._view.webview.postMessage.mock.calls.map(([message]: any[]) => message).filter((message: any) => message.type === "checkpointPrompt");

  it("asks before stopping a running conversation, then stops it for the host to write with the picked writer", async () => {
    const { host, a } = await fixture();
    const s = session(); s.history = [{ kind: "user", text: "go" }] as any; host._sessions.set(a.id, s);
    await host.createCheckpoint(a.id);
    await host.createCheckpoint(a.id);
    expect(prompts(host)).toHaveLength(1);
    expect(prompts(host)[0].prompt).toMatchObject({ kind: "manual", running: true, warm: true });
    expect(s.stopSignal).toEqual({});
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint", model: "api::other", account: "claude-code:b" });
    expect(s.stopSignal).toEqual({ requested: "manual", hostWrites: true });
    expect((s as any).manualCheckpoint).toEqual({ model: "api::other", account: "claude-code:b" });
    expect(prompts(host).at(-1).prompt).toBeNull();
    expect(runAgent).not.toHaveBeenCalled();
    host._sessions.delete(a.id);
  });

  it("cancelling the manual checkpoint card neither stops the run nor writes", async () => {
    const { host, a } = await fixture();
    const s = session(); s.history = [{ kind: "user", text: "go" }] as any; host._sessions.set(a.id, s);
    await host.createCheckpoint(a.id);
    await host._resolveCheckpointPrompt(a.id, { choice: "cancel" });
    expect(s.stopSignal).toEqual({});
    expect(prompts(host).at(-1).prompt).toBeNull();
    expect(runAgent).not.toHaveBeenCalled();
    host._sessions.delete(a.id);
  });

  it("leaves a stop that is already in progress alone", async () => {
    const { host, a } = await fixture();
    const s = session(); s.history = [{ kind: "user", text: "go" }] as any; s.stopSignal.requested = "account-switch"; host._sessions.set(a.id, s);
    await host.createCheckpoint(a.id);
    expect(prompts(host)).toEqual([]);
    expect(s.stopSignal.requested).toBe("account-switch");
    host._sessions.delete(a.id);
  });

  it("disables a checkpoint so the conversation no longer continues from it, and enables it again", async () => {
    const { host, store, a } = await fixture();
    const record = { path: "/workspace/.opencursor/checkpoints/c/1.md", at: Date.now(), reason: "manual" as const };
    await store.update(a.id, { turns: [{ role: "user", text: "go" }, { role: "assistant", blocks: [{ kind: "checkpoint", status: "done", reason: "manual", path: record.path, at: record.at }] }],
      contextState: { savedCheckpoint: record } });
    const box = () => (store.get(a.id)!.turns.at(-1) as any).blocks.at(-1);
    await host._setCheckpointDisabled(a.id, record.path, true);
    expect(store.get(a.id)!.contextState?.savedCheckpoint).toBeUndefined();
    expect(box()).toMatchObject({ kind: "checkpoint", disabled: true });
    await host._setCheckpointDisabled(a.id, record.path, false);
    expect(store.get(a.id)!.contextState?.savedCheckpoint).toEqual(record);
    expect(box().disabled).toBeUndefined();
  });

  it("gives each run its own stop signal and arms account-switch checkpoints", async () => {
    const { host, a } = await fixture();
    host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "https://api.example.test", apiKey: "test", model: id, anthropic: false }));
    let live: RunSession | undefined;
    vi.mocked(runAgent).mockImplementationOnce(async () => { live = host._sessions.get(a.id); });
    await host._handleMessage("go", undefined, { convId: a.id });
    const opts = vi.mocked(runAgent).mock.calls[0][0];
    expect(opts.stopSignal).toEqual({});
    expect(opts.stopSignal).toBe(live!.stopSignal);
    expect(opts.accountSwitchCheckpoints).toBe(true);
    expect(opts.waitForCheckpointDecision).toEqual(expect.any(Function));
  });

  it("writes a manual checkpoint for an idle conversation with a warm cache, on the serving account", async () => {
    const { host, store, a } = await fixture();
    const record = { path: "/workspace/.opencursor/checkpoints/c/1.md", at: Date.now(), reason: "manual" as const };
    await store.update(a.id, { steps: [{ kind: "user", text: "go" }], turns: [{ role: "user", text: "go" }, { role: "assistant", blocks: [{ kind: "text", text: "Done." }] }],
      contextState: { lastPromptAt: Date.now(), cacheTtlMs: HOUR, lastPromptTokens: 5_000, servingAccount: "claude-code:b" } });
    vi.mocked(runAgent).mockImplementationOnce(async opts => {
      opts.emit({ type: "checkpoint", status: "running", reason: "manual" });
      opts.contextState!.savedCheckpoint = record;
      opts.emit({ type: "checkpoint", status: "done", reason: "manual", path: record.path, at: record.at });
    });
    await host.createCheckpoint(a.id);
    expect(runAgent).not.toHaveBeenCalled();
    expect(prompts(host).at(-1).prompt).toMatchObject({ kind: "manual", warm: true });
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint" });
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ checkpointOnly: true, checkpointReason: "manual", contextState: expect.objectContaining({ servingAccount: "claude-code:b" }) }));
    const saved = store.get(a.id)!;
    expect(saved.contextState?.savedCheckpoint).toEqual(record);
    expect(saved.contextState?.servingAccount).toBe("claude-code:b");
    expect((saved.turns.at(-1) as any).blocks.at(-1)).toMatchObject({ kind: "checkpoint", status: "done", reason: "manual" });
  });

  it("writes one checkpoint when the manual action is repeated while it is being written", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { steps: [{ kind: "user", text: "go" }], turns: [{ role: "user", text: "go" }], contextState: { lastPromptAt: Date.now(), cacheTtlMs: HOUR } });
    let release!: () => void;
    vi.mocked(runAgent).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await host.createCheckpoint(a.id);
    const first = host._resolveCheckpointPrompt(a.id, { choice: "checkpoint" });
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalledOnce());
    // The card is busy writing, and asking again while it writes opens no second card.
    const second = host._resolveCheckpointPrompt(a.id, { choice: "checkpoint" });
    await host.createCheckpoint(a.id);
    expect(prompts(host)).toHaveLength(1);
    release();
    await Promise.all([first, second]);
    expect(runAgent).toHaveBeenCalledOnce();
  });

  it("writes the checkpoint with another model and account without pinning it to the serving account", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { steps: [{ kind: "user", text: "go" }], turns: [{ role: "user", text: "go" }], oauthAccountId: "claude-code:a", contextState: { servingAccount: "claude-code:a" } });
    host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "https://api.example.test", apiKey: "test", model: id, anthropic: false }));
    await host._writeCheckpointNow(a.id, { reason: "account-switch", model: "api::other", account: "" });
    const opts = vi.mocked(runAgent).mock.calls[0][0];
    expect(opts).toMatchObject({ checkpointOnly: true, checkpointReason: "account-switch", model: "api::other" });
    expect(opts.oauthAccountId).toBeUndefined();
    expect(opts.contextState?.servingAccount).toBeUndefined();
    expect(store.get(a.id)!.contextState?.servingAccount).toBe("claude-code:a");
  });

  it("skips the idle checkpoint when a newer checkpoint already covers the last reply", async () => {
    const { host, store, a } = await fixture();
    const lastPromptAt = Date.now() - 3_300_000;
    await store.update(a.id, { steps: [{ kind: "user", text: "go" }], turns: [{ role: "user", text: "go" }],
      contextState: { lastPromptAt, lastPromptTokens: 150_000, cacheTtlMs: HOUR, savedCheckpoint: { path: "/tmp/1.md", at: lastPromptAt + 1000, reason: "manual" } } });
    await host._writeIdleCheckpoint(a.id);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("keeps the quota guard on for a continuation that moved to another account", async () => {
    const { host, store, a } = await fixture();
    host._drainQueue = vi.fn();
    const checkpoint = { path: await checkpointFile(), at: Date.now(), reason: "quota-guard" as const };
    await store.update(a.id, { contextState: { handoff: { reason: "account-switch", checkpoint, servingAccount: "claude-code:b" } } });
    const next = await host._consumeHandoff(a.id);
    expect(store.getMetadata(next)?.quotaGuard).not.toBe(false);
    expect(store.get(next)!.contextState?.servingAccount).toBe("claude-code:b");
    expect(store.get(next)!.queue?.[0].continuation).toMatchObject({ from: a.id, reason: "account-switch" });
    expect(store.get(a.id)!.contextState?.handoff).toBeUndefined();
  });

  it.each([["quota-guard", false], ["idle", undefined], ["manual", undefined], ["account-switch", undefined]] as const)(
    "sets the quota guard of a %s continuation to %s", async (reason, quotaGuard) => {
      const { host, store, a } = await fixture();
      host._drainQueue = vi.fn();
      const next = await host._continueConversation(a.id, reason, { path: await checkpointFile(), at: Date.now(), reason });
      expect(store.getMetadata(next)?.quotaGuard).toBe(quotaGuard);
    });

  it("moves subagents that followed the chat and leaves pinned ones", async () => {
    const { host, store, a } = await fixture();
    host._drainQueue = vi.fn();
    const agent = (id: string, extra: object) => ({ id, title: id, status: "interrupted", history: [{ kind: "user", text: "task" }], mailbox: [], createdAt: 1, updatedAt: 1, ...extra });
    await store.update(a.id, { contextState: { agents: [agent("pinned", { oauthAccountId: "codex:x", servingAccount: "codex:x" }), agent("auto", { servingAccount: "claude-code:a" })] as any } });
    const next = await host._continueConversation(a.id, "account-switch", { path: await checkpointFile(), at: Date.now(), reason: "account-switch" }, { servingAccount: "claude-code:b" });
    const agents = store.get(next)!.contextState!.agents!;
    expect(agents.map(item => [item.id, item.oauthAccountId, item.servingAccount])).toEqual([["pinned", "codex:x", "codex:x"], ["auto", undefined, "claude-code:b"]]);
  });

  it("takes the continued request out of the source conversation's queue", async () => {
    const { host, store, a } = await fixture();
    host._drainQueue = vi.fn();
    await store.enqueue(a.id, { id: "held", text: "next", createdAt: 1, status: "queued" });
    await store.enqueue(a.id, { id: "later", text: "after", createdAt: 2, status: "queued" });
    const next = await host._continueConversation(a.id, "idle", { path: await checkpointFile(), at: Date.now(), reason: "idle" }, { text: "next", requestId: "held" });
    expect(store.get(a.id)!.queue ?? []).toEqual([]);
    expect(store.get(next)!.queue!.map(item => item.id)).toEqual(["held", "later"]);
  });

  it("continues a cold conversation with the stored checkpoint's own reason", async () => {
    const { host, store, a } = await fixture();
    const lastPromptAt = Date.now() - 3 * HOUR;
    await store.update(a.id, { steps: [{ kind: "user", text: "go" }], turns: [{ role: "user", text: "go" }],
      contextState: { lastPromptAt, cacheTtlMs: HOUR, savedCheckpoint: { path: await checkpointFile(), at: lastPromptAt + 1000, reason: "manual" } } });
    // The continuation's request stays in its queue for inspection.
    host._handleMessage = vi.fn(async () => "cancelled");
    await host._submitMessage({ convId: a.id, text: "next" });
    await vi.waitFor(() => expect(host._handleMessage).toHaveBeenCalled());
    expect(store.get(continued(store, a.id).id)!.queue?.[0].continuation).toMatchObject({ from: a.id, reason: "manual" });
    expect(store.get(a.id)!.queue ?? []).toEqual([]);
  });
});

describe("send routing and the checkpoint decision card", () => {
  const HOUR = 3_600_000;
  const request = (extra: object = {}) => ({ id: "req", text: "next step", model: "api::model", createdAt: 1, status: "queued" as const, ...extra });
  const prompts = (host: any) => host._view.webview.postMessage.mock.calls.map(([message]: any[]) => message).filter((message: any) => message.type === "checkpointPrompt");
  const drafts = (host: any) => host._view.webview.postMessage.mock.calls.map(([message]: any[]) => message).filter((message: any) => message.type === "queueDraft");
  const steps = (count: number) => Array.from({ length: count }, (_, i) => i % 2 ? { kind: "assistant" as const, text: "answer", calls: [] } : { kind: "user" as const, text: "ask" });
  const claude = (host: any) => { host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "https://api.example.test", apiKey: "test", model: id, anthropic: true, oauthKind: "claude-code" })); };
  const point = (age = 0, at = 4) => ({ at: Date.now() - age, ttlMs: HOUR, steps: at, tokens: 150_000 });
  const checkpointFile = async () => {
    const file = nodePath.join(await fsp.mkdtemp(nodePath.join(nodeOs.tmpdir(), "oc-route-")), "1.md");
    await fsp.writeFile(file, "## Goal\nFinish the parser");
    return file;
  };
  const writes = async (reason: "account-switch" | "manual" | "idle") => {
    const record = { path: await checkpointFile(), at: Date.now(), reason };
    vi.mocked(runAgent).mockImplementationOnce(async opts => {
      opts.emit({ type: "checkpoint", status: "running", reason });
      opts.contextState!.savedCheckpoint = record;
      opts.emit({ type: "checkpoint", status: "done", reason, path: record.path, at: record.at });
    });
    return record;
  };
  const fails = () => vi.mocked(runAgent).mockImplementationOnce(async opts => {
    opts.emit({ type: "checkpoint", status: "running", reason: opts.checkpointReason! });
    opts.emit({ type: "checkpoint", status: "failed", reason: opts.checkpointReason!, error: "account is no longer connected" });
  });
  const continued = (store: ConversationStore, from: string) => store.listMetadata().find(c => c.continuedFrom === from)!;
  /** A conversation whose last reply came from account a, with the next request queued. */
  async function switching(state: object, conversation: object = {}) {
    const made = await fixture();
    claude(made.host);
    made.host._drainQueue = vi.fn();
    await made.store.update(made.a.id, { steps: steps(4), turns: [{ role: "user", text: "ask", model: "api::model" }, { role: "assistant", blocks: [{ kind: "text", text: "answer" }] }],
      contextState: { lastPromptAt: Date.now(), cacheTtlMs: HOUR, lastPromptTokens: 150_000, servingAccount: "claude-code:a", accountCache: { "claude-code:a": point() }, ...state }, ...conversation });
    await made.store.enqueue(made.a.id, request());
    return made;
  }
  /** A cold conversation over the threshold with no checkpoint, its request held by the card. */
  async function coldCard() {
    const made = await fixture();
    made.host._drainQueue = vi.fn();
    made.host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "https://api.example.test", apiKey: "test", model: id, anthropic: false }));
    await made.store.update(made.a.id, { model: "api::model", steps: steps(4), turns: [{ role: "user", text: "ask" }, { role: "assistant", blocks: [{ kind: "text", text: "answer" }] }],
      contextState: { lastPromptAt: Date.now() - 3 * HOUR, cacheTtlMs: HOUR, lastPromptTokens: 150_000 } });
    await made.store.enqueue(made.a.id, request());
    expect(await made.host._routeQueued(made.a.id, request())).toBe("handled");
    return made;
  }

  beforeEach(() => { vi.mocked(oauth.previewAccount).mockReset(); });

  it("routes a legacy conversation with no account records exactly as before", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { steps: steps(4), contextState: { lastPromptAt: Date.now(), cacheTtlMs: HOUR, lastPromptTokens: 150_000, idleCheckpoint: { path: "/gone/1.md", at: 1, reason: "idle" } } });
    expect(await host._routeQueued(a.id, request())).toBe("run");
    await store.update(a.id, { contextState: undefined });
    expect(await host._routeQueued(a.id, request())).toBe("run");
    expect(prompts(host)).toEqual([]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("continues in place on a switch under the threshold", async () => {
    const { host, a } = await switching({ lastPromptTokens: 40_000 });
    vi.mocked(oauth.previewAccount).mockReturnValue("claude-code:b");
    expect(await host._routeQueued(a.id, request())).toBe("run");
    expect(oauth.previewAccount).toHaveBeenCalledWith("claude-code", "claude-code:a");
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("checkpoints on the account being left and continues on the new one", async () => {
    const { host, store, a } = await switching({}, { oauthAccountId: "claude-code:b" });
    await writes("account-switch");
    expect(await host._routeQueued(a.id, request())).toBe("handled");
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ checkpointOnly: true, checkpointReason: "account-switch", oauthAccountId: "claude-code:a", model: "api::model" }));
    const next = store.get(continued(store, a.id).id)!;
    expect(next.oauthAccountId).toBe("claude-code:b");
    expect(next.contextState?.servingAccount).toBe("claude-code:b");
    expect(next.queue![0]).toMatchObject({ id: "req", continuation: { from: a.id, reason: "account-switch" } });
    expect(next.queue![0].text).toContain("next step");
    expect(store.get(a.id)!.queue ?? []).toEqual([]);
    expect(prompts(host)).toEqual([]);
  });

  it("continues in place on a switch back to a warm account with little added", async () => {
    const { host, a } = await switching({ servingAccount: "claude-code:b", accountCache: { "claude-code:a": point(60_000, 2), "claude-code:b": point() } }, { oauthAccountId: "claude-code:a" });
    expect(await host._routeQueued(a.id, request())).toBe("run");
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("does not treat changing the chip and changing it back as a switch", async () => {
    const { host, a } = await switching({}, { oauthAccountId: "claude-code:a" });
    expect(await host._routeQueued(a.id, request())).toBe("run");
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("leaves a change of provider to the plain send path", async () => {
    const { host, a } = await switching({}, { oauthAccountId: "claude-code:b" });
    host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "", apiKey: "", model: id, anthropic: false, oauthKind: "codex" }));
    expect(await host._routeQueued(a.id, request())).toBe("run");
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("uses the stored checkpoint when the account being left is cold", async () => {
    const lastPromptAt = Date.now() - 3 * HOUR;
    const { host, store, a } = await switching({ lastPromptAt, accountCache: { "claude-code:a": point(3 * HOUR) }, savedCheckpoint: { path: await checkpointFile(), at: lastPromptAt + 1000, reason: "idle" } }, { oauthAccountId: "claude-code:b" });
    expect(await host._routeQueued(a.id, request())).toBe("handled");
    expect(runAgent).not.toHaveBeenCalled();
    const next = store.get(continued(store, a.id).id)!;
    expect(next.queue![0].continuation).toMatchObject({ reason: "idle" });
    expect(next.contextState?.servingAccount).toBe("claude-code:b");
  });

  it("opens the cold-send card when cold, over the threshold and without a checkpoint", async () => {
    const { host, store, a } = await coldCard();
    expect(prompts(host)).toEqual([{ type: "checkpointPrompt", convId: a.id, prompt: { kind: "cold-send", tokens: 150_000, model: "api::model", account: "" } }]);
    expect(store.get(a.id)!.queue).toMatchObject([{ id: "req", status: "queued" }]);
    expect(host._queuePaused.has(a.id)).toBe(true);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("holds a cold request in the queue without sending it or spinning", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { steps: steps(4), turns: [{ role: "user", text: "ask" }], contextState: { lastPromptAt: Date.now() - 3 * HOUR, cacheTtlMs: HOUR, lastPromptTokens: 150_000 } });
    await host._submitMessage({ convId: a.id, text: "next step" });
    await vi.waitFor(() => expect(prompts(host)).toHaveLength(1));
    await host._queueWorkers.get(a.id);
    expect(runAgent).not.toHaveBeenCalled();
    expect(store.get(a.id)!.queue).toMatchObject([{ text: "next step", status: "queued" }]);
    expect(host._queueWorkers.has(a.id)).toBe(false);
  });

  it.each([
    ["cold and under the threshold", { lastPromptTokens: 40_000 }, {}],
    ["with cold-start checkpoints off", {}, { coldStartCheckpoints: false }],
  ])("sends as today when %s", async (_name, state, feature) => {
    const { host, store, a, features } = await fixture();
    Object.assign(features, feature);
    await store.update(a.id, { steps: steps(4), contextState: { lastPromptAt: Date.now() - 3 * HOUR, cacheTtlMs: HOUR, lastPromptTokens: 150_000, ...state } });
    expect(await host._routeQueued(a.id, request())).toBe("run");
    expect(prompts(host)).toEqual([]);
  });

  it("cold-send → checkpoint writes with the picked model and continues on the conversation's model", async () => {
    const { host, store, a } = await coldCard();
    await writes("idle");
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint", model: "api::other", account: "" });
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ checkpointOnly: true, checkpointReason: "idle", model: "api::other" }));
    const next = continued(store, a.id);
    expect(next.model).toBe("api::model");
    expect(store.get(next.id)!.queue![0]).toMatchObject({ id: "req", continuation: { reason: "idle" } });
    expect(store.get(a.id)!.queue ?? []).toEqual([]);
    expect(prompts(host).at(-1)).toEqual({ type: "checkpointPrompt", convId: a.id, prompt: null });
    expect(host._queuePaused.has(a.id)).toBe(false);
  });

  it("cold-send keeps the card open with the error when the checkpoint cannot be written", async () => {
    const { host, store, a } = await coldCard();
    fails();
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint" });
    expect(prompts(host).at(-1).prompt).toMatchObject({ kind: "cold-send", error: expect.any(String) });
    expect(store.get(a.id)!.queue).toMatchObject([{ id: "req", status: "queued" }]);
    expect((store.get(a.id)!.turns.at(-1) as any).blocks.at(-1)).toMatchObject({ kind: "checkpoint", status: "failed" });
  });

  it("cold-send → send runs in the same conversation; cancel returns the text to the composer", async () => {
    const sent = await coldCard();
    await sent.host._resolveCheckpointPrompt(sent.a.id, { choice: "send" });
    expect(sent.store.get(sent.a.id)!.queue).toMatchObject([{ id: "req", status: "queued", skipCheckpointRoute: true }]);
    expect(sent.host._queuePaused.has(sent.a.id)).toBe(false);
    expect(sent.host._drainQueue).toHaveBeenCalledWith(sent.a.id);
    expect(prompts(sent.host).at(-1).prompt).toBeNull();
    expect(runAgent).not.toHaveBeenCalled();

    const cancelled = await coldCard();
    await cancelled.host._resolveCheckpointPrompt(cancelled.a.id, { choice: "cancel" });
    expect(cancelled.store.get(cancelled.a.id)!.queue ?? []).toEqual([]);
    expect(drafts(cancelled.host)).toEqual([{ type: "queueDraft", convId: cancelled.a.id, draft: { text: "next step", attachments: [] } }]);
    expect(prompts(cancelled.host).at(-1).prompt).toBeNull();
  });

  it("sends a request marked to skip routing without asking again", async () => {
    const { host, store, a } = await fixture();
    host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "https://api.example.test", apiKey: "test", model: id, anthropic: false }));
    host._routeQueued = vi.fn(async () => "handled");
    await store.enqueue(a.id, request({ skipCheckpointRoute: true }));
    await host._drainQueue(a.id);
    expect(host._routeQueued).not.toHaveBeenCalled();
    expect(vi.mocked(runAgent).mock.calls[0][0].prompt).toBe("next step");
  });

  it("returns the message and shows a red box when the serving account is gone", async () => {
    const { host, store, a } = await switching({}, { oauthAccountId: "claude-code:b" });
    fails();
    expect(await host._routeQueued(a.id, request())).toBe("handled");
    expect(drafts(host)).toEqual([{ type: "queueDraft", convId: a.id, draft: { text: "next step", attachments: [] } }]);
    expect(prompts(host).at(-1).prompt).toMatchObject({ kind: "switch-failed" });
    expect((store.get(a.id)!.turns.at(-1) as any).blocks.at(-1)).toMatchObject({ kind: "checkpoint", status: "failed", reason: "account-switch" });
    expect(store.get(a.id)!.queue ?? []).toEqual([]);
    expect(continued(store, a.id)).toBeUndefined();

    await host._resolveCheckpointPrompt(a.id, { choice: "send" });
    expect(store.get(a.id)!.queue).toMatchObject([{ id: "req", text: "next step", status: "queued", skipCheckpointRoute: true }]);
    expect(drafts(host).at(-1).draft).toEqual({ text: "", attachments: [] });
    expect(prompts(host).at(-1).prompt).toBeNull();
  });

  it("writes an unasked checkpoint on the account that holds the cache, not the one on the chip", async () => {
    const { host, a } = await switching({}, { oauthAccountId: "claude-code:b" });
    await host.createCheckpoint(a.id);
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint" });
    expect(vi.mocked(runAgent).mock.calls[0][0]).toMatchObject({ checkpointOnly: true, checkpointReason: "manual", oauthAccountId: "claude-code:a" });
  });

  it("moves to the new account from a checkpoint that already covers the history, without writing another", async () => {
    const { host, store, a } = await switching({ savedCheckpoint: { path: await checkpointFile(), at: Date.now() + 1000, reason: "idle" } }, { oauthAccountId: "claude-code:b" });
    expect(await host._routeQueued(a.id, request())).toBe("handled");
    expect(runAgent).not.toHaveBeenCalled();
    const next = store.get(continued(store, a.id).id)!;
    expect(next.queue![0].continuation).toMatchObject({ reason: "account-switch" });
    expect(next.contextState?.servingAccount).toBe("claude-code:b");
  });

  it("writes the account-switch checkpoint with the model of the last reply, not the newly picked one", async () => {
    const { host, store, a } = await switching({}, { oauthAccountId: "claude-code:b", model: "api::other" });
    await writes("account-switch");
    expect(await host._routeQueued(a.id, request({ model: "api::other" }))).toBe("handled");
    expect(vi.mocked(runAgent).mock.calls[0][0]).toMatchObject({ checkpointOnly: true, model: "api::model", oauthAccountId: "claude-code:a" });
    expect(continued(store, a.id).model).toBe("api::other");
  });

  it("keeps the card and the checkpoint it is writing when another message is sent meanwhile", async () => {
    const { host, store, a } = await coldCard();
    const record = { path: await checkpointFile(), at: Date.now(), reason: "idle" as const };
    let finish!: () => void;
    vi.mocked(runAgent).mockImplementationOnce(async opts => {
      await new Promise<void>(resolve => { finish = resolve; });
      opts.contextState!.savedCheckpoint = record;
    });
    const choosing = host._resolveCheckpointPrompt(a.id, { choice: "checkpoint" });
    await vi.waitFor(() => expect(finish).toBeDefined());
    host._queuePaused.delete(a.id);
    expect(await host._routeQueued(a.id, request())).toBe("handled");
    expect(host._queuePaused.has(a.id)).toBe(true);
    finish();
    await choosing;
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(store.get(continued(store, a.id).id)!.queue![0]).toMatchObject({ id: "req", continuation: { reason: "idle" } });
    expect(prompts(host).at(-1).prompt).toBeNull();
  });

  it("saves a returned message as the conversation's draft so a reload keeps it", async () => {
    const failed = await switching({}, { oauthAccountId: "claude-code:b" });
    fails();
    await failed.host._routeQueued(failed.a.id, request());
    expect(failed.store.getWorkspaceState().drafts[failed.a.id]).toEqual({ text: "next step", attachments: [] });
    await failed.host._resolveCheckpointPrompt(failed.a.id, { choice: "send" });
    expect(failed.store.getWorkspaceState().drafts[failed.a.id]).toEqual({ text: "", attachments: [] });

    const cancelled = await coldCard();
    await cancelled.host._resolveCheckpointPrompt(cancelled.a.id, { choice: "cancel" });
    expect(cancelled.store.getWorkspaceState().drafts[cancelled.a.id]).toEqual({ text: "next step", attachments: [] });
  });

  it("closes the card and frees the queue when the held request is removed or edited from its row", async () => {
    for (const action of ["remove", "edit"] as const) {
      const { host, a } = await coldCard();
      await host._queueAction(a.id, "req", action);
      expect(prompts(host).at(-1).prompt).toBeNull();
      expect(host._queuePaused.has(a.id)).toBe(false);
    }
  });

  it("writes the manual checkpoint after the run when it was requested during the last step", async () => {
    const { host, store, a } = await fixture();
    host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "https://api.example.test", apiKey: "test", model: id, anthropic: false }));
    await store.update(a.id, { steps: steps(2) });
    vi.mocked(runAgent).mockImplementationOnce(async () => {
      await host.createCheckpoint(a.id);
      await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint", model: "api::other" });
    });
    await host._handleMessage("go", undefined, { convId: a.id });
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalledTimes(2));
    expect(vi.mocked(runAgent).mock.calls[1][0]).toMatchObject({ checkpointOnly: true, checkpointReason: "manual", model: "api::other" });
  });

  it("never asks about a checkpoint for a local model", async () => {
    const { host, store, a } = await fixture();
    host._localModel = () => ({ id: "local" });
    await store.update(a.id, { steps: steps(4), contextState: { lastPromptAt: Date.now() - 3 * HOUR, cacheTtlMs: HOUR, lastPromptTokens: 150_000 } });
    expect(await host._routeQueued(a.id, request())).toBe("run");
    expect(prompts(host)).toEqual([]);
  });

  it("re-sends an open card on ready and clears it when the conversation is deleted", async () => {
    const { host, a } = await coldCard();
    host._view.webview.postMessage.mockClear();
    host._postCheckpointPrompts();
    expect(prompts(host)).toEqual([{ type: "checkpointPrompt", convId: a.id, prompt: expect.objectContaining({ kind: "cold-send" }) }]);
    await host._deleteConversation(a.id);
    expect(host._checkpointPrompts.has(a.id)).toBe(false);
    host._view.webview.postMessage.mockClear();
    host._postCheckpointPrompts();
    expect(prompts(host)).toEqual([]);
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint" });
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("closes a card whose held request was removed from the queue", async () => {
    const { host, store, a } = await coldCard();
    await store.updateQueue(a.id, () => []);
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint" });
    expect(runAgent).not.toHaveBeenCalled();
    expect(prompts(host).at(-1).prompt).toBeNull();
  });

  it("resolves a forced-switch decision from the card", async () => {
    const { host, store, a } = await fixture();
    host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "https://api.example.test", apiKey: "test", model: id, anthropic: false }));
    await store.update(a.id, { model: "api::model", steps: steps(2) });
    const s = session(); s.history = steps(4) as any; host._sessions.set(a.id, s);
    const retried = host._waitForCheckpointDecision(a.id, { tokens: 150_000, error: "overloaded" }, s.abort.signal);
    expect(prompts(host).at(-1).prompt).toEqual({ kind: "forced-switch", tokens: 150_000, model: "api::model", account: "", error: "overloaded" });
    await host._resolveCheckpointPrompt(a.id, { choice: "retry" });
    await expect(retried).resolves.toEqual({ action: "retry" });
    expect(prompts(host).at(-1).prompt).toBeNull();

    const written = host._waitForCheckpointDecision(a.id, { tokens: 150_000, error: "overloaded" }, s.abort.signal);
    fails();
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint" });
    expect(prompts(host).at(-1).prompt).toMatchObject({ kind: "forced-switch", error: expect.any(String) });
    expect((s.turns.at(-1) as any).blocks.at(-1)).toMatchObject({ kind: "checkpoint", status: "failed" });
    const record = await writes("account-switch");
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint", model: "api::other" });
    await expect(written).resolves.toEqual({ action: "checkpoint", record });
    const writer = vi.mocked(runAgent).mock.calls.at(-1)![0];
    expect(writer).toMatchObject({ checkpointOnly: true, checkpointReason: "account-switch", model: "api::other" });
    expect(writer.history).toBe(s.history);
    expect(writer.oauthAccountId).toBeUndefined();
    expect(store.get(a.id)!.contextState?.savedCheckpoint).toBeUndefined();

    const stopped = host._waitForCheckpointDecision(a.id, { tokens: 150_000, error: "overloaded" }, s.abort.signal);
    s.abort.abort();
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
    expect(host._checkpointPrompts.has(a.id)).toBe(false);
    host._sessions.delete(a.id);
  });

  it("asks before a manual checkpoint on a cold cache and writes with the picked model", async () => {
    const { host, store, a } = await fixture();
    host._resolveProviderForModel = vi.fn(async (id: string) => ({ baseUrl: "https://api.example.test", apiKey: "test", model: id, anthropic: false }));
    await store.update(a.id, { model: "api::model", steps: steps(4), turns: [{ role: "user", text: "ask" }], contextState: { lastPromptAt: Date.now() - 3 * HOUR, cacheTtlMs: HOUR, lastPromptTokens: 150_000 } });
    await host.createCheckpoint(a.id);
    expect(runAgent).not.toHaveBeenCalled();
    expect(prompts(host).at(-1).prompt).toEqual({ kind: "manual", tokens: 150_000, model: "api::model", account: "" });
    const record = await writes("manual");
    await host._resolveCheckpointPrompt(a.id, { choice: "checkpoint", model: "api::other" });
    expect(vi.mocked(runAgent).mock.calls[0][0]).toMatchObject({ checkpointReason: "manual", model: "api::other" });
    expect(store.get(a.id)!.contextState?.savedCheckpoint).toEqual(record);
    expect(prompts(host).at(-1).prompt).toBeNull();
  });
});

describe("host-owned transcripts and model output edits", () => {
  const signedTurn = () => ({
    turns: [{ role: "user" as const, text: "Explain" }, { role: "assistant" as const, blocks: [{ kind: "thinking" as const, text: "Think" }, { kind: "text" as const, text: "Old answer" }] }],
    steps: [{ kind: "user" as const, text: "Explain" }, { kind: "assistant" as const, text: "Old answer", thinking: "Think", calls: [],
      responsesReasoning: { model: "m", provider: "openai" as const, items: [{ type: "reasoning" as const, id: "r", summary: [], encrypted_content: "enc" }] } }],
  });

  it("updates both the transcript and the model history, dropping signed reasoning", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, { ...signedTurn(), allowModelOutputEdits: true });
    await host._editModelOutput({ convId: a.id, turnIndex: 1, blockIndex: 0, kind: "thinking", previousText: "Think", text: "Better thinking" });
    const saved = store.get(a.id)!;
    expect((saved.turns[1] as any).blocks[0].text).toBe("Better thinking");
    expect(saved.steps[1]).toMatchObject({ thinking: "Better thinking", text: "Old answer" });
    expect((saved.steps[1] as any).responsesReasoning).toBeUndefined();
    expect(host._view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "modelOutputEdited", convId: a.id }));
    // The next request is built from the edited history.
    vi.mocked(runAgent).mockResolvedValueOnce(undefined as any);
    await host._handleMessage("Next", undefined, { convId: a.id });
    expect(vi.mocked(runAgent).mock.calls[0][0].history[1]).toMatchObject({ thinking: "Better thinking" });
  });

  it("refuses edits when the conversation has not opted in or is running", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, signedTurn());
    await expect(host._editModelOutput({ convId: a.id, turnIndex: 1, blockIndex: 1, kind: "text", previousText: "Old answer", text: "x" })).rejects.toThrow("Allow editing");
    await store.update(a.id, { allowModelOutputEdits: true });
    host._sessions.set(a.id, session());
    await expect(host._editModelOutput({ convId: a.id, turnIndex: 1, blockIndex: 1, kind: "text", previousText: "Old answer", text: "x" })).rejects.toThrow("active run");
    expect((store.get(a.id)!.steps[1] as any).text).toBe("Old answer");
  });

  it("queues Ctrl+L mentions until the webview reports ready", async () => {
    const { host } = await fixture();
    (vscode as any).window.activeTextEditor = { selection: { isEmpty: true }, document: { uri: { fsPath: "/workspace/a.ts" } } };
    (vscode as any).workspace = { asRelativePath: () => "a.ts" };
    vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined);
    host.addSelectionToChat();
    expect(host._view.webview.postMessage).not.toHaveBeenCalled();
    expect(host._pendingMentions).toHaveLength(1);
    host._webviewReady = true;
    host.addSelectionToChat();
    expect(host._view.webview.postMessage).toHaveBeenCalledWith({ type: "insertMention", mention: { kind: "file", path: "a.ts", name: "a.ts" } });
    delete (vscode as any).window.activeTextEditor; delete (vscode as any).workspace;
  });

  it("delivers queued mentions on ready without waiting for model listing", async () => {
    const { host } = await fixture();
    let onMessage!: (data: any) => Promise<void>;
    const webview = { options: {}, html: "", postMessage: vi.fn(), onDidReceiveMessage: (fn: any) => { onMessage = fn; } };
    (vscode as any).workspace = {
      onDidChangeConfiguration: () => ({ dispose() {} }),
      getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
    };
    (vscode as any).Uri = { joinPath: () => ({}) };
    host.context.extensionUri = {};
    (pendingChanges as any).onChange = () => () => {};
    host.featureStore.onDidChange = () => ({ dispose() {} });
    (oauth as any).onOAuthStatus = () => ({ dispose() {} });
    host._getHtmlForWebview = () => "";
    host._oauthAccountChoices = () => [];
    host._handleFetchModels = vi.fn(() => new Promise<void>(() => {}));
    vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined);
    host.resolveWebviewView({ webview, onDidDispose: () => {} }, {}, {});
    host._pendingMentions.push({ kind: "file", path: "a.ts", name: "a.ts" });
    void onMessage({ type: "ready" });
    await vi.waitFor(() => expect(webview.postMessage).toHaveBeenCalledWith({ type: "insertMention", mention: { kind: "file", path: "a.ts", name: "a.ts" } }));
    expect(host._webviewReady).toBe(true);
    delete (vscode as any).workspace; delete (vscode as any).Uri; delete (pendingChanges as any).onChange; delete (oauth as any).onOAuthStatus;
  });

  it("adds Explorer files and folders as mentions, skipping non-file and missing resources", async () => {
    const { host } = await fixture();
    host._webviewReady = true;
    (vscode as any).FileType = { File: 1, Directory: 2 };
    const types: Record<string, number> = { "/workspace/src": 2, "/workspace/src/a.ts": 1 };
    (vscode as any).workspace = {
      asRelativePath: (uri: any) => uri.fsPath.replace("/workspace/", ""),
      fs: { stat: async (uri: any) => { if (!(uri.fsPath in types)) throw new Error("ENOENT"); return { type: types[uri.fsPath] }; } },
    };
    vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined);
    const uri = (fsPath: string, scheme = "file") => ({ scheme, fsPath });
    await host.addResourcesToChat([uri("/workspace/src"), uri("/workspace/src/a.ts"), uri("/workspace/gone"), uri("/x", "untitled")]);
    expect(vi.mocked(host._view.webview.postMessage).mock.calls.map((c: any[]) => c[0].mention)).toEqual([
      { kind: "folder", path: "src", name: "src" },
      { kind: "file", path: "src/a.ts", name: "a.ts" },
    ]);
    delete (vscode as any).workspace; delete (vscode as any).FileType;
  });

  it("wakes an in-place quota wait immediately when resumeQuotaWait is received", async () => {
    const { host, a } = await fixture();
    const s = session();
    host._sessions.set(a.id, s);
    host._activeId = a.id;
    const wait = host._waitForQuotaReset(s, Date.now() + 3_600_000, s.abort.signal);
    host._resumeQuotaWait(a.id);
    await expect(wait).resolves.toBe("manual");
  });

  it("resumes a quota wait on the chosen account and saves it as the chat's pin, or clears it for Auto", async () => {
    const { host, a } = await fixture();
    const s = session();
    host._sessions.set(a.id, s);
    host._activeId = a.id;
    host._view = { webview: { postMessage: vi.fn() } };
    const wait = host._waitForQuotaReset(s, Date.now() + 3_600_000, s.abort.signal);
    await host._resumeQuotaWait(a.id, { account: "claude-code:spare" });
    await expect(wait).resolves.toEqual({ action: "manual", account: "claude-code:spare" });
    expect(host._store.getMetadata(a.id).oauthAccountId).toBe("claude-code:spare");
    expect(host._view.webview.postMessage).toHaveBeenCalledWith({ type: "accountSelected", convId: a.id, accountId: "claude-code:spare" });

    const again = host._waitForQuotaReset(s, Date.now() + 3_600_000, s.abort.signal);
    await host._resumeQuotaWait(a.id, { account: "" });
    await expect(again).resolves.toEqual({ action: "manual", account: "" });
    expect(host._store.getMetadata(a.id).oauthAccountId).toBeUndefined();

    // A subagent card's choice wakes only that child and leaves the chat's pin alone.
    await host._store.update(a.id, { oauthAccountId: "claude-code:work" });
    const child = host._waitForQuotaReset(s, Date.now() + 3_600_000, s.abort.signal, "task-1");
    await host._resumeQuotaWait(a.id, { callId: "task-1", account: "claude-code:spare" });
    await expect(child).resolves.toEqual({ action: "manual", account: "claude-code:spare" });
    expect(host._store.getMetadata(a.id).oauthAccountId).toBe("claude-code:work");
  });

  it("routes a compaction decision only to the paused run it targets", async () => {
    const { host, a } = await fixture();
    const s = session();
    host._sessions.set(a.id, s);
    host._activeId = a.id;
    const parent = host._waitForCompactionDecision(s, s.abort.signal);
    const child = host._waitForCompactionDecision(s, s.abort.signal, "task-1");
    host._resolveCompaction(a.id, "task-1", { action: "retry", model: "__oauth__:antigravity::gemini-3.8-flash-high", thinkingLevel: "high" });
    await expect(child).resolves.toEqual({ action: "retry", model: "__oauth__:antigravity::gemini-3.8-flash-high", thinkingLevel: "high" });
    host._resolveCompaction(a.id, undefined, { action: "trim" });
    await expect(parent).resolves.toEqual({ action: "trim" });
    expect((s as RunSession).compactionWaiters?.size).toBe(0);
  });

  it("surfaces a subagent's checkpoint decision, keeps it open when writing fails, and resolves it", async () => {
    const { host, a } = await fixture();
    const s = session();
    host._sessions.set(a.id, s);
    host._activeId = a.id;
    host._view = { webview: { postMessage: vi.fn() } };
    const record = { path: "/ck/agent-home-04.md", at: 1, reason: "idle" };
    const write = vi.fn().mockResolvedValueOnce({ error: "HTTP 503" }).mockResolvedValueOnce({ record });
    const request = { agentId: "home-04", callId: "t4", title: "Remake home 04", kind: "resume-cold" as const, tokens: 90_000, model: "m", account: "" };
    const decision = host._waitForSubagentCheckpointDecision(a.id, s, request, write, s.abort.signal);
    const posted = () => host._view.webview.postMessage.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m.type === "subagentCheckpointPrompt");
    const id = posted()[0].prompt.id;
    expect(posted()[0].prompt).toMatchObject(request);

    await host._resolveSubagentCheckpoint(a.id, id, { choice: "checkpoint", model: "writer" });
    expect(write).toHaveBeenCalledWith({ model: "writer", account: undefined });
    expect(posted().at(-1).prompt).toMatchObject({ busy: false, error: "HTTP 503" });

    await host._resolveSubagentCheckpoint(a.id, id, { choice: "checkpoint" });
    await expect(decision).resolves.toEqual({ action: "checkpoint", record });
    expect(posted().at(-1)).toEqual({ type: "subagentCheckpointPrompt", convId: a.id, id });
    expect((s as RunSession).subagentCheckpoints?.size).toBe(0);

    const cancelled = host._waitForSubagentCheckpointDecision(a.id, s, request, write, s.abort.signal);
    await host._resolveSubagentCheckpoint(a.id, posted().at(-1).prompt.id, { choice: "cancel" });
    await expect(cancelled).resolves.toEqual({ action: "cancel" });

    const stopped = host._waitForSubagentCheckpointDecision(a.id, s, request, write, s.abort.signal);
    s.abort.abort();
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
    expect((s as RunSession).subagentCheckpoints?.size).toBe(0);
  });

  it("pauses at the next boundary, blocks there, and resumes", async () => {
    const { host, a } = await fixture();
    const s = session();
    host._sessions.set(a.id, s);
    const posted: unknown[] = [];
    host._view = { webview: { postMessage: (m: unknown) => { posted.push(m); return true; } } };
    // Without a pause request the boundary is free.
    await host._waitIfPaused(a.id, s, s.abort.signal);
    host._setPaused(a.id, true);
    expect(posted).toEqual([{ type: "runPause", convId: a.id, state: "pending" }]);
    let released = false;
    const blocked = host._waitIfPaused(a.id, s, s.abort.signal).then(() => { released = true; });
    await Promise.resolve();
    expect(released).toBe(false);
    expect(posted.at(-1)).toEqual({ type: "runPause", convId: a.id, state: "paused" });
    // A second boundary (e.g. a subagent) blocks on the same pause.
    let secondReleased = false;
    const second = host._waitIfPaused(a.id, s, s.abort.signal).then(() => { secondReleased = true; });
    host._setPaused(a.id, false);
    await Promise.all([blocked, second]);
    expect(released && secondReleased).toBe(true);
    expect(posted.at(-1)).toEqual({ type: "runPause", convId: a.id, state: "off" });
    expect((s as RunSession).pauseWaiters?.size).toBe(0);
  });

  it("releases a paused boundary when the run is stopped", async () => {
    const { host, a } = await fixture();
    const s = session();
    host._sessions.set(a.id, s);
    host._setPaused(a.id, true);
    const wait = host._waitIfPaused(a.id, s, s.abort.signal);
    s.abort.abort();
    await expect(wait).resolves.toBeUndefined();
    expect((s as RunSession).pauseWaiters?.size).toBe(0);
  });

  it("cancels a pending pause before any boundary is reached", async () => {
    const { host, a } = await fixture();
    const s = session();
    host._sessions.set(a.id, s);
    host._setPaused(a.id, true);
    host._setPaused(a.id, false);
    await host._waitIfPaused(a.id, s, s.abort.signal);
    expect((s as RunSession).pause).toBeUndefined();
  });

  it("rejects a paused compaction when the run is stopped", async () => {
    const { host } = await fixture();
    const s = session();
    const wait = host._waitForCompactionDecision(s, s.abort.signal);
    s.abort.abort();
    await expect(wait).rejects.toMatchObject({ name: "AbortError" });
    expect((s as RunSession).compactionWaiters?.size).toBe(0);
  });

  it("resumes from checkpoint via resume429 without appending a duplicate user turn or reconciliation prompt", async () => {
    const { host, store, a } = await fixture();
    await store.update(a.id, {
      turns: [
        { role: "user", text: "Build the feature" },
        { role: "assistant", blocks: [{ kind: "tool", callId: "c1", name: "Read", input: { path: "a.ts" }, status: "completed", result: "ok" }, { kind: "error", message: "claude-code 429" }], startedAt: 1, endedAt: 2 },
      ],
      steps: [
        { kind: "user", text: "Build the feature" },
        { kind: "assistant", text: "", calls: [{ id: "c1", name: "Read", arguments: '{"path":"a.ts"}' }] },
        { kind: "tool-result", callId: "c1", name: "Read", output: "ok", status: "completed" },
      ],
      queue: [{ id: "q-429", text: "Build the feature", status: "interrupted", createdAt: 1 }],
    });
    vi.mocked(runAgent).mockResolvedValueOnce(undefined as any);
    await host._queueAction(a.id, "q-429", "resume429" as any);
    await host._queueWorkers.get(a.id);
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    const callOpts = vi.mocked(runAgent).mock.calls[0][0];
    expect(callOpts.resumeFromCheckpoint).toBe(true);
    expect(callOpts.prompt).toBe("Build the feature");
    expect(callOpts.prompt).not.toContain("Continue this interrupted request");
    const saved = store.get(a.id)!;
    expect(saved.turns.filter((t) => t.role === "user")).toHaveLength(1);
  });

  it("creates independent New Chat conversations and restores per-conversation model and mode on tab switch", async () => {
    const { host, store, a, b } = await fixture();
    await store.update(a.id, { model: "api::claude-opus-4-6", mode: "plan" });
    await store.update(b.id, { model: "api::deepseek-reasoner", mode: "agent" });

    await host._selectConversation(a.id);
    expect(host._view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "loadConversation",
      activeId: a.id,
      selectedModel: "api::claude-opus-4-6",
      mode: "plan",
    }));

    await host._selectConversation(b.id);
    expect(host._view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "loadConversation",
      activeId: b.id,
      selectedModel: "api::deepseek-reasoner",
      mode: "agent",
    }));

    await host._newConversation();
    const created1 = host._activeId;
    expect(created1).toBeTruthy();
    expect(created1).not.toBe(a.id);
    expect(created1).not.toBe(b.id);

    await host._newConversation();
    const created2 = host._activeId;
    expect(created2).toBeTruthy();
    expect(created2).not.toBe(created1);
  });
});
