/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

/**
 * Local sandbox for model-written JavaScript that orchestrates MCP tools.
 *
 * Isolation is the child process, not `vm` (which is not a security boundary):
 *  - Node permission model (`--permission`, no grants): no filesystem, child
 *    processes, workers, addons or WASI. On Node >= 25 it also blocks network.
 *  - macOS: wrapped in `sandbox-exec` denying all network, because the Node 24
 *    bundled with VS Code does not restrict network under `--permission`.
 *  - Other platforms on Node < 25 have no network boundary, so they refuse to run.
 *  - Empty environment (no tokens), heap cap, wall-clock timeout, output caps.
 * The only capability is the IPC bridge: `callTool(name, args)`, answered by
 * the host, which enforces the allowlist, approvals and hooks per call.
 */

import { spawn } from "child_process";
import { existsSync } from "fs";

export interface SandboxLimits {
  timeoutMs: number;
  maxToolCalls: number;
  maxOutputChars: number;
  heapMb: number;
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = { timeoutMs: 120_000, maxToolCalls: 50, maxOutputChars: 20_000, heapMb: 128 };

export interface SandboxResult {
  ok: boolean;
  result?: string;
  logs: string;
  error?: string;
  toolCalls: number;
}

/** `note`: extra tool output the result value does not carry; shown in the console output. */
export type SandboxToolCaller = (name: string, args: unknown, signal: AbortSignal) => Promise<{ text: string; isError: boolean; note?: string }>;

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DENY_NETWORK = "(version 1)(allow default)(deny network*)";

/** How the child is isolated from the network, or why it cannot be. */
export function networkIsolation(platform = process.platform, nodeVersion = process.versions.node, sandboxExecExists = existsSync(SANDBOX_EXEC)): { ok: true; wrapper?: string[] } | { ok: false; reason: string } {
  if (platform === "darwin" && sandboxExecExists) return { ok: true, wrapper: [SANDBOX_EXEC, "-p", DENY_NETWORK] };
  if (Number(nodeVersion.split(".")[0]) >= 25) return { ok: true };
  return { ok: false, reason: `the code sandbox needs macOS sandbox-exec or Node >= 25 to block network access (this runtime: ${platform}, Node ${nodeVersion})` };
}

/**
 * Child program. Runs user code in a fresh vm context that only sees
 * `callTool`, `tools`, `console` and JSON helpers. The vm context is not the
 * security boundary; the process permissions are.
 */
const CHILD_SOURCE = String.raw`
"use strict";
const vm = require("vm");
const util = require("util");
const pending = new Map();
let seq = 0;
let logs = "";
const MAX_LOG = Number(process.env.OC_MAX_OUTPUT || 20000);
const fmt = (args) => args.map(a => typeof a === "string" ? a : util.inspect(a, { depth: 6, breakLength: 120 })).join(" ");
const log = (...args) => { if (logs.length < MAX_LOG) logs += fmt(args).slice(0, MAX_LOG - logs.length) + "\n"; };
const send = (msg) => { try { process.send(msg); } catch {} };
class ToolError extends Error { constructor(name, text) { super(name + " failed: " + text); this.name = "ToolError"; this.tool = name; this.text = text; } }
function callTool(name, args) {
  if (typeof name !== "string") return Promise.reject(new TypeError("callTool(name, args): name must be a string"));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, name });
    send({ type: "call", id, name, args: args === undefined ? {} : JSON.parse(JSON.stringify(args)) });
  });
}
process.on("message", (msg) => {
  if (msg && msg.type === "result") {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (typeof msg.note === "string" && msg.note) log("[" + p.name + "] " + msg.note);
    if (msg.isError) p.reject(new ToolError(p.name, msg.text)); else p.resolve(msg.text);
    return;
  }
  if (!msg || msg.type !== "run") return;
  const tools = Object.freeze(Object.fromEntries(msg.tools.map(t => [t.alias, (args) => callTool(t.name, args)])));
  const sandbox = { callTool, tools, console: { log, info: log, warn: log, error: log }, JSON, Math, Date };
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  (async () => {
    try {
      const fn = new vm.Script("(async () => {\n" + msg.code + "\n})()", { filename: "mcp-code.js" }).runInContext(context);
      const value = await fn;
      let result;
      if (value !== undefined) {
        // BigInt, cycles and similar values cannot be JSON; fall back to a readable form instead of failing the run.
        try { result = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value); }
        catch { result = util.inspect(value, { depth: 6, breakLength: 120 }); }
      }
      send({ type: "done", ok: true, result, logs });
    } catch (e) {
      const where = e && e.stack ? String(e.stack).split("\n").filter(l => l.includes("mcp-code.js")).slice(0, 3).join("\n") : "";
      send({ type: "done", ok: false, error: (e && e.name ? e.name + ": " + e.message : String(e)) + (where ? "\n" + where : ""), logs });
    }
  })();
});
send({ type: "ready" });
`;

/** Short JS-safe alias for a qualified MCP name: mcp__gitlab__get_project -> gitlab_get_project. */
export function toolAlias(qualifiedName: string): string {
  const alias = qualifiedName.replace(/^mcp__/, "").replace(/__/g, "_").replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[0-9]/.test(alias) ? `_${alias}` : alias;
}

/**
 * Unique aliases for a set of names, in order. Names that normalize to the
 * same alias (e.g. `my-server` and `my_server`) get `_2`, `_3`… so none is shadowed.
 */
export function toolAliases(qualifiedNames: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const name of qualifiedNames) {
    const base = toolAlias(name);
    let alias = base;
    for (let n = 2; used.has(alias); n++) alias = `${base}_${n}`;
    used.add(alias);
    out.set(name, alias);
  }
  return out;
}

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}\n[truncated ${text.length - max} characters]` : text;

export async function runSandboxedCode(opts: {
  code: string;
  tools: string[];
  callTool: SandboxToolCaller;
  signal?: AbortSignal;
  limits?: Partial<SandboxLimits>;
  execPath?: string;
}): Promise<SandboxResult> {
  const limits = { ...DEFAULT_SANDBOX_LIMITS, ...opts.limits };
  const isolation = networkIsolation();
  if (!isolation.ok) return { ok: false, logs: "", error: isolation.reason, toolCalls: 0 };
  const node = opts.execPath ?? process.execPath;
  const nodeArgs = ["--permission", `--max-old-space-size=${limits.heapMb}`, "--disallow-code-generation-from-strings", "-e", CHILD_SOURCE];
  const [command, ...args] = isolation.wrapper ? [...isolation.wrapper, node, ...nodeArgs] : [node, ...nodeArgs];
  const child = spawn(command, args, {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { ELECTRON_RUN_AS_NODE: "1", OC_MAX_OUTPUT: String(limits.maxOutputChars) },
    cwd: "/",
    windowsHide: true,
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString(); });

  let toolCalls = 0;
  const callAbort = new AbortController();
  return await new Promise<SandboxResult>((resolve) => {
    let settled = false;
    const finish = (result: Omit<SandboxResult, "toolCalls">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      callAbort.abort();
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve({ ...result, logs: clip(result.logs, limits.maxOutputChars), ...(result.result !== undefined ? { result: clip(result.result, limits.maxOutputChars) } : {}), toolCalls });
    };
    const timer = setTimeout(() => finish({ ok: false, logs: "", error: `timeout: code exceeded ${Math.round(limits.timeoutMs / 1000)}s` }), limits.timeoutMs);
    const onAbort = () => finish({ ok: false, logs: "", error: "cancelled" });
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => finish({ ok: false, logs: "", error: `sandbox failed to start: ${error.message}` }));
    child.on("exit", (code, sig) => finish({ ok: false, logs: "", error: `sandbox exited before finishing (code ${code ?? "none"}${sig ? `, signal ${sig}` : ""})${stderr ? `: ${clip(stderr.trim(), 1000)}` : ""}` }));
    child.on("message", (msg: any) => {
      if (msg?.type === "ready") {
        const aliases = toolAliases(opts.tools);
        child.send({ type: "run", code: opts.code, tools: opts.tools.map(name => ({ name, alias: aliases.get(name) })) });
      } else if (msg?.type === "call") {
        const reply = (text: string, isError: boolean, note?: string) => { if (!settled && child.connected) child.send({ type: "result", id: msg.id, text, isError, ...(note ? { note } : {}) }); };
        if (++toolCalls > limits.maxToolCalls) { reply(`limit: at most ${limits.maxToolCalls} tool calls per run`, true); return; }
        const name = String(msg.name ?? "");
        if (!opts.tools.includes(name)) { reply(`${name} is not available in the code sandbox`, true); return; }
        opts.callTool(name, msg.args ?? {}, callAbort.signal)
          .then(out => reply(out.text, out.isError, out.note))
          .catch(error => reply(error instanceof Error ? error.message : String(error), true));
      } else if (msg?.type === "done") {
        finish(msg.ok ? { ok: true, result: msg.result, logs: String(msg.logs ?? "") } : { ok: false, error: String(msg.error ?? "error"), logs: String(msg.logs ?? "") });
      }
    });
  });
}

export function formatSandboxResult(result: SandboxResult): string {
  const parts = [`${result.ok ? "completed" : "failed"} (${result.toolCalls} tool call${result.toolCalls === 1 ? "" : "s"})`];
  if (result.error) parts.push(`error: ${result.error}`);
  if (result.result !== undefined) parts.push(`result:\n${result.result}`);
  if (result.logs.trim()) parts.push(`console:\n${result.logs.trimEnd()}`);
  return parts.join("\n\n");
}
