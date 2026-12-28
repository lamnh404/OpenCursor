/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

// @vitest-environment jsdom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { vscode } from "../shared/vscode";
import * as workPresentation from "./workPresentation";

vi.mock("../shared/vscode", () => ({ vscode: { postMessage: vi.fn() } }));
const composerRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("./components/Composer", () => ({
  KIND_SVG: {}, applyFileIconTo: vi.fn(),
  Composer: (props: any) => (composerRenders.count++, <div data-testid="composer" data-running={props.isRunning} data-model={props.selectedModel} data-mode={props.mode} data-draft={props.tabDraft?.text ?? ""} data-quote={props.replyQuote ?? ""}><button data-testid="send" onClick={() => props.onSubmit("queued-A", [])}>Send fixture</button><button data-testid="agent" onClick={() => props.onMode("agent")}>Agent mode</button><button data-testid="select-model-b" onClick={() => props.onSelectModel("api::model-B")}>Select model B</button><button data-testid="cancel-edit" onClick={() => props.onCancelEdit?.()}>Cancel edit</button><button data-testid="create-checkpoint" onClick={() => props.onCreateCheckpoint?.()}>Create checkpoint</button></div>),
}));
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<App />));
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function message(data: any) { act(() => window.dispatchEvent(new MessageEvent("message", { data }))); }
function initial(extra: any = {}) { message({ type: "initialState", activeId: "A", mode: "ask", selectedModel: "api::model-A", turns: [{ role: "user", text: "Task A" }], personas: [], activePersonaId: "default", hasProviders: true, runningConvIds: ["A"], uiPrefs: { motion: "reduced" }, ...extra }); }
function queuedMenu(index = 0) {
  act(() => container.querySelectorAll<HTMLButtonElement>('[aria-label="More queued message actions"]')[index].click());
  return document.querySelector<HTMLElement>('[role="menu"]:not([aria-hidden="true"])')!;
}

describe("docked history panel", () => {
  const list = [{ id: "A", title: "Thread A", updatedAt: 2 }, { id: "B", title: "Thread B", updatedAt: 1, pinnedAt: 5 }];
  const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-pressed][title$="history"]')!;
  const panel = () => container.querySelector<HTMLElement>(".history-panel");

  it("restores the saved open state, docks on the sidebar edge and persists toggles", () => {
    initial({ uiPrefs: { motion: "reduced", historyPanelSide: "right" }, workspaceState: { openTabs: ["A"], drafts: {}, historyPanelOpen: true } });
    message({ type: "conversations", list, activeId: "A", runningConvIds: [] });
    expect(panel()?.dataset.side).toBe("right");
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect([...container.querySelectorAll(".history-group-label")].map((el) => el.textContent)).toEqual(["Pinned", "Earlier"]);
    vi.mocked(vscode.postMessage).mockClear();
    act(() => toggle().click());
    expect(panel()).toBeNull();
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "updateChatWorkspace", state: { historyPanelOpen: false } });
    act(() => toggle().click());
    expect(panel()).not.toBeNull();
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "updateChatWorkspace", state: { historyPanelOpen: true } });
  });

  it("stays open while switching threads and pins through the host", () => {
    initial({ workspaceState: { openTabs: ["A"], drafts: {}, historyPanelOpen: true } });
    message({ type: "conversations", list, activeId: "A", runningConvIds: [] });
    expect(panel()?.dataset.side).toBe("left");
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Open Thread B"]')!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "selectConversation", id: "B" });
    message({ type: "loadConversation", activeId: "B", turns: [], running: false });
    expect(panel()).not.toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Pin Thread A"]')!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "pinConversation", id: "A", pinned: true });
  });
});

describe("reply to selected assistant text", () => {
  it("offers Reply for selected answer text and attaches it as a quote without touching the draft", () => {
    initial({ runningConvIds: [], turns: [
      { role: "user", text: "Explain" },
      { role: "assistant", blocks: [{ kind: "text", text: "A useful explanation" }] },
    ], workspaceState: { openTabs: ["A"], drafts: { A: { text: "My question", attachments: [] } } }, uiPrefs: { motion: "reduced", perTabDrafts: true } });
    const text = container.querySelector(".msg.assistant .block-group .markdown-content")!;
    const range = document.createRange();
    range.selectNodeContents(text);
    range.getBoundingClientRect = () => ({ top: 50, left: 20 } as DOMRect);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => container.querySelector(".msg.assistant .bubble")!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })));
    const reply = document.querySelector<HTMLButtonElement>('[aria-label="Reply to selection"]');
    expect(reply).not.toBeNull();
    act(() => reply!.click());
    const composer = container.querySelector('[data-testid="composer"]');
    expect(composer?.getAttribute("data-draft")).toBe("My question");
    expect(composer?.getAttribute("data-quote")).toBe("A useful explanation");
    expect(document.querySelector('[aria-label="Reply to selection"]')).toBeNull();
    selection.removeAllRanges();
  });

  it("offers Reply for a backwards selection released outside the answer", () => {
    initial({ runningConvIds: [], turns: [
      { role: "user", text: "Explain" },
      { role: "assistant", blocks: [{ kind: "text", text: "Backwards answer" }] },
    ] });
    const textNode = container.querySelector(".msg.assistant .block-group .markdown-content")!.querySelector("p")!.firstChild!;
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.setBaseAndExtent(textNode, textNode.textContent!.length, textNode, 0);
    expect(selection.anchorOffset).toBeGreaterThan(selection.focusOffset);
    selection.getRangeAt(0).getBoundingClientRect = () => ({ top: 50, bottom: 70, left: 20 } as DOMRect);
    act(() => document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })));
    const reply = document.querySelector<HTMLButtonElement>('[aria-label="Reply to selection"]');
    expect(reply).not.toBeNull();
    act(() => reply!.click());
    expect(container.querySelector('[data-testid="composer"]')?.getAttribute("data-quote")).toBe("Backwards answer");
    selection.removeAllRanges();
  });

  it("moves focus to Reply on Tab and dismisses on Escape", () => {
    initial({ runningConvIds: [], turns: [
      { role: "user", text: "Explain" },
      { role: "assistant", blocks: [{ kind: "text", text: "Answer" }] },
    ] });
    const range = document.createRange();
    range.selectNodeContents(container.querySelector(".msg.assistant .block-group .markdown-content")!);
    range.getBoundingClientRect = () => ({ top: 50, bottom: 70, left: 20 } as DOMRect);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    act(() => container.querySelector(".msg.assistant .bubble")!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })));
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Reply to selection");
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(document.querySelector('[aria-label="Reply to selection"]')).toBeNull();
    window.getSelection()!.removeAllRanges();
  });

  it("does not offer Reply for selections outside assistant answer text", () => {
    initial({ runningConvIds: [], turns: [
      { role: "user", text: "Explain" },
      { role: "assistant", blocks: [{ kind: "text", text: "Answer" }] },
    ] });
    const text = container.querySelector(".msg.user .bubble")!.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(text);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    act(() => container.querySelector(".msg.assistant .bubble")!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })));
    expect(document.querySelector('[aria-label="Reply to selection"]')).toBeNull();
    window.getSelection()!.removeAllRanges();
  });
});

describe("per-tab reading position", () => {
  const GROUP = 500, VIEW = 400;
  const turnsFor = (tag: string) => Array.from({ length: 6 }, (_, i) => [
    { role: "user", text: `${tag} question ${i}` },
    { role: "assistant", blocks: [{ kind: "text", text: `${tag} answer ${i}` }] },
  ]).flat();
  const chat = () => container.querySelector<HTMLDivElement>(".chat-messages")!;
  const frames = (n = 16) => act(async () => { for (let i = 0; i < n; i++) await new Promise<void>((r) => requestAnimationFrame(() => r())); });
  const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON() {} }) as DOMRect;
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-messages") ? this.querySelectorAll(".chat-turn-group").length * GROUP : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-messages") ? VIEW : 0;
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("chat-messages")) return rect(0, VIEW);
      if (this.classList.contains("chat-turn-group")) {
        const parent = this.parentElement!;
        const index = [...parent.children].filter((c) => c.classList.contains("chat-turn-group")).indexOf(this);
        return rect(index * GROUP - parent.scrollTop, GROUP);
      }
      return rect(0, 0);
    });
  });

  it("returns to where the user was reading instead of jumping to the bottom", async () => {
    initial({ turns: turnsFor("A"), runningConvIds: [] });
    await frames();
    expect(chat().scrollTop).toBe(3000);
    act(() => {
      chat().dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
      chat().scrollTop = 1234;
      chat().dispatchEvent(new Event("scroll"));
    });
    await frames(2);

    message({ type: "loadConversation", activeId: "B", turns: turnsFor("B"), running: false });
    await frames();
    expect(chat().scrollTop).toBe(3000);

    message({ type: "loadConversation", activeId: "A", turns: turnsFor("A"), running: false });
    await frames();
    expect(chat().scrollTop).toBe(1234);
  });

  it("still lands at the bottom for a tab the user was following", async () => {
    initial({ turns: turnsFor("A"), runningConvIds: [] });
    await frames();
    act(() => { chat().dispatchEvent(new Event("scroll")); });
    await frames(2);
    message({ type: "loadConversation", activeId: "B", turns: turnsFor("B"), running: false });
    await frames();
    message({ type: "loadConversation", activeId: "A", turns: turnsFor("A"), running: false });
    await frames();
    expect(chat().scrollTop).toBe(3000);
  });
});

describe("transcript resource usage", () => {
  const paint = () => act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });

  it("does not rebuild settled assistant activity when a new response streams", async () => {
    const split = vi.spyOn(workPresentation, "splitWork");
    initial({ turns: [
      { role: "user", text: "Earlier request" },
      { role: "assistant", blocks: [{ kind: "text", text: "Settled response" }], startedAt: 1, endedAt: 2 },
      { role: "user", text: "New request" },
    ] });
    split.mockClear();
    message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: "New response" } });
    await paint();
    expect(container.textContent).toContain("New response");
    expect(split.mock.calls.some(([turn]) => turn.blocks.some(block => block.kind === "text" && block.text === "Settled response"))).toBe(false);
    expect(split.mock.calls.length).toBeGreaterThan(0);
  });

  it("keeps the composer and settled user messages idle while a response streams", async () => {
    initial({ turns: [
      { role: "user", text: "Earlier request" },
      { role: "assistant", blocks: [{ kind: "text", text: "Settled response" }], startedAt: 1, endedAt: 2 },
      { role: "user", text: "New request" },
    ] });
    await paint();
    let bubbleReads = 0;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      if (this.classList.contains("bubble")) bubbleReads++;
      return 0;
    });
    const rendersBefore = composerRenders.count;
    for (let i = 0; i < 10; i++) {
      message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: ` token${i}` } });
      await paint();
    }
    expect(container.textContent).toContain("token9");
    expect(composerRenders.count).toBe(rendersBefore);
    expect(bubbleReads).toBe(0);
  });

  it("keeps a long user message collapsible after expanding it mid-run", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("bubble") && !this.classList.contains("expanded") ? 400 : 0;
    });
    initial();
    const bubble = () => container.querySelector<HTMLElement>(".msg.user .bubble")!;
    const toggle = () => container.querySelector<HTMLButtonElement>(".bubble-expand");
    expect(toggle()?.textContent).toContain("Show more");
    act(() => bubble().click());
    expect(bubble().classList.contains("expanded")).toBe(true);
    expect(toggle()?.textContent).toContain("Show less");
    act(() => toggle()!.click());
    expect(bubble().classList.contains("expanded")).toBe(false);
    expect(toggle()?.textContent).toContain("Show more");
  });

  it("updates only the trailing markdown block of a streaming response", async () => {
    initial({ turns: [{ role: "user", text: "Explain" }] });
    message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: "First **paragraph**.\n\nSecond" } });
    await paint();
    const first = Array.from(container.querySelectorAll(".msg.assistant .markdown-content p")).find(p => p.textContent === "First paragraph.")!;
    expect(first).toBeTruthy();
    message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: " paragraph grows" } });
    await paint();
    const paragraphs = Array.from(container.querySelectorAll(".msg.assistant .markdown-content p"));
    expect(paragraphs[0]).toBe(first);
    expect(paragraphs.map(p => p.textContent)).toEqual(["First paragraph.", "Second paragraph grows"]);
  });

  it("does not redraw the active transcript for background token deltas", async () => {
    initial();
    message({ type: "loadConversation", activeId: "B", turns: [{ role: "user", text: "Visible chat" }], running: false });
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    measure.mockClear();
    for (let i = 0; i < 25; i++) message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: " background" } });
    await paint();
    expect(measure).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("background");
  });

  it("never sends turn snapshots back to the host (the host owns transcripts)", () => {
    initial();
    message({ type: "loadConversation", activeId: "B", turns: [{ role: "user", text: "Visible chat" }], running: false });
    vi.mocked(vscode.postMessage).mockClear();
    act(() => window.dispatchEvent(new Event("pagehide")));
    message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: "partial" } });
    message({ type: "agentEvent", convId: "A", event: { type: "error", message: "boom" } });
    message({ type: "agentEvent", convId: "A", event: { type: "run-status", status: "finished" } });
    act(() => window.dispatchEvent(new Event("pagehide")));
    expect(vi.mocked(vscode.postMessage).mock.calls.filter(([msg]) => (msg as any).type === "persistTurns")).toEqual([]);
  });
});

describe("editing model output", () => {
  const transcript = [
    { role: "user", text: "Task A" },
    { role: "assistant", blocks: [{ kind: "thinking", text: "Plan the change", startedAt: 1, endedAt: 2 }, { kind: "tool", callId: "t1", name: "Read", input: { path: "a.ts" }, status: "completed", result: "file" }, { kind: "text", text: "Original answer" }], startedAt: 1, endedAt: 3 },
  ];
  const open = (allow: boolean, running = false) => {
    initial({ turns: transcript, runningConvIds: running ? ["A"] : [] });
    message({ type: "conversations", list: [{ id: "A", title: "A", updatedAt: 1, allowModelOutputEdits: allow }], activeId: "A", runningConvIds: running ? ["A"] : [] });
  };
  const editButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".output-edit-action")];
  const expandWork = () => act(() => container.querySelector<HTMLButtonElement>("button.working-head")!.click());

  it("shows no edit affordance until the conversation opts in, and toggles from the menu", () => {
    open(false);
    expect(editButtons()).toHaveLength(0);
    act(() => container.querySelector<HTMLButtonElement>('button[title="More"]')!.click());
    const toggle = [...container.querySelectorAll<HTMLButtonElement>(".more-menu button")].find(button => button.textContent?.includes("Allow editing model output"))!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    vi.mocked(vscode.postMessage).mockClear();
    act(() => toggle.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "setModelOutputEditing", convId: "A", enabled: true });
    // Text and thinking are editable; tool calls are not.
    expandWork();
    expect(editButtons().map(button => button.getAttribute("aria-label")).sort()).toEqual(["Edit response text", "Edit thinking"]);
    act(() => container.querySelector<HTMLButtonElement>('button[title="More"]')!.click());
    const checked = [...container.querySelectorAll<HTMLButtonElement>(".more-menu button")].find(button => button.textContent?.includes("Allow editing model output"))!;
    expect(checked.getAttribute("aria-checked")).toBe("true");
  });

  it("saves with Ctrl+Enter, cancels with Escape, and sends the edit to the host", () => {
    open(true);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Edit response text"]')!.click());
    let field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit response text"]')!;
    expect(field.value).toBe("Original answer");
    act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent).toContain("Original answer");

    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Edit response text"]')!.click());
    field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit response text"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    act(() => { setValue.call(field, "Edited answer"); field.dispatchEvent(new Event("input", { bubbles: true })); });
    vi.mocked(vscode.postMessage).mockClear();
    act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "editModelOutput", convId: "A", turnIndex: 1, blockIndex: 2, kind: "text", previousText: "Original answer", text: "Edited answer" });
    expect(container.textContent).toContain("Edited answer");
    expect(container.querySelector("textarea")).toBeNull();
  });

  it("edits thinking blocks and disables editing while the conversation runs", () => {
    open(true);
    expandWork();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Edit thinking"]')!.click());
    const field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit thinking"]')!;
    expect(field.value).toBe("Plan the change");
    message({ type: "runStarted", convId: "A", turns: transcript });
    expect(container.querySelector("textarea")).toBeNull();
    expect(editButtons().length).toBeGreaterThan(0);
    expect(editButtons().every(button => button.disabled)).toBe(true);
  });

  it("places each edit button inside its own block, not over the content", () => {
    open(true);
    expandWork();
    const thinking = container.querySelector<HTMLButtonElement>('[aria-label="Edit thinking"]')!;
    expect(thinking.closest(".thinking-head")).not.toBeNull();
    // Opening the editor must not also toggle the thinking card.
    const card = thinking.closest(".thinking-card")!;
    const wasOpen = card.classList.contains("open");
    act(() => thinking.click());
    expect(container.querySelector('textarea[aria-label="Edit thinking"]')).not.toBeNull();
    expect(container.querySelector(".thinking-card")?.classList.contains("open") ?? wasOpen).toBe(wasOpen);
    const text = container.querySelector<HTMLButtonElement>('[aria-label="Edit response text"]')!;
    expect(text.parentElement?.classList.contains("editable-text")).toBe(true);
  });

  it("lets the user edit their own steering update without the model-output opt-in", () => {
    const steered = [
      { role: "user", text: "Task A" },
      { role: "assistant", blocks: [{ kind: "text", text: "Working" }, { kind: "steering", text: "Keep tabs", at: 2 }, { kind: "text", text: "Done" }], startedAt: 1, endedAt: 3 },
    ];
    initial({ turns: steered, runningConvIds: [] });
    message({ type: "conversations", list: [{ id: "A", title: "A", updatedAt: 1, allowModelOutputEdits: false }], activeId: "A", runningConvIds: [] });
    expandWork();
    // Model output stays locked; the user's own update does not.
    expect(editButtons().map(button => button.getAttribute("aria-label"))).toEqual(["Edit your update"]);
    const edit = container.querySelector<HTMLButtonElement>('[aria-label="Edit your update"]')!;
    expect(edit.closest(".steering-note-head")).not.toBeNull();
    act(() => edit.click());
    const field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit your update"]')!;
    expect(field.value).toBe("Keep tabs");
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    act(() => { setValue.call(field, "Use two spaces"); field.dispatchEvent(new Event("input", { bubbles: true })); });
    vi.mocked(vscode.postMessage).mockClear();
    act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "editModelOutput", convId: "A", turnIndex: 1, blockIndex: 1, kind: "steering", previousText: "Keep tabs", text: "Use two spaces" });
    expect(container.querySelector(".steering-note")?.textContent).toContain("Use two spaces");
  });
});

describe("streaming thinking scroll", () => {
  let height: number;
  const show = (text: string, endedAt?: number) => initial({ turns: [
    { role: "user", text: "Task A" },
    { role: "assistant", blocks: [{ kind: "thinking", text, startedAt: 1, endedAt }] },
  ] });
  const body = () => container.querySelector<HTMLDivElement>('.thinking-body')!;
  const toggle = () => act(() => (container.querySelector('.thinking-head') as HTMLElement).click());
  beforeEach(() => {
    height = 600;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('thinking-body') ? height : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('thinking-body') ? 180 : 0;
    });
  });

  it("follows live text, pauses while reading above, and resumes at the bottom", () => {
    show('First reasoning');
    expect(body().scrollTop).toBe(600);
    height = 800;
    show('First reasoning with more content');
    expect(body().scrollTop).toBe(800);
    act(() => { body().scrollTop = 100; body().dispatchEvent(new Event('scroll')); });
    height = 1000;
    show('First reasoning with even more content');
    expect(body().scrollTop).toBe(100);
    act(() => { body().scrollTop = 820; body().dispatchEvent(new Event('scroll')); });
    height = 1200;
    show('First reasoning continued');
    expect(body().scrollTop).toBe(1200);
  });

  it("reopens live thinking at its latest text without scrolling completed thinking", () => {
    show('Live reasoning');
    toggle();
    expect(body()).toBeNull();
    height = 900;
    show('Live reasoning continued while collapsed');
    expect(body()).toBeNull();
    toggle();
    expect(body().scrollTop).toBe(900);
    show('Completed reasoning', 2000);
    toggle();
    expect(body().scrollTop).toBe(0);
    height = 1100;
    show('Completed reasoning updated', 2000);
    expect(body().scrollTop).toBe(0);
  });
});

it("opens a sent image preview without entering edit mode and closes it when switching chats", () => {
  initial({ runningConvIds: [], turns: [{ role: "user", text: "Check this image", attachments: [
    { id: "image", name: "diagram.png", mime: "image/png", kind: "image", data: "data:image/png;base64,a" },
    { id: "file", name: "notes.txt", mime: "text/plain", kind: "text", data: "Notes" },
  ] }] });
  const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Preview image diagram.png"]')!;
  vi.mocked(vscode.postMessage).mockClear();
  act(() => { trigger.focus(); trigger.click(); });
  expect(document.querySelector('[role="dialog"][aria-label="Image preview"]')).not.toBeNull();
  expect(container.querySelector(".msg.user .bubble")?.textContent).toContain("Check this image");
  expect(container.querySelectorAll('[data-testid="composer"]')).toHaveLength(1);
  expect(container.querySelectorAll(".image-attachment-trigger")).toHaveLength(1);
  expect(container.querySelector(".msg-attach-file")?.textContent).toContain("notes.txt");
  expect(vscode.postMessage).not.toHaveBeenCalled();
  message({ type: "loadConversation", activeId: "B", turns: [], running: false });
  expect(document.querySelector('[role="dialog"][aria-label="Image preview"]')).toBeNull();
});

describe("composer changed-file review", () => {
  const changes = [
    { path: "src/existing.ts", existedBefore: true, added: 40, removed: 12 },
    { path: "src/new.ts", existedBefore: false, added: 3, removed: 4 },
  ];
  const reviewButton = () => container.querySelector<HTMLElement>('[aria-label="Changed files"]')!;

  it("summarizes all changed files beside queued messages and expands review on demand", () => {
    initial();
    message({ type: "pendingChanges", changes });
    message({ type: "workflowState", goals: {}, queues: { A: [{ id: "next", text: "Check the public API", createdAt: 1, status: "queued" }] } });

    const tray = container.querySelector(".composer-tray")!;
    expect(tray.querySelector(".review-head")?.textContent).toContain("2 files changed");
    expect(tray.querySelector(".review-head .rv-add")?.textContent).toBe("+43");
    expect(tray.querySelector(".review-head .rv-del")?.textContent).toBe("-16");
    expect(tray.querySelector(".queue-item")?.textContent).toContain("Check the public API");
    expect(container.querySelector(".review-list")).toBeNull();
    expect(container.querySelector(".review-head .review-actions")?.textContent).toContain("Undo AllKeep All");
    expect(reviewButton().getAttribute("aria-expanded")).toBe("false");

    vi.mocked(vscode.postMessage).mockClear();
    act(() => reviewButton().click());
    expect(reviewButton().getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll(".review-item")).toHaveLength(2);
    expect(container.querySelectorAll(".review-item .rv-tag")).toHaveLength(1);
    expect(container.querySelector(".review-actions")?.textContent).toContain("Undo All");
    expect(container.querySelector(".review-actions")?.textContent).toContain("Keep All");
    expect(vscode.postMessage).not.toHaveBeenCalled();

    act(() => reviewButton().click());
    expect(container.querySelector(".review-list")).toBeNull();
    expect(container.querySelector(".queue-item")?.textContent).toContain("Check the public API");
  });

  it("keeps file diff, individual decisions and bulk decisions connected to the host", () => {
    initial({ runningConvIds: [] });
    message({ type: "pendingChanges", changes });
    act(() => reviewButton().click());
    vi.mocked(vscode.postMessage).mockClear();

    const rows = container.querySelectorAll<HTMLElement>(".review-item");
    const firstFile = rows[0].querySelector<HTMLButtonElement>("button.rv-file")!;
    expect(firstFile.title).toBe("src/existing.ts");
    act(() => firstFile.click());
    act(() => rows[0].querySelector<HTMLButtonElement>('[title="Undo"]')!.click());
    act(() => rows[1].querySelector<HTMLButtonElement>('[title="Keep"]')!.click());
    const bulk = [...container.querySelectorAll<HTMLButtonElement>(".review-actions button")];
    act(() => bulk.find(button => button.textContent === "Undo All")!.click());
    act(() => bulk.find(button => button.textContent === "Keep All")!.click());

    expect(vi.mocked(vscode.postMessage).mock.calls).toEqual([
      [{ type: "diffChange", path: "src/existing.ts" }],
      [{ type: "rejectChange", path: "src/existing.ts" }],
      [{ type: "acceptChange", path: "src/new.ts" }],
      [{ type: "rejectAllChanges" }],
      [{ type: "acceptAllChanges" }],
    ]);
  });

  it("handles unavailable line counts and removes the summary after the host clears changes", () => {
    initial({ runningConvIds: [] });
    message({ type: "pendingChanges", changes: [{ path: "assets/image.png", existedBefore: true }] });
    expect(container.querySelector(".review-head")?.textContent).toContain("1 file changed");
    expect(container.querySelector(".review-head")?.textContent).not.toMatch(/NaN|undefined/);
    message({ type: "pendingChanges", changes: [] });
    expect(container.querySelector(".review-bar")).toBeNull();
    expect(container.querySelector('[data-testid="composer"]')).not.toBeNull();
  });

  it("toggles from the panel and keyboard while bulk actions do not toggle it", () => {
    initial();
    message({ type: "pendingChanges", changes });
    const header = container.querySelector<HTMLElement>(".review-head")!;
    const buttons = container.querySelectorAll<HTMLButtonElement>(".review-actions button");
    act(() => buttons[0].click());
    act(() => buttons[1].click());
    expect(container.querySelector(".review-list")).toBeNull();
    act(() => header.click());
    expect(reviewButton().getAttribute("aria-expanded")).toBe("true");
    act(() => buttons[0].click());
    expect(reviewButton().getAttribute("aria-expanded")).toBe("true");
    for (const key of ["Enter", " "]) {
      act(() => reviewButton().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    }
    expect(reviewButton().getAttribute("aria-expanded")).toBe("true");
    act(() => header.click());
    expect(reviewButton().getAttribute("aria-expanded")).toBe("false");
  });
});

describe("live conversation activity", () => {
  // Component tests exercise the full transition timing. These tests check the
  // host event wiring with the user's reduced-motion preference applied.
  const start = (extra: any = {}) => initial({
    uiPrefs: { chatTextSize: "default", submitWithCtrlEnter: false, maxTabCount: 0, completionSound: false, perTabDrafts: false, motion: "reduced" },
    ...extra,
  });
  const event = (event: any, convId = "A") => message({ type: "agentEvent", convId, event });
  const paint = () => act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
  const expectActivity = (text: string) => {
    const status = container.querySelector('.phase-row .t-think[role="status"]')!;
    expect(status).not.toBeNull();
    expect(status.getAttribute("aria-label")).toBe(text);
    const copies = status.querySelectorAll<HTMLElement>(".t-think-text");
    expect(copies).toHaveLength(1);
    expect(copies[0].textContent).toBe(text);
    expect(copies[0].dataset.text).toBe(text);
    expect(container.querySelectorAll(".phase-row .t-matrix i")).toHaveLength(16);
  };

  it("connects restored activity, thinking, generated text and tool execution to the supplied status effects", async () => {
    start();
    expectActivity("Working");
    message({ type: "runStarted", convId: "A" });
    expectActivity("Thinking");

    event({ type: "thinking-delta", text: "I should inspect the implementation." });
    await paint();
    expectActivity("Thinking");
    event({ type: "text-delta", text: "I will inspect the relevant file." });
    await paint();
    expectActivity("Generating");

    event({ type: "tool-call-started", callId: "activity-read", name: "Read", input: { path: "src/example.ts" } });
    expectActivity("Reading file");
    event({ type: "tool-call-completed", callId: "activity-read", name: "Read", status: "completed", result: "export const example = true;" });
    expectActivity("Planning next moves");
  });

  it.each(["finished", "cancelled", "error"])("removes the animated status when a run is %s", async status => {
    start();
    event({ type: "thinking-delta", text: "Checking the task." });
    await paint();
    expectActivity("Thinking");

    event({ type: "run-status", status });
    expect(container.querySelector(".phase-row")).toBeNull();
    expect(container.querySelector(".t-think")).toBeNull();
    expect(container.querySelector(".t-matrix")).toBeNull();
    expect(container.querySelector('[data-testid="composer"]')?.getAttribute("data-running")).toBe("false");

    // A late streamed event must not create a fresh activity indicator.
    event({ type: "text-delta", text: "A delayed final fragment." });
    await paint();
    expect(container.querySelector(".phase-row")).toBeNull();
  });

  it("does not show activity in idle history or leak a background conversation's phase", async () => {
    start({ runningConvIds: [] });
    expect(container.querySelector(".phase-row")).toBeNull();
    message({ type: "runStarted", convId: "B", turns: [{ role: "user", text: "Background task" }] });
    event({ type: "thinking-delta", text: "Thinking in another conversation." }, "B");
    await paint();
    expect(container.querySelector(".phase-row")).toBeNull();
    expect(container.querySelector('[data-testid="composer"]')?.getAttribute("data-running")).toBe("false");

    message({ type: "loadConversation", activeId: "B", turns: [{ role: "user", text: "Background task" }], running: true });
    expect(container.querySelector(".phase-row .t-think")).not.toBeNull();
    message({ type: "loadConversation", activeId: "A", turns: [{ role: "user", text: "Task A" }], running: false });
    expect(container.querySelector(".phase-row")).toBeNull();
  });

  it("keeps the host's current phase through unrelated usage updates instead of inventing progress", async () => {
    start();
    event({ type: "shell-notify", message: "Waiting for the running test process" });
    await paint();
    expectActivity("Waiting for the running test process");
    event({ type: "usage", totalTokens: 1200 });
    await paint();
    expectActivity("Waiting for the running test process");
  });
});

describe("conversation message actions", () => {
  const attachments = [{ id: "first-file", name: "src/first.ts", kind: "text", mime: "text/plain", data: "export const first = true;" }];
  const history = [
    { role: "user", text: "First request", attachments },
    { role: "assistant", blocks: [{ kind: "text", text: "First response" }] },
    { role: "user", text: "Second request" },
    { role: "assistant", blocks: [{ kind: "text", text: "Second response" }] },
  ];

  it.each(["Resend message", "Retry response"])("%s uses its own request and attachments, not the latest request", (label) => {
    initial({ turns: history, runningConvIds: [] });
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "sendMessage", convId: "A", text: "First request", attachments, fromIndex: 0, model: "api::model-A", mode: "ask", revertFiles: false });
    expect(container.querySelectorAll(".msg")).toHaveLength(2);
    expect(container.querySelector(".working-head")?.textContent).toBe("Working");
    expect(container.querySelector('[data-testid="composer"]')?.getAttribute("data-running")).toBe("true");
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Resend message"]')?.disabled).toBe(true);
  });

  it("opens the selected message for editing and resends from its original position", () => {
    initial({ turns: history, runningConvIds: [] });
    act(() => container.querySelectorAll<HTMLButtonElement>('[aria-label="Edit message"]')[1].click());
    expect(container.querySelectorAll(".msg.user.editing")).toHaveLength(1);
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>('.msg.user.editing [data-testid="send"]')!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "sendMessage", convId: "A", text: "queued-A", attachments: undefined, fromIndex: 2, model: "api::model-A", mode: "ask", revertFiles: false });
  });

  it("keeps an in-progress edit open when clicking elsewhere and closes it only via Cancel", () => {
    initial({ turns: history, runningConvIds: [] });
    act(() => container.querySelectorAll<HTMLButtonElement>('[aria-label="Edit message"]')[1].click());
    const outside = container.querySelector<HTMLElement>(".msg.user:not(.editing) .bubble")!;
    act(() => {
      outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelectorAll(".msg.user.editing")).toHaveLength(1);
    act(() => container.querySelector<HTMLButtonElement>('.msg.user.editing [data-testid="cancel-edit"]')!.click());
    expect(container.querySelector(".msg.user.editing")).toBeNull();
  });

  it("keeps file-change confirmation before retrying a response", () => {
    initial({ turns: history, runningConvIds: [] });
    message({ type: "pendingChanges", changes: [{ path: "src/first.ts", type: "modified", additions: 2, deletions: 1 }] });
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Retry response"]')!.click());
    expect(container.querySelector(".modal-title")?.textContent).toBe("Revert file changes?");
    expect(vscode.postMessage).not.toHaveBeenCalled();
    act(() => container.querySelector<HTMLButtonElement>('.modal-actions .btn-primary')!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "sendMessage", text: "First request", fromIndex: 0, revertFiles: true }));
  });

  it("only offers to revert files changed since the chosen message", () => {
    initial({ turns: history, runningConvIds: [] });
    message({ type: "pendingChanges", changes: [
      { path: "src/early.ts", type: "modified", existedBefore: true, lastTurn: 1 },
      { path: "src/late.ts", type: "modified", existedBefore: true, lastTurn: 2 },
    ] });
    vi.mocked(vscode.postMessage).mockClear();
    // History: [0]=user, [1]=assistant, [2]=user, [3]=assistant. Retrying the
    // last response resends turn 2; only src/late.ts was changed since then.
    const retries = container.querySelectorAll<HTMLButtonElement>('[aria-label="Retry response"]');
    act(() => retries[retries.length - 1].click());
    expect(container.querySelector(".modal-body")?.textContent).toContain("1 file was changed since that message");
    act(() => container.querySelector<HTMLButtonElement>(".modal-actions .btn-ghost")!.click());

    message({ type: "pendingChanges", changes: [{ path: "src/early.ts", type: "modified", existedBefore: true, lastTurn: 1 }] });
    act(() => retries[retries.length - 1].click());
    expect(container.querySelector(".modal-title")).toBeNull();
    expect(vscode.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "sendMessage", fromIndex: 2, revertFiles: false }));
  });

  describe("messages from an earlier conversation in the chain", () => {
    const previous = [{ id: "OLD", title: "Old chat", turns: history }];
    const current = [{ role: "user" as const, text: "Checkpoint", continuation: { from: "OLD", title: "Old chat", reason: "quota-guard" as const } }];
    const posted = (type: string) => vi.mocked(vscode.postMessage).mock.calls.map(([m]) => m as any).filter((m) => m.type === type);

    it("asks before resending, shows the input-token estimate, then sends through the old conversation", () => {
      initial({ turns: current, previous, runningConvIds: [] });
      vi.mocked(vscode.postMessage).mockClear();
      act(() => container.querySelectorAll<HTMLButtonElement>('.previous-transcript [aria-label="Resend message"]')[0].click());
      expect(container.querySelector(".modal-title")?.textContent).toBe("This is an old conversation");
      const [request] = posted("estimateResend");
      expect(request).toMatchObject({ convId: "OLD", index: 0, text: "First request" });
      expect(container.querySelector<HTMLButtonElement>(".modal-actions .btn-primary")!.disabled).toBe(true);
      message({ type: "resendEstimate", requestId: request.requestId, tokens: 123456, cacheWarm: false, changes: 0 });
      expect(container.querySelector(".resend-estimate")?.textContent).toContain("123,456");
      expect(posted("editPrevious")).toHaveLength(0);
      act(() => container.querySelector<HTMLButtonElement>(".modal-actions .btn-primary")!.click());
      expect(posted("editPrevious")).toEqual([expect.objectContaining({ fromConvId: "A", convId: "OLD", fromIndex: 0, text: "First request", revertFiles: false })]);
    });

    it("edits in place and confirms only when the edit is sent", () => {
      initial({ turns: current, previous, runningConvIds: [] });
      act(() => container.querySelectorAll<HTMLButtonElement>('.previous-transcript [aria-label="Edit message"]')[0].click());
      expect(container.querySelectorAll(".previous-transcript .msg.user.editing")).toHaveLength(1);
      expect(container.querySelector(".modal-title")).toBeNull();
    });

    it("reverts after confirmation without showing a token estimate", () => {
      initial({ turns: current, previous, runningConvIds: [] });
      vi.mocked(vscode.postMessage).mockClear();
      act(() => container.querySelectorAll<HTMLButtonElement>('.previous-transcript [aria-label="Revert to this message"]')[1].click());
      expect(container.querySelector(".modal-title")?.textContent).toBe("Revert to an old conversation?");
      expect(container.querySelector(".resend-estimate")).toBeNull();
      act(() => container.querySelector<HTMLButtonElement>(".modal-actions .btn-primary")!.click());
      expect(posted("editPrevious")).toEqual([expect.objectContaining({ convId: "OLD", fromIndex: 2, restore: true })]);
    });
  });

  it("restores an earlier message as a draft without starting another run", () => {
    initial({ turns: history, runningConvIds: [] });
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelectorAll<HTMLButtonElement>('[aria-label="Revert to this message"]')[1].click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "revertToMessage", index: 2, revertFiles: false });
    expect(container.querySelectorAll(".msg")).toHaveLength(2);
    expect(vi.mocked(vscode.postMessage).mock.calls.some(([m]) => (m as any).type === "sendMessage")).toBe(false);
  });

  it.each(["Retry response", "Revert to this message"])("disables %s confirmation if another run starts while it is open", (label) => {
    initial({ turns: history, runningConvIds: [] });
    message({ type: "pendingChanges", changes: [{ path: "src/first.ts", type: "modified", additions: 2, deletions: 1 }] });
    act(() => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
    message({ type: "runStarted", convId: "A" });
    vi.mocked(vscode.postMessage).mockClear();
    const confirm = container.querySelector<HTMLButtonElement>('.modal-actions .btn-primary')!;
    expect(confirm.disabled).toBe(true);
    act(() => confirm.click());
    expect(container.querySelectorAll(".msg")).toHaveLength(4);
    expect(vscode.postMessage).not.toHaveBeenCalled();
  });

  it("allows copying while preventing edits, resend, retry and revert during a run", () => {
    initial({ turns: history });
    vi.mocked(vscode.postMessage).mockClear();
    for (const label of ["Edit message", "Resend message", "Retry response", "Revert to this message"]) {
      const button = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
      expect(button.disabled).toBe(true);
      act(() => button.click());
    }
    act(() => container.querySelector<HTMLElement>('.msg.user .bubble')!.click());
    expect(container.querySelector(".msg.user.editing")).toBeNull();
    expect([...container.querySelectorAll<HTMLButtonElement>('[aria-label="Copy message"]')].every(button => !button.disabled)).toBe(true);
    expect(vscode.postMessage).not.toHaveBeenCalled();
  });

  it("offers copy without retry for an assistant message that has no preceding request", () => {
    initial({ turns: [{ role: "assistant", blocks: [{ kind: "text", text: "Welcome" }] }], runningConvIds: [] });
    expect(container.querySelector('[aria-label="Copy message"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Retry response"]')).toBeNull();
  });

  it.each(['.msg.user .bubble', '.message-actions [aria-label="Copy message"]'])("stops following streamed output when PageUp is pressed on %s", (selector) => {
    initial({ turns: history });
    const target = container.querySelector<HTMLElement>(selector)!;
    act(() => {
      target.focus();
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
    });
    expect(container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();
    message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: " More response text." } });
    expect(container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();
  });
});

describe("production chat application lifecycle", () => {
  it("sends queue intents immediately to the host with their original destination and settings", async () => {
    initial();
    act(() => (container.querySelector('[data-testid="send"]') as HTMLButtonElement).click());
    message({ type: "loadConversation", activeId: "B", turns: [{ role: "user", text: "Task B" }], running: false });
    message({ type: "modelSelected", model: "api::model-B" });
    act(() => (container.querySelector('[data-testid="agent"]') as HTMLButtonElement).click());
    message({ type: "agentEvent", convId: "A", event: { type: "run-status", status: "finished" } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    const sends = vi.mocked(vscode.postMessage).mock.calls.map(([m]) => m as { type: string }).filter((m) => m.type === "sendMessage");
    expect(sends).toEqual([{ type: "sendMessage", convId: "A", text: "queued-A", attachments: undefined, model: "api::model-A", mode: "ask", requestId: expect.any(String) }]);
    expect(container.querySelector(".chat-list")?.textContent ?? container.textContent).not.toContain("queued-A");
  });

  it("keeps a live question answerable when the webview restores a host snapshot", () => {
    initial({ turns: [{ role: "user", text: "Ask me" }, { role: "assistant", blocks: [{ kind: "tool", name: "AskQuestion", callId: "q", status: "running", input: { questions: [{ question: "Choose", options: ["Yes", "No"] }] } }] }] });
    expect(container.querySelectorAll(".qc-option").length).toBeGreaterThanOrEqual(2);
    expect(container.querySelector(".question-card.done")).toBeNull();
  });

  it("restores completed answers from the host after a reload", () => {
    initial({ runningConvIds: [], turns: [{ role: "assistant", blocks: [{ kind: "tool", name: "AskQuestion", callId: "q", status: "completed", input: { questions: [{ question: "Branch" }] }, answers: { "0": ["Keep main"] } }] }] });
    act(() => container.querySelector<HTMLButtonElement>("button.working-head")!.click());
    expect(container.querySelector(".qc-a")?.textContent).toBe("Keep main");
  });

  it("restores host-owned queued requests without submitting or replaying them", () => {
    initial({ runningConvIds: [], workspaceState: { openTabs: ["A"], drafts: { A: { text: "Saved draft", attachments: [] } } } });
    message({ type: "workflowState", goals: {}, queues: { A: [{ id: "unknown", text: "Publish package", createdAt: 1, status: "interrupted", error: "Restarted" }] } });
    expect(container.querySelector(".queue-bar")?.textContent).toContain("Interrupted: Publish package");
    expect(vi.mocked(vscode.postMessage).mock.calls.some(([m]) => (m as any).type === "sendMessage")).toBe(false);
    act(() => (container.querySelector('.queue-actions button') as HTMLButtonElement).click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "queueAction", convId: "A", id: "unknown", action: "run" });
  });

  it("steers the active conversation with the chosen queued message without cancelling or resubmitting", () => {
    initial();
    message({ type: "workflowState", goals: {}, queues: {
      A: [{ id: "first-A", text: "Keep the API compatible", createdAt: 1, status: "queued" }, { id: "second-A", text: "Use the shared helper", createdAt: 2, status: "queued" }],
      B: [{ id: "first-B", text: "Keep the UI compact", createdAt: 3, status: "queued" }],
    } });
    vi.mocked(vscode.postMessage).mockClear();
    const steerButtons = container.querySelectorAll<HTMLButtonElement>('[aria-label="Steer current run with queued message"]');
    expect(steerButtons).toHaveLength(2);
    expect(steerButtons[1].textContent).toBe("Steer");
    act(() => steerButtons[1].click());
    expect(vi.mocked(vscode.postMessage).mock.calls).toEqual([[{ type: "queueAction", convId: "A", id: "second-A", action: "steer" }]]);
    expect(container.querySelectorAll(".queue-item")).toHaveLength(2);

    message({ type: "loadConversation", activeId: "B", turns: [{ role: "user", text: "Task B" }], running: true });
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Steer current run with queued message"]')!.click());
    expect(vi.mocked(vscode.postMessage).mock.calls).toEqual([[{ type: "queueAction", convId: "B", id: "first-B", action: "steer" }]]);
  });

  it("shows a new message immediately when only a finished request is awaiting cleanup", () => {
    initial({ runningConvIds: [] });
    message({ type: "workflowState", goals: {}, queues: { A: [{ id: "finished", text: "Task A", status: "running", createdAt: 1 }] } });
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="send"]')!.click());
    expect([...container.querySelectorAll(".msg.user")].pop()?.textContent).toContain("queued-A");
    expect(container.querySelector(".queue-item")).toBeNull();
  });

  it("keeps steering visible and busy until the matching message enters the conversation", () => {
    initial();
    const first = { id: "first", text: "Same instructions", createdAt: 1, status: "queued" };
    const second = { ...first, id: "second", createdAt: 2 };
    message({ type: "workflowState", goals: {}, queues: { A: [first, second] } });
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Steer current run with queued message"]')!.click());
    expect(container.querySelectorAll(".queue-item")).toHaveLength(2);
    expect(container.querySelector('.queue-item[aria-busy="true"] .spinner')).not.toBeNull();
    message({ type: "workflowState", goals: {}, queues: { A: [second] }, steeringQueues: { A: [first] } });
    message({ type: "queueSteeringResult", convId: "A", requestId: "first", accepted: true });
    expect(container.querySelectorAll(".queue-item")[0].getAttribute("aria-busy")).toBe("true");
    message({ type: "agentEvent", convId: "A", event: { type: "user-steering", text: first.text, requestId: "first" } });
    expect(container.querySelectorAll(".queue-item")).toHaveLength(1);
    expect(container.querySelector('.queue-item[aria-busy="true"]')).toBeNull();
    expect([...container.querySelectorAll(".steering-note")].pop()?.textContent).toContain(first.text);
  });

  it("restores steering controls after rejection and restores in-flight steering after reconnect", () => {
    initial();
    const item = { id: "pending", text: "Keep the API", status: "queued", createdAt: 1 };
    message({ type: "workflowState", goals: {}, queues: { A: [item] } });
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Steer current run with queued message"]')!.click());
    message({ type: "queueSteeringResult", convId: "A", requestId: item.id, accepted: false });
    expect(container.querySelector('.queue-item[aria-busy="true"]')).toBeNull();
    expect(container.querySelector('[aria-label="Steer current run with queued message"]')).not.toBeNull();
    message({ type: "workflowState", goals: {}, queues: { A: [] }, steeringQueues: { A: [item] } });
    expect(container.querySelector('.queue-item[aria-busy="true"]')?.textContent).toContain(item.text);
    message({ type: "workflowState", goals: {}, queues: { A: [item] }, steeringQueues: { A: [] } });
    expect(container.querySelector('.queue-item[aria-busy="true"]')).toBeNull();
  });

  it("keeps Send now as a separate interrupt action alongside Steer", () => {
    initial();
    message({ type: "workflowState", goals: {}, queues: { A: [{ id: "next", text: "Change direction", createdAt: 1, status: "queued" }] } });
    expect(container.querySelector('[aria-label="Steer current run with queued message"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Send queued request now"]')).toBeNull();
    const sendNow = queuedMenu().querySelector<HTMLButtonElement>('[aria-label="Send queued request now"]')!;
    expect(sendNow.textContent).toBe("Send now");
    vi.mocked(vscode.postMessage).mockClear();
    act(() => sendNow.click());
    expect(vi.mocked(vscode.postMessage).mock.calls).toEqual([[{ type: "queueAction", convId: "A", id: "next", action: "run" }]]);
  });

  it.each([
    ["Edit message", "edit"],
    ["Move earlier", "up"],
  ])("routes the queued message's %s menu action to its original host request", (label, action) => {
    initial();
    message({ type: "workflowState", goals: {}, queues: { A: [
      { id: "first", text: "First follow-up", createdAt: 1, status: "queued" },
      { id: "second", text: "Second follow-up", createdAt: 2, status: "queued" },
    ] } });
    const menu = queuedMenu(1);
    const command = [...menu.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label)!;
    expect(command.disabled).toBe(false);
    vi.mocked(vscode.postMessage).mockClear();
    act(() => command.click());
    expect(vi.mocked(vscode.postMessage).mock.calls).toEqual([[{ type: "queueAction", convId: "A", id: "second", action }]]);
  });

  it("removes a queued message directly without starting or steering a run", () => {
    initial();
    message({ type: "workflowState", goals: {}, queues: { A: [{ id: "remove-me", text: "Unneeded follow-up", createdAt: 1, status: "queued" }] } });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Remove queued message"]')!.click());
    expect(vi.mocked(vscode.postMessage).mock.calls).toEqual([[{ type: "queueAction", convId: "A", id: "remove-me", action: "remove" }]]);
  });

  it("renders consumed steering inside the running response without starting a new turn", async () => {
    initial();
    message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: "I am checking the current implementation." } });
    message({ type: "agentEvent", convId: "A", event: { type: "tool-call-started", callId: "check-before-steer", name: "Shell", input: { command: "npm test" } } });
    message({ type: "agentEvent", convId: "A", event: { type: "tool-call-completed", callId: "check-before-steer", name: "Shell", status: "completed", result: "All tests passed" } });
    const previousAssistant = container.querySelector(".msg.assistant")!;
    const previousContent = previousAssistant.textContent;
    expect(previousContent).toContain("I am checking the current implementation.");
    expect(previousContent).toContain("npm test");

    vi.mocked(vscode.postMessage).mockClear();
    message({ type: "agentEvent", convId: "A", event: { type: "user-steering", text: "Keep the existing keyboard shortcuts." } });
    message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: "I will preserve those shortcuts as I update the component." } });
    await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });

    // One user request, one running response: the update joins the work in
    // progress instead of closing it and opening a new message group.
    const renderedTurns = [...container.querySelectorAll(".msg")];
    expect(renderedTurns.map(turn => turn.classList.contains("user") ? "user" : "assistant")).toEqual(["user", "assistant"]);
    expect(renderedTurns[1]).toBe(previousAssistant);
    expect(renderedTurns[1].querySelector(".working-head")?.textContent ?? "").not.toContain("Worked");
    const content = renderedTurns[1].textContent ?? "";
    expect(content).toContain("I am checking the current implementation.");
    expect(content).toContain("npm test");
    const note = renderedTurns[1].querySelector(".steering-note")!;
    expect(note.textContent).toContain("Keep the existing keyboard shortcuts.");
    expect(content.indexOf("npm test")).toBeLessThan(content.indexOf("Keep the existing keyboard shortcuts."));
    expect(content.indexOf("Keep the existing keyboard shortcuts.")).toBeLessThan(content.indexOf("I will preserve those shortcuts as I update the component."));
    expect(container.querySelector('[data-testid="composer"]')?.getAttribute("data-running")).toBe("true");
    expect(vi.mocked(vscode.postMessage).mock.calls.filter(([m]) => (m as any).type !== "persistTurns")).toEqual([]);
  });

  it("disables Steer for attachments and retains Send now", () => {
    initial();
    message({ type: "workflowState", goals: {}, queues: { A: [{ id: "with-file", text: "Use this file", attachments: [{ type: "file", path: "src/a.ts" }], createdAt: 1, status: "queued" }] } });
    const steer = container.querySelector<HTMLButtonElement>('[aria-label="Steer current run with queued message"]')!;
    expect(steer.disabled).toBe(true);
    expect(steer.title).toContain("Send now");
    expect(steer.title).toContain("attachments");
    expect(queuedMenu().querySelector<HTMLButtonElement>('[aria-label="Send queued request now"]')!.disabled).toBe(false);
    vi.mocked(vscode.postMessage).mockClear();
    act(() => steer.click());
    expect(vscode.postMessage).not.toHaveBeenCalled();
  });

  it.each(["interrupted", "failed"])("keeps %s recovery separate from steering", (status) => {
    initial();
    message({ type: "workflowState", goals: {}, queues: { A: [{ id: "recovery", text: "Reconcile existing work", createdAt: 1, status }] } });
    expect(container.querySelector('[aria-label="Steer current run with queued message"]')).toBeNull();
    const resume = container.querySelector<HTMLButtonElement>('[aria-label="Resume interrupted request"]')!;
    expect(resume.title).toBe("Resume and reconcile completed work");
    vi.mocked(vscode.postMessage).mockClear();
    act(() => resume.click());
    expect(vi.mocked(vscode.postMessage).mock.calls).toEqual([[{ type: "queueAction", convId: "A", id: "recovery", action: "run" }]]);
  });

  it("does not offer Steer when the active conversation is not running", () => {
    initial({ runningConvIds: ["B"] });
    message({ type: "workflowState", goals: {}, queues: { A: [{ id: "next", text: "Continue later", createdAt: 1, status: "queued" }] } });
    expect(container.querySelector('[aria-label="Steer current run with queued message"]')).toBeNull();
    expect(container.querySelector('[aria-label="Send queued request now"]')).not.toBeNull();
  });

  it("renders verification evidence from a restored conversation", () => {
    initial({ runningConvIds: [], turns: [{ role: "assistant", blocks: [{ kind: "verification", summary: { status: "untested", revision: 2, changedPaths: ["src/a.ts"], checks: [{ command: "pnpm test", revision: 1, status: "completed", exitCode: 0, at: 1 }] } }] }] });
    expect(container.querySelector(".verification-card")?.textContent).toContain("Not verified");
    expect(container.querySelector(".verification-card")?.textContent).toContain("before later edits");
  });

  it("hides an empty verification snapshot when an ordinary reply finishes", () => {
    initial();
    message({ type: "agentEvent", convId: "A", event: { type: "text-delta", text: "Hello! How can I help?" } });
    message({ type: "agentEvent", convId: "A", event: { type: "verification", summary: { status: "untested", revision: 0, changedPaths: [], checks: [] } } });
    message({ type: "agentEvent", convId: "A", event: { type: "run-status", status: "finished" } });
    expect(container.querySelector(".verification-card")).toBeNull();
    expect(container.textContent).toContain("Hello! How can I help?");
  });

  it("hides empty verification cards already saved in conversation history", () => {
    initial({ runningConvIds: [], turns: [{ role: "assistant", blocks: [{ kind: "text", text: "Hello!" }, { kind: "verification", summary: { status: "untested", revision: 0, changedPaths: [], checks: [] } }] }] });
    expect(container.querySelector(".verification-card")).toBeNull();
    expect(container.textContent).toContain("Hello!");
  });

  it("keeps the verification reminder when files were changed without checks", () => {
    initial({ runningConvIds: [], turns: [{ role: "assistant", blocks: [{ kind: "verification", summary: { status: "untested", revision: 1, changedPaths: ["src/a.ts"], checks: [] } }] }] });
    expect(container.querySelector(".verification-card")?.textContent).toContain("Not verified");
    expect(container.querySelector(".verification-card")?.textContent).toContain("1 changed file");
  });

  it.each([
    ["checks-passed", "completed", 0, "Checks passed"],
    ["checks-failed", "failed", 1, "Checks failed"],
    ["untested", "running", undefined, "Not verified"],
  ])("keeps %s evidence even when no files were changed", (status, checkStatus, exitCode, label) => {
    initial({ runningConvIds: [], turns: [{ role: "assistant", blocks: [{ kind: "verification", summary: { status, revision: 0, changedPaths: [], checks: [{ command: "pnpm test", revision: 0, status: checkStatus, exitCode, at: 1 }] } }] }] });
    expect(container.querySelector(".verification-card")?.textContent).toContain(label);
    expect(container.querySelector(".verification-card")?.textContent).toContain("pnpm test");
  });

  it("renders a live countdown timer and Resume now button on 429 quota retry and posts resumeQuotaWait", () => {
    vi.useFakeTimers();
    const now = new Date(2026, 10, 1, 12, 40, 9, 0).getTime();
    vi.setSystemTime(now);
    const resumeAt = new Date(2026, 10, 1, 13, 59, 59, 0).getTime(); // 1h 19m 50s later
    initial();
    message({
      type: "agentEvent",
      convId: "A",
      event: {
        type: "retry",
        attempt: 1,
        max: 5,
        delayMs: resumeAt - now,
        resumeAt,
        error: "claude-code 429: Rate limit exceeded",
      },
    });
    const card = container.querySelector(".error-card.retrying")!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("1h 19m 50s");

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(card.textContent).toContain("1h 19m 40s");

    const resumeBtn = Array.from(card.querySelectorAll("button")).find((b) => b.textContent?.includes("Resume now"))!;
    expect(resumeBtn).toBeDefined();
    vi.mocked(vscode.postMessage).mockClear();
    act(() => {
      resumeBtn.click();
    });
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resumeQuotaWait" });
    vi.useRealTimers();
  });

  it("offers Resume on the failure that ended the last turn, and only there", () => {
    const error = () => ({ kind: "error", message: "Provider stream stalled before completion." });
    initial({ runningConvIds: [], turns: [
      { role: "user", text: "First" }, { role: "assistant", blocks: [error()] },
      { role: "user", text: "Second" }, { role: "assistant", blocks: [error(), { kind: "text", text: "Recovered" }, error()] },
    ] });
    const buttons = container.querySelectorAll<HTMLButtonElement>(".error-resume-btn");
    expect(container.querySelectorAll(".error-card").length).toBeGreaterThan(1);
    expect(buttons).toHaveLength(1);
    vi.mocked(vscode.postMessage).mockClear();
    act(() => buttons[0].click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resumeCheckpoint" });
    expect(buttons[0].disabled).toBe(true);
  });

  it("hides Resume on a failure while the conversation is running", () => {
    initial({ runningConvIds: ["A"], turns: [{ role: "user", text: "First" }, { role: "assistant", blocks: [{ kind: "error", message: "stalled" }] }] });
    expect(container.querySelector(".error-card")).not.toBeNull();
    expect(container.querySelector(".error-resume-btn")).toBeNull();
  });

  it("lets the user pick a replacement model on a 429 quota wait card and sends it with resumeQuotaWait", () => {
    const resumeAt = Date.now() + 90_000;
    initial({
      activeId: "A",
      selectedModel: "__oauth__:claude-code::claude-opus-5-5",
    });
    message({
      type: "modelsFetched",
      models: ["__oauth__:claude-code::claude-opus-5-5", "__oauth__:antigravity::gemini-4-argon-high"],
      modelList: [
        { id: "__oauth__:claude-code::claude-opus-5-5", name: "Claude Opus 5.5", kind: "claude-code", providerName: "Claude Code", options: [] },
        { id: "__oauth__:antigravity::gemini-4-argon-high", name: "Gemini 4 Argon (High)", kind: "antigravity", providerName: "Google Antigravity", options: [] },
      ],
    });
    message({
      type: "agentEvent",
      convId: "A",
      event: {
        type: "retry",
        attempt: 1,
        max: 4,
        delayMs: 90_000,
        resumeAt,
        error: "HTTP 429 Too Many Requests: quota reset at 1:59:59 PM",
      },
    });
    const modelTrigger = container.querySelector<HTMLElement>(".quota-wait .model-select")!;
    expect(modelTrigger).not.toBeNull();
    act(() => modelTrigger.click());
    const geminiItem = Array.from(document.body.querySelectorAll<HTMLElement>(".model-picker .model-item")).find(
      (el) => el.textContent?.includes("Gemini 4 Argon (High)"),
    )!;
    expect(geminiItem).not.toBeUndefined();
    act(() => geminiItem.click());

    const resumeBtn = container.querySelector<HTMLButtonElement>(".quota-resume-btn")!;
    vi.mocked(vscode.postMessage).mockClear();
    act(() => resumeBtn.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({
      type: "resumeQuotaWait",
      model: "__oauth__:antigravity::gemini-4-argon-high",
    });
  });

  it("lets the user pick which Claude account (or Auto) a 429 quota wait resumes on", () => {
    initial({
      activeId: "A",
      selectedModel: "__oauth__:claude-code::claude-opus-5-5",
      oauthAccountId: "claude-code:work",
      oauthAccounts: [
        { id: "claude-code:work", kind: "claude-code", label: "work@example.com" },
        { id: "claude-code:personal", kind: "claude-code", label: "personal@example.com" },
        { id: "claude-code:spare", kind: "claude-code", label: "spare@example.com" },
      ],
    });
    message({ type: "agentEvent", convId: "A", event: { type: "retry", attempt: 1, max: 4, delayMs: 90_000, resumeAt: Date.now() + 90_000, error: "HTTP 429 Too Many Requests" } });
    const accountTrigger = () => container.querySelector<HTMLElement>(".quota-wait .resume-account-select")!;
    expect(accountTrigger().getAttribute("aria-label")).toBe("Account to resume with: work@example.com");

    // Resuming without touching the picker keeps the chat's account.
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>(".quota-resume-btn")!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resumeQuotaWait" });

    message({ type: "agentEvent", convId: "A", event: { type: "retry", attempt: 2, max: 4, delayMs: 90_000, resumeAt: Date.now() + 90_000, error: "HTTP 429 Too Many Requests" } });
    act(() => accountTrigger().click());
    const picker = document.querySelector('[role="dialog"][aria-label="Account to resume with"]')!;
    expect([...picker.querySelectorAll(".model-item-name")].map((n) => n.textContent)).toEqual(["Auto", "work@example.com", "personal@example.com", "spare@example.com"]);
    act(() => picker.querySelector<HTMLElement>('[aria-label="Use spare@example.com"]')!.click());
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>(".quota-resume-btn")!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resumeQuotaWait", account: "claude-code:spare" });

    message({ type: "agentEvent", convId: "A", event: { type: "retry", attempt: 3, max: 4, delayMs: 90_000, resumeAt: Date.now() + 90_000, error: "HTTP 429 Too Many Requests" } });
    act(() => accountTrigger().click());
    act(() => document.querySelector<HTMLElement>('[aria-label="Use Auto"]')!.click());
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>(".quota-resume-btn")!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resumeQuotaWait", account: "" });
  });

  it("lets the user pick the account a subagent resumes on, both mid-429 and from checkpoint", () => {
    const accounts = [
      { id: "claude-code:work", kind: "claude-code", label: "work@example.com" },
      { id: "claude-code:spare", kind: "claude-code", label: "spare@example.com" },
    ];
    const task = (extra: any) => ({ kind: "tool", callId: "task-1", name: "Task", status: "running", input: { prompt: "Review it", model: "claude-opus-5-5" }, subBlocks: [], ...extra });
    initial({
      activeId: "A",
      selectedModel: "__oauth__:claude-code::claude-opus-5-5",
      oauthAccountId: "claude-code:work",
      oauthAccounts: accounts,
      turns: [{ role: "user", text: "Go" }, { role: "assistant", blocks: [task({
        subStatus: "running",
        subBlocks: [{ kind: "error", message: "HTTP 429", retrying: { attempt: 1, max: 4, resumeAt: Date.now() + 90_000 } }],
      })] }],
    });
    act(() => container.querySelector<HTMLElement>(".subagent-card")!.click());
    const pick = (label: string) => {
      act(() => container.querySelector<HTMLElement>(".resume-account-select")!.click());
      act(() => document.querySelector<HTMLElement>(`[aria-label="Use ${label}"]`)!.click());
    };
    pick("spare@example.com");
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>(".quota-resume-btn")!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resumeQuotaWait", callId: "task-1", account: "claude-code:spare" });

    // The same choice exists once the subagent has stopped, and is sent with the checkpoint resume.
    message({ type: "initialState", activeId: "A", mode: "ask", selectedModel: "__oauth__:claude-code::claude-opus-5-5", oauthAccountId: "claude-code:work", oauthAccounts: accounts,
      turns: [{ role: "user", text: "Go" }, { role: "assistant", blocks: [task({ status: "error", subStatus: "error", result: "(subagent failed)" })] }],
      personas: [], activePersonaId: "default", hasProviders: true, runningConvIds: [], uiPrefs: { motion: "reduced" } });
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>(".sub-resume-btn")!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resumeCheckpoint", callId: "task-1" });
    pick("spare@example.com");
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>(".sub-resume-btn")!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resumeCheckpoint", callId: "task-1", account: "claude-code:spare" });
  });

  it("opens a resumed subagent with its earlier work, original task, and a yellow resume divider", () => {
    initial({
      activeId: "A",
      turns: [{ role: "user", text: "Go" }, { role: "assistant", blocks: [{
        kind: "tool", callId: "task-2", name: "Task", status: "running", subStatus: "running",
        input: { prompt: "Pick up where you left off" }, subBlocks: [],
      }] }],
    });
    message({ type: "agentEvent", convId: "A", event: { type: "subagent-event", callId: "task-2", event: {
      type: "subagent-resumed", agentId: "home-04", at: Date.now(), prompt: "Pick up where you left off",
      history: [
        { kind: "user", text: "Remake the home page" },
        { kind: "assistant", text: "Earlier progress on the hero section.", calls: [] },
      ],
    } } });
    act(() => container.querySelector<HTMLElement>(".subagent-card")!.click());
    expect(container.querySelector(".subagent-prompt")!.textContent).toContain("Remake the home page");
    expect(container.textContent).toContain("Earlier progress on the hero section.");
    const divider = container.querySelector<HTMLElement>(".resume-divider");
    expect(divider).not.toBeNull();
    expect(divider!.textContent).toContain("Resumed");
    expect(divider!.textContent).toContain("Pick up where you left off");
  });

  it("pauses on a failed summary, reveals its error on click, and retries with a chosen thinking level", () => {
    initial({ activeId: "A" });
    message({
      type: "modelsFetched",
      models: ["__oauth__:antigravity::gemini-3.8-flash-high"],
      modelList: [{ id: "__oauth__:antigravity::gemini-3.8-flash-high", modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", kind: "antigravity", providerName: "Google Antigravity", options: [], thinkingLevels: ["minimal", "low", "medium", "high"] }],
    });
    message({ type: "agentEvent", convId: "A", event: { type: "compaction", status: "running", model: "gemini-3.8-flash-high", thinkingLevel: "minimal" } });
    message({ type: "agentEvent", convId: "A", event: { type: "compaction", status: "failed", model: "gemini-3.8-flash-high", thinkingLevel: "minimal", error: "400 thinking level minimal is not supported", paused: true } });
    const cards = container.querySelectorAll(".compaction-card");
    expect(cards).toHaveLength(1);
    const card = cards[0];
    expect(card.textContent).toContain("paused for your decision");
    expect(card.querySelector(".compaction-error")?.textContent).toBe("400 thinking level minimal is not supported");

    act(() => card.querySelector<HTMLElement>(".compaction-head")!.click());
    expect(card.querySelector(".compaction-error")).toBeNull();
    act(() => card.querySelector<HTMLElement>(".compaction-head")!.click());
    expect(card.querySelector(".compaction-error")).not.toBeNull();

    act(() => card.querySelector<HTMLElement>(".compaction-level")!.click());
    const high = Array.from(document.body.querySelectorAll<HTMLElement>("[role='option']")).find((el) => el.textContent === "Thinking: high")!;
    expect(high).toBeDefined();
    act(() => high.click());
    vi.mocked(vscode.postMessage).mockClear();
    const retry = Array.from(card.querySelectorAll("button")).find((b) => b.textContent === "Try again")!;
    act(() => retry.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resolveCompaction", action: "retry", thinkingLevel: "high" });
  });

  it("renders the three checkpoint box states", () => {
    initial({ activeId: "A", runningConvIds: [] });
    message({ type: "agentEvent", convId: "A", event: { type: "checkpoint", status: "running", reason: "manual" } });
    let box = container.querySelector(".checkpoint-box")!;
    expect(box.textContent).toContain("Creating checkpoint…");
    expect(box.classList.contains("failed")).toBe(false);
    expect(box.querySelector("button")).toBeNull();

    message({ type: "agentEvent", convId: "A", event: { type: "checkpoint", status: "done", reason: "manual", path: "/w/.opencursor/checkpoints/c/x.md", at: 5 } });
    expect(container.querySelectorAll(".checkpoint-box")).toHaveLength(1);
    box = container.querySelector(".checkpoint-box")!;
    expect(box.textContent).toContain("Checkpoint created");
    expect(box.textContent).toContain("manual");
    vi.mocked(vscode.postMessage).mockClear();
    act(() => box.querySelector<HTMLButtonElement>("button")!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "openCheckpoint", path: "/w/.opencursor/checkpoints/c/x.md" });

    message({ type: "agentEvent", convId: "A", event: { type: "checkpoint", status: "running", reason: "idle" } });
    message({ type: "agentEvent", convId: "A", event: { type: "checkpoint", status: "failed", reason: "idle", error: "HTTP 429" } });
    const failed = container.querySelector(".checkpoint-box.failed")!;
    expect(container.querySelectorAll(".checkpoint-box")).toHaveLength(2);
    expect(failed.textContent).toContain("Checkpoint failed");
    expect(failed.textContent).toContain("HTTP 429");
  });

  it("shows the checkpoint decision card per kind with only its choices and posts the picked model", () => {
    const opus = "__oauth__:claude-code::claude-opus-5-5", gemini = "__oauth__:antigravity::gemini-4-argon-high";
    initial({ activeId: "A", selectedModel: opus });
    message({ type: "modelsFetched", models: [opus, gemini], modelList: [
      { id: opus, name: "Claude Opus 5.5", kind: "claude-code", providerName: "Claude Code", options: [] },
      { id: gemini, name: "Gemini 4 Argon (High)", kind: "antigravity", providerName: "Google Antigravity", options: [] },
    ] });
    const card = () => container.querySelector<HTMLElement>(".checkpoint-decision");
    const buttons = () => [...card()!.querySelectorAll<HTMLButtonElement>("button.ap-btn")];
    const show = (prompt: object | null) => message({ type: "checkpointPrompt", convId: "A", prompt });
    const click = (label: string) => { vi.mocked(vscode.postMessage).mockClear(); act(() => buttons().find(button => button.textContent === label)!.click()); };
    expect(card()).toBeNull();

    show({ kind: "cold-send", tokens: 150_000, model: opus, account: "" });
    expect(card()!.textContent).toContain("Sending now reads about 150,000 tokens at full price");
    expect(buttons().map(button => button.textContent)).toEqual(["Create checkpoint and continue", "Send without checkpoint", "Cancel"]);
    act(() => card()!.querySelector<HTMLElement>(".model-select")!.click());
    act(() => Array.from(document.body.querySelectorAll<HTMLElement>(".model-picker .model-item")).find(el => el.textContent?.includes("Gemini 4 Argon (High)"))!.click());
    click("Create checkpoint and continue");
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "checkpointDecision", convId: "A", choice: "checkpoint", model: gemini });
    expect(buttons().every(button => button.disabled)).toBe(true);

    // The host re-posts the card with the failure; it becomes usable again.
    show({ kind: "cold-send", tokens: 150_000, model: opus, account: "", error: "HTTP 503" });
    expect(card()!.textContent).toContain("HTTP 503");
    click("Send without checkpoint");
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "checkpointDecision", convId: "A", choice: "send" });

    show({ kind: "manual", tokens: 120_000, model: opus, account: "" });
    expect(card()!.textContent).toContain("Writing a checkpoint now reads about 120,000 tokens at full price");
    expect(buttons().map(button => button.textContent)).toEqual(["Create checkpoint", "Cancel"]);
    click("Cancel");
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "checkpointDecision", convId: "A", choice: "cancel" });

    show({ kind: "forced-switch", tokens: 150_000, model: opus, account: "", error: "overloaded" });
    expect(card()!.textContent).toContain("This account stopped responding and could not write a checkpoint");
    expect(buttons().map(button => button.textContent)).toEqual(["Create checkpoint and continue", "Retry this account", "Cancel"]);
    click("Retry this account");
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "checkpointDecision", convId: "A", choice: "retry" });

    show({ kind: "switch-failed", tokens: 150_000, model: opus, account: "" });
    expect(card()!.textContent).toContain("The checkpoint could not be written");
    expect(buttons().map(button => button.textContent)).toEqual(["Send anyway", "Cancel"]);
    expect(card()!.querySelector(".model-select")).toBeNull();
    click("Send anyway");
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "checkpointDecision", convId: "A", choice: "send" });

    show(null);
    expect(card()).toBeNull();
  });

  it("lists subagents waiting on a checkpoint in a red box with their names and choices", () => {
    const opus = "__oauth__:claude-code::claude-opus-5-5", gemini = "__oauth__:antigravity::gemini-4-argon-high";
    initial({ activeId: "A", selectedModel: opus });
    message({ type: "modelsFetched", models: [opus, gemini], modelList: [
      { id: opus, name: "Claude Opus 5.5", kind: "claude-code", providerName: "Claude Code", options: [] },
      { id: gemini, name: "Gemini 4 Argon (High)", kind: "antigravity", providerName: "Google Antigravity", options: [] },
    ] });
    const box = () => container.querySelector<HTMLElement>(".subagent-checkpoint-box");
    const rows = () => [...container.querySelectorAll<HTMLElement>(".subagent-checkpoint-row")];
    const labels = (row: HTMLElement) => [...row.querySelectorAll<HTMLButtonElement>("button.ap-btn")].map(button => button.textContent);
    const base = { model: opus, account: "", tokens: 90_000 };
    expect(box()).toBeNull();

    message({ type: "subagentCheckpointPrompt", convId: "A", prompt: { ...base, id: "p1", agentId: "home-04", title: "Remake home 04", kind: "pause-failed" } });
    message({ type: "subagentCheckpointPrompt", convId: "A", prompt: { ...base, id: "p2", agentId: "home-07", callId: "t7", title: "Remake home 07", kind: "resume-cold" } });
    expect(box()!.textContent).toContain("2 subagents need a checkpoint decision");
    expect(rows().map(row => row.querySelector("strong")!.textContent)).toEqual(["Remake home 04", "Remake home 07"]);
    expect(labels(rows()[0])).toEqual(["Create checkpoint", "Skip checkpoint", "Cancel"]);
    expect(labels(rows()[1])).toEqual(["Create checkpoint", "Skip checkpoint and continue", "Cancel resume"]);

    vi.mocked(vscode.postMessage).mockClear();
    act(() => rows()[1].querySelector<HTMLElement>(".model-select")!.click());
    act(() => Array.from(document.body.querySelectorAll<HTMLElement>(".model-picker .model-item")).find(el => el.textContent?.includes("Gemini 4 Argon (High)"))!.click());
    act(() => [...rows()[1].querySelectorAll<HTMLButtonElement>("button.ap-btn")][0].click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "subagentCheckpointDecision", convId: "A", id: "p2", choice: "checkpoint", model: gemini });
    act(() => [...rows()[0].querySelectorAll<HTMLButtonElement>("button.ap-btn")][2].click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "subagentCheckpointDecision", convId: "A", id: "p1", choice: "cancel" });

    message({ type: "subagentCheckpointPrompt", convId: "A", id: "p1" });
    message({ type: "subagentCheckpointPrompt", convId: "A", id: "p2" });
    expect(box()).toBeNull();
  });

  it("asks the host for a checkpoint of the open conversation", () => {
    initial({ activeId: "A" });
    vi.mocked(vscode.postMessage).mockClear();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="create-checkpoint"]')!.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "createCheckpoint", convId: "A" });
  });

  it("follows the host's pause confirmation in the status line and clears it when the run ends", () => {
    initial({ activeId: "A" });
    message({ type: "runPause", convId: "A", state: "pending" });
    expect(container.textContent).not.toContain("Paused");
    message({ type: "runPause", convId: "A", state: "paused" });
    expect(container.textContent).toContain("Paused");
    message({ type: "runPause", convId: "A", state: "off" });
    expect(container.textContent).not.toContain("Paused");
    message({ type: "runPause", convId: "A", state: "paused" });
    message({ type: "agentEvent", convId: "A", event: { type: "run-status", status: "cancelled" } });
    expect(container.textContent).not.toContain("Paused");
  });

  it("continues with trimming from a paused summary failure", () => {
    initial({ activeId: "A" });
    message({ type: "agentEvent", convId: "A", event: { type: "compaction", status: "failed", model: "m", thinkingLevel: "low", error: "boom", paused: true } });
    vi.mocked(vscode.postMessage).mockClear();
    const trim = Array.from(container.querySelectorAll(".compaction-card button")).find((b) => b.textContent === "Continue with trimming") as HTMLButtonElement;
    act(() => trim.click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "resolveCompaction", action: "trim" });
    message({ type: "agentEvent", convId: "A", event: { type: "compaction", status: "failed", model: "m", thinkingLevel: "low", error: "boom" } });
    const card = container.querySelector(".compaction-card")!;
    expect(container.querySelectorAll(".compaction-card")).toHaveLength(1);
    expect(card.textContent).toContain("older messages were trimmed instead");
    expect(card.querySelector(".compaction-actions")).toBeNull();
  });

  it("keeps composer drafts and selected models isolated per tab", () => {
    initial({
      activeId: "A",
      mode: "ask",
      selectedModel: "api::model-A",
      workspaceState: {
        openTabs: ["A", "B"],
        drafts: {
          A: { text: "Draft only for tab A", attachments: [] },
          B: { text: "Draft only for tab B", attachments: [] },
        },
      },
    });
    const comp = () => container.querySelector<HTMLElement>('[data-testid="composer"]')!;
    expect(comp().dataset.draft).toBe("Draft only for tab A");
    expect(comp().dataset.model).toBe("api::model-A");
    expect(comp().dataset.mode).toBe("ask");

    // Change model and mode in Tab A
    act(() => container.querySelector<HTMLElement>('[data-testid="select-model-b"]')!.click());
    act(() => container.querySelector<HTMLElement>('[data-testid="agent"]')!.click());
    expect(comp().dataset.model).toBe("api::model-B");
    expect(comp().dataset.mode).toBe("agent");

    // Switch to Tab B: Tab B keeps its own draft, its original model (api::model-A), and its original mode (ask)
    message({ type: "loadConversation", activeId: "B", turns: [], running: false });
    expect(comp().dataset.draft).toBe("Draft only for tab B");
    expect(comp().dataset.model).toBe("api::model-A");
    expect(comp().dataset.mode).toBe("ask");

    // Switch back to Tab A: Tab A still has api::model-B, agent mode, and its own draft
    message({ type: "loadConversation", activeId: "A", turns: [], running: false });
    expect(comp().dataset.draft).toBe("Draft only for tab A");
    expect(comp().dataset.model).toBe("api::model-B");
    expect(comp().dataset.mode).toBe("agent");
  });

  it("replaces the native tab context menu with Copy conversation ID", () => {
    initial({ workspaceState: { openTabs: ["A", "B"], drafts: {} } });
    vi.mocked(vscode.postMessage).mockClear();
    const tabB = container.querySelector<HTMLElement>('.tab-bar [data-tab-id="B"]')!;
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 10 });
    act(() => { tabB.dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(true);

    const items = [...container.querySelectorAll<HTMLButtonElement>(".tab-context-menu button")];
    expect(items.map((b) => b.textContent?.trim())).toEqual(["Copy conversation ID"]);
    act(() => items[0].click());
    expect(vscode.postMessage).toHaveBeenCalledWith({ type: "copyConversationId", id: "B" });
    expect(container.querySelector(".tab-context-menu")).toBeNull();
  });

  describe("tab drag reordering", () => {
    // jsdom has no layout: lay tabs out as 100px-wide boxes with no gap.
    const layoutTabs = () => {
      const bar = container.querySelector<HTMLElement>(".tab-bar")!;
      bar.getBoundingClientRect = () => ({ left: 0, right: 300, top: 0, bottom: 30, width: 300, height: 30, x: 0, y: 0, toJSON() {} });
      Object.defineProperty(bar, "scrollWidth", { configurable: true, get: () => 300 });
      Object.defineProperty(bar, "clientWidth", { configurable: true, get: () => 300 });
      container.querySelectorAll<HTMLElement>(".tab-bar [data-tab-id]").forEach((tab, i) => {
        Object.defineProperty(tab, "offsetLeft", { configurable: true, get: () => i * 100 });
        Object.defineProperty(tab, "offsetWidth", { configurable: true, get: () => 100 });
      });
      return bar;
    };
    const pointer = (target: EventTarget, type: string, clientX: number) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
      Object.defineProperty(ev, "pointerId", { value: 1 });
      act(() => { target.dispatchEvent(ev); });
    };
    const tab = (id: string) => container.querySelector<HTMLElement>(`.tab-bar [data-tab-id="${id}"]`)!;
    const savedOrder = () => {
      const updates = vi.mocked(vscode.postMessage).mock.calls.map(([m]) => m as any).filter((m) => m.type === "updateChatWorkspace" && m.state.openTabs);
      return updates[updates.length - 1]?.state.openTabs;
    };

    beforeEach(() => {
      initial({ workspaceState: { openTabs: ["A", "B", "C"], drafts: {} } });
      layoutTabs();
      vi.mocked(vscode.postMessage).mockClear();
    });

    it("moves the dragged tab to the drop slot, shows a red indicator, and persists the order", () => {
      pointer(tab("A"), "pointerdown", 50);
      pointer(window, "pointermove", 70);
      expect(tab("A").classList.contains("dragging")).toBe(true);
      pointer(window, "pointermove", 280);
      const indicator = container.querySelector<HTMLElement>(".tab-drop-indicator")!;
      expect(indicator.style.display).toBe("block");
      pointer(window, "pointerup", 280);
      act(() => tab("A").click());

      expect(indicator.style.display).toBe("none");
      expect(savedOrder()).toEqual(["B", "C", "A"]);
      expect(Array.from(container.querySelectorAll<HTMLElement>(".tab-bar [data-tab-id]")).map((t) => t.dataset.tabId)).toEqual(["B", "C", "A"]);
      expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "selectConversation" }));
    });

    it("treats a small pointer movement as a normal click", () => {
      pointer(tab("B"), "pointerdown", 150);
      pointer(window, "pointermove", 152);
      pointer(window, "pointerup", 152);
      act(() => tab("B").click());
      expect(savedOrder()).toBeUndefined();
      expect(vscode.postMessage).toHaveBeenCalledWith({ type: "selectConversation", id: "B" });
    });

    it("cancels the drag on Escape without reordering", () => {
      pointer(tab("C"), "pointerdown", 250);
      pointer(window, "pointermove", 20);
      act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      pointer(window, "pointerup", 20);
      expect(tab("C").classList.contains("dragging")).toBe(false);
      expect(savedOrder()).toBeUndefined();
    });
  });
});
