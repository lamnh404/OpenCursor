/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { sendMessageIntent, restoreTurns, type QueuedMessage, type ConversationGoal } from "../../src/shared/chatSession";
import { CHECKPOINT_REASON_LABEL, CONTINUATION_LABEL, setQuestionAnswers } from "../../src/shared/turns";
import * as React from "react";
import { createPortal } from "react-dom";
import { Icon } from "../shared/icons";
import { Select } from "../shared/Select";
import { ImagePreview } from "../shared/ImagePreview";
import { MarkdownView } from "../shared/MarkdownView";
import { vscode } from "../shared/vscode";
import { Composer, ContextRing, contextWindowFor, KIND_SVG, applyFileIconTo, type ComposerDraft } from "./components/Composer";
import { ToolCard, TaskActivityContext, ModelPickerContext, InlineModelPicker, InlineAccountPicker, isReadonlySubagent, TimeoutBadge, ToolTimeoutWatch, isToolCountdownActive, useLiveDisclosure } from "./components/Tool";
import { HistoryPanel } from "./components/History";
import { moveToSlot, useTabReorder } from "./useTabReorder";
import { MessageActions } from "./components/MessageActions";
import { WorkingSection } from "./components/WorkingSection";
import { splitWork, hasLiveWork } from "./workPresentation";
import { QueuedMessageRow } from "./components/QueuedMessageRow";
import { ThinkingStatus } from "../shared/ThinkingStatus";
import { StaggerReveal, TextSwap } from "../shared/TextTransitions";
import { AnimatedDisclosure } from "../shared/AnimatedDisclosure";
import { setMotionPreference, type MotionPreference } from "../shared/motionPreference";
import { WorkflowDialog, GoalBanner, VerificationCard } from "./components/Workflow";
import type { AgentEvent, ApprovalMode, ApprovalPolicy, ApprovalRequestInfo, AssistantBlock, AssistantTurn, Attachment, CheckpointPrompt, SubagentCheckpointPrompt, ConversationSummary, ErrorBlock, HistoryPanelSide, InMessage, MentionItem, Mode, ModelDef, ModelOption, OAuthAccountChoice, OutMessage, PendingChangeInfo, PersonaInfo, TeamInfo, PreviousConversation, ThinkingBlock, ToolBlock, Turn, UserTurn } from "./types";
import { applyEvent, applyToBlocks, closeTrailingThinking, forceSettleOpenWork, parsePartialArgs, renderMentionTokens } from "./types";

function post(msg: OutMessage) {
  vscode.postMessage(msg);
}

// Catches render exceptions so a transient error (e.g. opening/closing a subagent
// tab) shows a recoverable panel instead of blanking the whole webview.
export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    post({ type: "logError", message: String(error?.stack || error), info: info?.componentStack || undefined } as any);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="error-boundary">
          <div className="eb-title"><Icon name="close" size={16} /> Something went wrong</div>
          <pre className="eb-msg">{String(this.state.error?.message || this.state.error)}</pre>
          <div className="eb-actions">
            <button className="eb-btn" onClick={() => this.setState({ error: null })}>Recover</button>
            <button className="eb-btn ghost" onClick={() => post({ type: "openLog" })}>View log</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// Present-tense labels for tool activity.
const TOOL_LABELS: Record<string, string> = {
  // Read
  read_file: "Reading file",
  Read: "Reading file",
  // LS (list directory)
  list_dir: "Listing directory",
  ListDir: "Listing directory",
  // Glob (file name search)
  glob: "Searching files",
  Glob: "Searching files",
  file_search: "Searching files",
  FileSearch: "Searching files",
  // Grep (content search)
  grep: "Grepping",
  Grep: "Grepping",
  // SemanticSearch (codebase)
  SemanticSearch: "Searching codebase",
  // SearchDocs (external docs)
  SearchDocs: "Searching docs",
  // ReadLints
  read_lints: "Reading lints",
  ReadLints: "Reading lints",
  // TodoWrite / read
  todo_read: "Reading todos",
  TodoRead: "Reading todos",
  todo_write: "Updating todos",
  TodoWrite: "Updating todos",
  // WebSearch / WebFetch
  web_search: "Searching the web",
  WebSearch: "Searching the web",
  web_fetch: "Fetching page",
  WebFetch: "Fetching page",
  // Task (subagent)
  task: "Running subagent",
  Task: "Running subagent",
  // AskQuestion
  ask_question: "Waiting for your answer",
  AskQuestion: "Waiting for your answer",
  // Edit
  edit_file: "Editing file",
  StrReplace: "Editing file",
  Write: "Writing file",
  // Delete
  delete_file: "Deleting file",
  Delete: "Deleting file",
  // EditNotebook
  EditNotebook: "Editing notebook",
  // Shell (terminal)
  run_terminal: "Running command",
  Shell: "Running command",
  AwaitShell: "Waiting for shell",
  // CreatePlan
  WritePlan: "Creating plan",
  // SwitchMode
  SwitchMode: "Switching mode",
  // MCP
  CallMcpTool: "Running MCP tool",
  FetchMcpResource: "Fetching MCP resource",
  ListMcpResources: "Listing MCP resources",
  BrowserNavigate: "Opening browser page",
  BrowserInspect: "Inspecting browser page",
  BrowserScreenshot: "Taking browser screenshot",
  BrowserInteract: "Interacting with browser page",
  BrowserClose: "Closing browser",
};
function toolLabel(name: string): string {
  if (name.startsWith("mcp__")) return "Running MCP tool";
  return TOOL_LABELS[name] || name;
}
function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Read-only "explore the codebase" tools. Consecutive runs of these are folded
// into a single collapsible "Exploring" section so the chat isn't flooded.
const EXPLORE_TOOLS = new Set([
  "read_file", "Read",
  "list_dir", "ListDir",
  "glob", "Glob",
  "file_search", "FileSearch",
  "grep", "Grep",
  "SemanticSearch",
  "SearchDocs",
  "read_lints", "ReadLints",
  "todo_read", "TodoRead",
]);
function isExploreBlock(b: AssistantBlock): b is ToolBlock {
  return b.kind === "tool" && EXPLORE_TOOLS.has(b.name);
}

type RenderItem = AssistantBlock | { kind: "explore-group"; tools: ToolBlock[] };

// Fold consecutive explore tool-calls into explore-group items. A lone explore
// call (run length 1) is left as a normal block.
function groupBlocks(blocks: AssistantBlock[]): RenderItem[] {
  const out: RenderItem[] = [];
  let run: ToolBlock[] = [];
  const flush = () => {
    if (run.length >= 1) out.push({ kind: "explore-group", tools: run });
    run = [];
  };
  for (const b of blocks) {
    if (isExploreBlock(b)) run.push(b);
    else {
      flush();
      out.push(b);
    }
  }
  flush();
  return out;
}

/** Files a revert to turn `index` would undo: those edited at or after that turn. */
function changesSince(changes: PendingChangeInfo[], index: number): PendingChangeInfo[] {
  return changes.filter((change) => change.lastTurn === undefined || change.lastTurn >= index);
}

// Each user prompt stays pinned within its own response. Leading assistant
// turns form a separate group without a pinned prompt.
function groupTurns(turns: Turn[]): { turn: Turn; index: number }[][] {
  const groups: { turn: Turn; index: number }[][] = [];
  turns.forEach((turn, index) => {
    if (turn.role === "user" || groups.length === 0) groups.push([{ turn, index }]);
    else groups[groups.length - 1].push({ turn, index });
  });
  return groups;
}

// Settled turns keep their blocks array, so joining every response's text on
// each streaming frame (O(transcript) string building) is avoided.
const responseTexts = new WeakMap<AssistantBlock[], string>();
function responseText(blocks: AssistantBlock[]): string {
  let text = responseTexts.get(blocks);
  if (text === undefined) {
    text = blocks.flatMap(block => block.kind === "text" ? [block.text] : block.kind === "error" ? [block.message] : []).join("\n\n");
    responseTexts.set(blocks, text);
  }
  return text;
}

// Summarize a finished explore group, e.g. "Explored 3 files · 2 searches".
function exploreSummary(tools: ToolBlock[]): string {
  let reads = 0;
  let searches = 0;
  let lints = 0;
  for (const t of tools) {
    if (t.name === "Read" || t.name === "read_file" || t.name === "ListDir" || t.name === "list_dir") reads++;
    else if (t.name === "ReadLints" || t.name === "read_lints" || t.name === "TodoRead" || t.name === "todo_read") lints++;
    else searches++;
  }
  const parts: string[] = [];
  if (reads) parts.push(`${reads} ${reads === 1 ? "file" : "files"}`);
  if (searches) parts.push(`${searches} ${searches === 1 ? "search" : "searches"}`);
  if (lints) parts.push(`${lints} ${lints === 1 ? "check" : "checks"}`);
  return "Explored " + (parts.join(" · ") || "codebase");
}

function ExploringSection({
  tools,
  live,
  onImplement,
  onOpenSubagent,
  approvals,
}: {
  tools: ToolBlock[];
  /** True when this is the trailing group of an in-flight run (keeps the
   *  "Exploring" header up between fast tool completions). */
  live?: boolean;
  onImplement?: (path: string) => void;
  onOpenSubagent?: (callId: string) => void;
  /** Pending approval requests keyed by tool callId (rendered on the tool card). */
  approvals?: Record<string, ApprovalRequestInfo>;
}) {
  const running = tools.some((t) => t.status === "running") || !!live;
  // Expanded while exploring, collapsed into the summary once the group settles.
  const [autoOpen, toggleOpen] = useLiveDisclosure(running);
  // A pending approval inside must be visible — force the section open.
  const hasApproval = !!approvals && tools.some((t) => t.callId && approvals[t.callId]);
  const open = autoOpen || hasApproval;
  const current = [...tools].reverse().find((t) => t.status === "running") ?? tools[tools.length - 1];
  const subtitle = running ? capitalize(toolLabel(current.name)) : exploreSummary(tools);
  // Keep kill-at-zero active even when the group is collapsed (no ToolCard mount).
  const timed = tools.filter((t) => isToolCountdownActive(t) && t.timeoutMs && t.timeoutMs > 0);
  const headTimed = timed[0] ?? (current && isToolCountdownActive(current) ? current : null);

  return (
    <div className={"explore-section" + (open ? " open" : "")}>
      {/* Always watch every timed tool so countdown-0 kills even when collapsed. */}
      {timed.map((t) => (
        <ToolTimeoutWatch key={`watch-${t.callId}`} block={t} />
      ))}
      <button type="button" className="explore-head" onClick={toggleOpen} aria-expanded={open}>
        <span className={"tchev" + (open ? " open" : "")}>
          <Icon name="chevD" size={14} />
        </span>
        <Icon name="search" size={14} className="explore-icon" />
        <span className="explore-title">{running ? "Exploring" : exploreSummary(tools)}</span>
        {headTimed ? <TimeoutBadge block={headTimed} /> : null}
        {running ? <span className="spinner" /> : <span className="explore-count">{tools.length}</span>}
      </button>
      {!open && running && <div className="explore-subtitle">{subtitle}</div>}
      {open && (
        <div className="explore-body">
          {tools.map((t, i) => (
            <div className="block-group" key={t.callId || i}>
              <ToolCard
                block={t}
                onImplement={onImplement}
                onOpenSubagent={onOpenSubagent}
                awaitingApproval={!!(t.callId && approvals?.[t.callId])}
              />
              {t.callId && approvals?.[t.callId] && <ApprovalCard request={approvals[t.callId]} inline />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Memoized: during streaming the whole turn list re-renders on every frame, but
// only the trailing block's text actually changes. Without this, every earlier
// message in the conversation re-parses its markdown on each delta. Within the
// streaming message only the changed trailing markdown block is re-rendered.
const Markdown = MarkdownView;

// Render <attached /> tags as the SAME pill as the composer editor:
// [kind icon] name — shares .mention CSS and KIND_SVG icons.
function renderMentionHtml(text: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&amp;/g, "&");
  return text.replace(/<attached\s+([^>]*?)\/?>/g, (_s, attrs: string) => {
    const a: Record<string, string> = {};
    for (const m of attrs.matchAll(/([\w-]+)\s*=\s*"([^"]*)"/g)) a[m[1]] = unesc(m[2]);
    const kind = a.type || "file";
    const name = a.title || a.content || "";
    // data-path lets the post-render pass swap in the IDE's exact file icon.
    const pathAttr = (kind === "file" || kind === "code") && a.content ? ` data-path="${esc(a.content)}"` : "";
    return `<span class="mention" data-kind="${esc(kind)}"${pathAttr} title="${esc(a.content || "")}"><span class="mention-icon">${KIND_SVG[kind] || KIND_SVG.file}</span><span class="mention-label">${esc(name)}</span></span>`;
  });
}

/** Message text with mention pills; swaps generic SVGs for the IDE's exact
 *  file icons after every render (innerHTML is replaced on re-render). */
const MentionText = React.memo(function MentionText({ text }: { text: string }) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    ref.current?.querySelectorAll<HTMLElement>(".mention[data-path] .mention-icon").forEach((icon) => {
      const path = icon.parentElement?.dataset.path;
      if (path) applyFileIconTo(icon, path);
    });
  });
  return (
    <div ref={ref}>
      <Markdown text={renderMentionHtml(text)} />
    </div>
  );
});

/** User message bubble that flags content overflowing its clamp height. It
 *  measures when its message changes or it resizes, instead of forcing a
 *  layout read for every user message on every streaming frame. */
function ClampedBubble({ measureKey, className, expanded, onExpandedChange, ...props }: React.ComponentProps<"div"> & {
  measureKey: unknown; expanded: boolean; onExpandedChange: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = React.useState(false);
  React.useLayoutEffect(() => { onExpandedChange(false); }, [measureKey, onExpandedChange]);
  React.useLayoutEffect(() => {
    const element = ref.current;
    if (!element || expanded) return;
    const measure = () => setOverflowing(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [measureKey, expanded]);
  const classes = [className, overflowing && !expanded && "clamped", expanded && "expanded"].filter(Boolean).join(" ");
  return <>
    <div ref={ref} className={classes} {...props} />
    {overflowing && (
      <button type="button" className="bubble-expand" aria-expanded={expanded}
        onClick={(event) => { event.stopPropagation(); onExpandedChange(value => !value); }}>
        <Icon name={expanded ? "chevU" : "chevD"} size={12} /> {expanded ? "Show less" : "Show more"}
      </button>
    )}
  </>;
}

/** Latest-value callback with a stable identity, so memoized children are not
 *  invalidated by inline handlers on every render. */
function useStableCallback<Args extends unknown[], Result>(callback: (...args: Args) => Result): (...args: Args) => Result {
  const latest = React.useRef(callback);
  latest.current = callback;
  return React.useCallback((...args: Args) => latest.current(...args), []);
}

/** A sent user message. Memoized with stable handlers so settled messages are
 *  not re-rendered on every streaming frame of a long conversation. */
/** Guidance the user added mid-run, shown inline in the work it changed. */
function SteeringNote({ text, action }: { text: string; action?: React.ReactNode }) {
  return <div className="steering-note" role="note" aria-label="Your update to the running task">
    <div className="steering-note-head"><span className="steering-note-label"><Icon name="steer" size={12} /> You</span>{action}</div>
    <div className="steering-note-text"><MentionText text={text} /></div>
  </div>;
}

/** Yellow band where a resumed subagent picked up again; everything above it is its earlier work. */
function ResumeDivider({ block }: { block: AssistantBlock & { kind: "resume" } }) {
  const [open, setOpen] = React.useState(false);
  const when = block.at ? new Date(block.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  return (
    <div className="continuation-divider resume-divider" role="separator" aria-label="Subagent resumed">
      <div className="continuation-divider-label">
        <Icon name="play" size={11} />
        <strong>Resumed</strong>
        <span>{[when, block.checkpoint ? "from checkpoint" : ""].filter(Boolean).join(" · ")}</span>
      </div>
      {block.prompt && (
        <div className={"subagent-prompt" + (open ? " open" : " clamp")} onClick={() => setOpen(o => !o)} role="button" title={open ? "Click to collapse" : "Click to expand"}>
          <Markdown text={block.prompt} />
        </div>
      )}
    </div>
  );
}

/** Conversation whose own checkpoint boxes can be turned off; absent for earlier, read-only transcripts. */
const CheckpointOwnerContext = React.createContext<string | undefined>(undefined);

/** A continuation checkpoint for this conversation: being written, written, or failed. */
function CheckpointBox({ block }: { block: AssistantBlock & { kind: "checkpoint" } }) {
  const owner = React.useContext(CheckpointOwnerContext);
  const disabled = block.status === "done" && !!block.disabled;
  const label = block.status === "running" ? "Creating checkpoint…" : block.status === "failed" ? "Checkpoint failed" : disabled ? "Checkpoint disabled" : "Checkpoint created";
  const toggle = owner && block.path ? () => post({ type: "setCheckpointDisabled", convId: owner, path: block.path!, disabled: !disabled }) : undefined;
  return (
    <div className={`checkpoint-box${block.status === "failed" ? " failed" : ""}${disabled ? " disabled" : ""}`} role="status">
      <div className="checkpoint-box-label">
        <Icon name={block.status === "failed" ? "shieldWarning" : "history"} size={14} />
        <strong>{label}</strong>
        <span>{CHECKPOINT_REASON_LABEL[block.reason]}</span>
      </div>
      {block.status === "done" && (
        <div className="checkpoint-box-sub">
          {block.at !== undefined && <span>{new Date(block.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>}
          {block.path && <button type="button" className="link-btn" title={block.path} onClick={() => post({ type: "openCheckpoint", path: block.path! })}>Open checkpoint</button>}
          {toggle && <button type="button" className="link-btn" onClick={toggle}
            title={disabled ? "Let the conversation continue from this checkpoint again" : "Do not continue the conversation from this checkpoint"}>
            {disabled ? "Enable" : "Disable"}
          </button>}
        </div>
      )}
      {block.status === "failed" && block.error && <div className="checkpoint-box-sub">{block.error}</div>}
    </div>
  );
}

/** Marks where a continued conversation starts; everything above it is the earlier conversation. */
function ContinuationDivider({ continuation }: { continuation: NonNullable<UserTurn["continuation"]> }) {
  return (
    <div className="continuation-divider" role="separator" aria-label="New conversation starts here">
      <div className="continuation-divider-label">
        <Icon name="history" size={14} />
        <strong>New conversation</strong>
        <span>{CONTINUATION_LABEL[continuation.reason]}</span>
      </div>
      <div className="continuation-divider-sub">
        Messages above are from{" "}
        <button type="button" className="link-btn" onClick={() => post({ type: "selectConversation", id: continuation.from })}>{continuation.title || "the previous conversation"}</button>
        {" "}and are not sent to the model. This conversation starts from the checkpoint below.
      </div>
    </div>
  );
}

/** Message actions inside an earlier conversation of the chain, addressed by that conversation's id. */
interface PreviousActions {
  isRunning: boolean;
  editing?: { convId: string; index: number };
  onEdit: (convId: string, index: number) => void;
  onResend: (convId: string, index: number, turn: UserTurn) => void;
  onRevert: (convId: string, index: number, turn: UserTurn) => void;
  onRetry: (convId: string, index: number) => void;
  onFork: (convId: string, index: number) => void;
  renderEditor: (convId: string, index: number, turn: UserTurn) => React.ReactNode;
  onPreviewImage: (images: Attachment[], id: string) => void;
  onReply: (text: string) => void;
}

/** Earlier conversations in a continuation chain; editing one of their messages resumes from that point. */
function PreviousTranscript({ previous, actions }: { previous: PreviousConversation[]; actions: PreviousActions }) {
  return (
    <div className="previous-transcript" aria-label="Earlier conversation">
      {previous.map((conv) => groupTurns(conv.turns).map((group, gi) => (
        <div className="chat-turn-group previous-turn-group" key={`${conv.id}-${gi}`}>
          {group.map(({ turn, index }) => turn.role === "user" ? (
            actions.editing?.convId === conv.id && actions.editing.index === index ? (
              <div className="msg user editing" key={index}>{actions.renderEditor(conv.id, index, turn)}</div>
            ) : (
              <UserMessage key={index} turn={turn} index={index} isRunning={actions.isRunning}
                onEdit={() => actions.onEdit(conv.id, index)}
                onResend={() => actions.onResend(conv.id, index, turn)}
                onRevert={() => actions.onRevert(conv.id, index, turn)}
                onPreviewImage={actions.onPreviewImage} />
            )
          ) : (
            <AssistantMessage key={index} turn={turn} index={index} isRunning={actions.isRunning} running={false}
              approvals={NO_CALL_APPROVALS} taskApprovals={NO_TASK_APPROVALS}
              onRetry={group[0].turn.role === "user" ? () => actions.onRetry(conv.id, index) : undefined}
              onFork={index === group[group.length - 1].index ? () => actions.onFork(conv.id, index) : undefined} onReply={actions.onReply} />
          ))}
        </div>
      )))}
    </div>
  );
}

const UserMessage = React.memo(function UserMessage({ turn, index, isRunning, onEdit, onResend, onRevert, onPreviewImage }: {
  turn: UserTurn; index: number; isRunning: boolean;
  onEdit: (index: number, turn: UserTurn) => void; onResend: (index: number, turn: UserTurn) => void;
  onRevert: (index: number, turn: UserTurn) => void; onPreviewImage: (images: Attachment[], id: string) => void;
}) {
  // Editing is blocked during a run, so the click expands the clamped message instead.
  const [expanded, setExpanded] = React.useState(false);
  return (
    <>
    {turn.continuation && <ContinuationDivider continuation={turn.continuation} />}
    <div className="msg user message-shell" data-turn-index={index}>
      <ClampedBubble
        measureKey={turn}
        className="bubble"
        expanded={expanded}
        onExpandedChange={setExpanded}
        role="button"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault(); event.currentTarget.click();
          }
        }}
        onClick={() => { if (isRunning) setExpanded(open => !open); else onEdit(index, turn); }}
        aria-expanded={isRunning ? expanded : undefined}
        title={isRunning ? (expanded ? "Click to collapse" : "Click to expand") : "Click to edit & resend"}
      >
        {turn.attachments && turn.attachments.length > 0 && (
          <div className="msg-attachments">
            {turn.attachments.map((a) =>
              a.kind === "image" ? (
                <button key={a.id} type="button" className="image-attachment-trigger"
                  aria-label={`Preview image ${a.name}`} aria-haspopup="dialog" title={a.name}
                  onClick={(event) => {
                    event.stopPropagation();
                    onPreviewImage(turn.attachments!.filter(attachment => attachment.kind === "image"), a.id);
                  }}>
                  <img className="msg-attach-img" src={a.data} alt="" />
                </button>
              ) : (
                <span key={a.id} className="msg-attach-file">
                  <Icon name="file" /> {a.name}
                </span>
              )
            )}
          </div>
        )}
        {turn.text && <MentionText text={turn.text} />}
      </ClampedBubble>
      <MessageActions variant="user" text={turn.text} disabled={isRunning}
        onEdit={() => onEdit(index, turn)}
        onRetry={() => onResend(index, turn)}
        onRevert={() => onRevert(index, turn)} />
    </div>
    </>
  );
});

/** An assistant response with its actions; memoized like {@link UserMessage}. */
const AssistantMessage = React.memo(function AssistantMessage({ turn, index, isRunning, running, canResume, phase, waitingTasks, onImplement, onOpenSubagent, approvals, taskApprovals, onRetry, onReply, onFork }: {
  turn: AssistantTurn; index: number; isRunning: boolean; running: boolean; canResume?: boolean; phase?: string; waitingTasks?: WaitingTask[];
  onImplement?: (path: string) => void; onOpenSubagent?: (callId: string) => void;
  approvals: Record<string, ApprovalRequestInfo>; taskApprovals: Record<string, ApprovalRequestInfo[]>;
  onRetry?: (index: number) => void; onReply: (text: string) => void;
  onFork?: (index: number) => void;
}) {
  const bubbleRef = React.useRef<HTMLDivElement>(null);
  const [selection, setSelection] = React.useState<{ text: string; top: number; left: number } | null>(null);
  const showReply = React.useCallback(() => {
    const selected = window.getSelection();
    const range = selected?.rangeCount ? selected.getRangeAt(0) : null;
    const bubble = bubbleRef.current;
    // Owned by the message where either end of the drag sits, so dragging in any
    // direction (and releasing outside the bubble) still works.
    if (!range || range.collapsed || !bubble || !(bubble.contains(selected!.anchorNode) || bubble.contains(selected!.focusNode))) {
      setSelection(null);
      return;
    }
    // Keep only answer prose: clip the range to each intersecting markdown block,
    // dropping tool cards, labels and anything outside this message.
    const text = Array.from(bubble.querySelectorAll(".markdown-content"))
      .filter(block => range.intersectsNode(block))
      .map((block) => {
        const part = document.createRange();
        part.selectNodeContents(block);
        if (block.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
        if (block.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
        return part.toString().trim();
      })
      .filter(Boolean)
      .join("\n\n");
    if (!text) { setSelection(null); return; }
    const rect = range.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight) { setSelection(null); return; }
    // Flip below the selection when there is no room above it.
    const top = rect.top >= 46 ? rect.top - 38 : rect.bottom + 8;
    setSelection({ text, top, left: Math.max(8, Math.min(rect.left, window.innerWidth - 88)) });
  }, []);
  // Listen document-wide: a backwards drag usually ends above or left of the bubble.
  React.useEffect(() => {
    document.addEventListener("mouseup", showReply);
    document.addEventListener("keyup", showReply);
    return () => {
      document.removeEventListener("mouseup", showReply);
      document.removeEventListener("keyup", showReply);
    };
  }, [showReply]);
  const replyRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (!selection) return;
    const dismiss = (event: Event) => {
      if (event.type === "pointerdown" && (event.target as Element).closest?.(".selection-reply")) return;
      setSelection(null);
    };
    // Tab moves focus to Reply so the action is reachable without a mouse;
    // modifier-only presses (e.g. Shift+Arrow extending the selection) keep it open.
    const onKey = (event: KeyboardEvent) => {
      if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
      if (event.key === "Tab" && !event.shiftKey && document.activeElement !== replyRef.current) {
        event.preventDefault();
        replyRef.current?.focus();
        return;
      }
      if ((event.key === "Enter" || event.key === " ") && document.activeElement === replyRef.current) return;
      setSelection(null);
    };
    const onSelectionChange = () => {
      if (document.activeElement === replyRef.current) return;
      const current = window.getSelection();
      const bubble = bubbleRef.current;
      if (!current || current.isCollapsed || !bubble || !(bubble.contains(current.anchorNode) || bubble.contains(current.focusNode))) setSelection(null);
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("scroll", dismiss, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("scroll", dismiss, true);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [selection]);
  return (
    <div className="msg assistant message-shell" data-turn-index={index}>
      <div className="role">
        <Icon name="bot" /> Agent
      </div>
      <div className="bubble" ref={bubbleRef}>
        <AssistantContent turn={turn} turnIndex={index} running={running} canResume={canResume} phase={phase} waitingTasks={waitingTasks}
          onImplement={onImplement} onOpenSubagent={onOpenSubagent} approvals={approvals} taskApprovals={taskApprovals} />
      </div>
      {selection && createPortal(<button ref={replyRef} type="button" className="selection-reply" aria-label="Reply to selection"
        style={{ top: selection.top, left: selection.left }} onMouseDown={event => event.preventDefault()}
        onClick={() => { onReply(selection.text); setSelection(null); window.getSelection()?.removeAllRanges(); }}>
        <Icon name="chat" size={14} /> Reply
      </button>, document.body)}
      <MessageActions variant="assistant" text={responseText(turn.blocks)} disabled={isRunning}
        onRetry={onRetry ? () => onRetry(index) : undefined}
        onFork={onFork ? () => onFork(index) : undefined} />
    </div>
  );
});

/** The bottom composer only re-renders when its own inputs change, not on every streaming frame. */
const MemoComposer = React.memo(Composer);

/** Run paused at the step limit: Continue button with an "always auto continue" dropdown. */
function MaxStepsCard({ block, running }: { block: import("./types").AssistantBlock & { kind: "max-steps" }; running: boolean }) {
  const [menu, setMenu] = React.useState(false);
  const [resumed, setResumed] = React.useState(false);
  const menuRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(false); };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menu]);
  const go = (always?: boolean) => { setMenu(false); setResumed(true); post({ type: "continueRun", always }); };
  return (
    <div className="approval-card inline">
      <div className="ap-head">
        <Icon name="clock" size={14} />
        <span className="ap-title">Paused after {block.steps} steps</span>
      </div>
      {!resumed && !running && (
        <div className="ap-actions">
          <div className="ap-approve-group" ref={menuRef}>
            <button className="ap-btn allow" onClick={() => go()}>Continue</button>
            <button className="ap-btn allow ap-arrow" title="Continue options" onClick={() => setMenu((v) => !v)}>
              <Icon name="chevD" size={11} />
            </button>
            {menu && (
              <div className="ap-menu">
                <button
                  className="ap-menu-item"
                  title="Continue and always auto continue from now on (updates General settings)"
                  onClick={() => go(true)}
                >
                  Always auto continue
                </button>
                <button className="ap-menu-item" onClick={() => post({ type: "openSettings", section: "general" })}>
                  <Icon name="settings" size={12} /> General settings…
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Thinking-level choices for the summary retry; "" keeps the automatic choice. */
function compactionLevelChoices(model: ModelDef | undefined): { value: string; label: string }[] {
  const levels = model?.thinkingLevels ?? [];
  return [
    { value: "", label: "Thinking: auto" },
    ...levels.map((level) => ({ value: level === "none" ? "disabled" : level, label: `Thinking: ${level === "none" ? "off" : level}` })),
  ];
}

/** Failed summary: shows the cause and, while the run is paused on it, lets the user retry or trim. */
function FailedCompactionCard({ block, callId, meta }: {
  block: import("./types").AssistantBlock & { kind: "compaction" };
  callId?: string;
  meta: React.ReactNode;
}) {
  const { modelList } = React.useContext(ModelPickerContext);
  const [open, setOpen] = React.useState(!!block.paused);
  const [model, setModel] = React.useState("");
  const [level, setLevel] = React.useState("");
  const [sent, setSent] = React.useState(false);
  // A new failure (e.g. a retry that also failed) re-enables the controls.
  React.useEffect(() => { setSent(false); if (block.paused) setOpen(true); }, [block.paused, block.error, block.model, block.thinkingLevel]);
  const levels = React.useMemo(() => compactionLevelChoices(model
    ? modelList.find((m) => m.id === model)
    : modelList.find((m) => (m.modelId || m.id.replace(/^.*::/, "")) === block.model)), [modelList, model, block.model]);
  React.useEffect(() => { if (!levels.some((choice) => choice.value === level)) setLevel(""); }, [levels, level]);
  const resolve = (action: "retry" | "trim") => {
    setSent(true);
    post({
      type: "resolveCompaction", action,
      ...(callId ? { callId } : {}),
      ...(action === "retry" && model ? { model } : {}),
      ...(action === "retry" && level ? { thinkingLevel: level } : {}),
    });
  };
  const title = block.paused
    ? "Context summarization failed — paused for your decision."
    : "Context summarization failed — older messages were trimmed instead.";
  return (
    <div className={"compaction-card failed" + (open ? " open" : "") + (block.paused ? " paused" : "")}>
      <div className="compaction-head" role="button" tabIndex={0} aria-expanded={open}
        title={open ? "Hide error details" : "Show error details"}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setOpen((o) => !o); } }}>
        <div className="compaction-title">
          <Icon name={open ? "chevD" : "chevR"} size={12} />
          <span>{title}</span>
        </div>
        {meta}
      </div>
      {open && (
        <div className="compaction-body compaction-error">
          {block.error || "No error details were recorded for this failure."}
        </div>
      )}
      {block.paused && (
        <div className="compaction-actions">
          <InlineModelPicker selected={model || block.model || ""} onSelect={setModel} />
          {levels.length > 1 && (
            <Select aria-label="Thinking level for the summary" className="compaction-level" value={level} disabled={sent}
              onChange={(event) => setLevel(event.target.value)}>
              {levels.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
            </Select>
          )}
          <button type="button" className="ap-btn allow" disabled={sent} onClick={() => resolve("retry")}>Try again</button>
          <button type="button" className="ap-btn deny" disabled={sent} onClick={() => resolve("trim")}>Continue with trimming</button>
        </div>
      )}
    </div>
  );
}

/** In-chat marker: earlier conversation auto-summarized to free context. */
function CompactionCard({ block, callId }: { block: import("./types").AssistantBlock & { kind: "compaction" }; callId?: string }) {
  const [open, setOpen] = React.useState(false);
  const meta = (block.model || block.thinkingLevel) ? (
    <div className="compaction-meta">
      {block.model && <span className="compaction-badge model" title={`Model: ${block.model}`}>{block.model}</span>}
      {block.thinkingLevel && <span className="compaction-badge thinking" title={`Thinking level: ${block.thinkingLevel}`}>thinking: {block.thinkingLevel}</span>}
    </div>
  ) : null;

  if (block.status === "running") {
    return (
      <div className="compaction-card running">
        <div className="compaction-head">
          <div className="compaction-title">
            <span className="spinner" />
            <span>Summarizing earlier conversation to free context…</span>
          </div>
          {meta}
        </div>
      </div>
    );
  }
  if (block.status === "failed") return <FailedCompactionCard block={block} callId={callId} meta={meta} />;
  return (
    <div className={"compaction-card done" + (open ? " open" : "")}>
      <div className="compaction-head" onClick={() => setOpen((o) => !o)}>
        <div className="compaction-title">
          <Icon name={open ? "chevD" : "chevR"} size={12} />
          <span>Earlier conversation summarized to free context</span>
        </div>
        {meta}
      </div>
      {open && block.summary && <div className="compaction-body"><Markdown text={block.summary} /></div>}
    </div>
  );
}

function ThinkingCard({ block, action }: { block: ThinkingBlock; action?: React.ReactNode }) {
  const live = !block.endedAt;
  const [open, toggleOpen] = useLiveDisclosure(live);
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const followLatest = React.useRef(true);
  React.useLayoutEffect(() => {
    if (!open || !live) return;
    followLatest.current = true;
    const body = bodyRef.current;
    if (!body) return;
    const follow = () => { if (followLatest.current) body.scrollTop = body.scrollHeight; };
    follow();
    // Wrapped text and loaded content can change height without a new delta.
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(follow) : undefined;
    observer?.observe(body);
    if (body.firstElementChild) observer?.observe(body.firstElementChild);
    return () => observer?.disconnect();
  }, [open, live]);
  React.useLayoutEffect(() => {
    const body = bodyRef.current;
    if (open && live && followLatest.current && body) body.scrollTop = body.scrollHeight;
  }, [block.text, open, live]);
  const secs = block.endedAt && block.startedAt ? Math.max(1, Math.round((block.endedAt - block.startedAt) / 1000)) : 0;
  const hours = Math.floor(secs / 3600);
  const minutes = Math.floor((secs % 3600) / 60);
  const duration = [hours ? `${hours}h` : "", hours || minutes ? `${minutes}m` : "", `${secs % 60}s`].filter(Boolean).join(" ");
  const title = live ? "Thinking" : secs ? `Thought for ${duration}` : "Thought";
  return (
    <div className={"thinking-card" + (open ? " open" : "") + (live ? " live" : "")}>
      <div className="thinking-head" onClick={toggleOpen}>
        <Icon name="brain" size={12} className="thinking-spark" />
        <span className="thinking-title">{title}</span>
        {action}
        <Icon name={open ? "chevD" : "chevR"} size={12} className="thinking-chev" />
      </div>
      {open && <div className="thinking-body" ref={bodyRef} onScroll={event => {
        const body = event.currentTarget;
        followLatest.current = body.scrollHeight - body.scrollTop - body.clientHeight <= 24;
      }}><Markdown text={block.text} /></div>}
    </div>
  );
}

function formatQuotaCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (hours > 0 || minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

/** The failure that ended this turn, unless later work shows the run already moved past it. */
function endingError(turn: AssistantTurn): AssistantBlock | undefined {
  for (let i = turn.blocks.length - 1; i >= 0; i--) {
    const block = turn.blocks[i];
    if (block.kind === "error") return block.retrying ? undefined : block;
    if (block.kind !== "verification" && block.kind !== "checkpoint") return undefined;
  }
  return undefined;
}

function ErrorCard({ block, callId, defaultModel, canResume = false }: { block: ErrorBlock; callId?: string; defaultModel?: string; canResume?: boolean }) {
  const resumeAt = block.retrying?.resumeAt;
  const { selectedModel } = React.useContext(ModelPickerContext);
  const effectiveModel = defaultModel || selectedModel;
  const [now, setNow] = React.useState(() => Date.now());
  const [resuming, setResuming] = React.useState(false);
  const [chosenModel, setChosenModel] = React.useState<string>("");
  // undefined = keep the chat's current account; "" = Auto.
  const [chosenAccount, setChosenAccount] = React.useState<string | undefined>(undefined);

  React.useEffect(() => {
    setResuming(false);
    setNow(Date.now());
  }, [block.retrying?.attempt, resumeAt, canResume]);

  React.useEffect(() => {
    if (!resumeAt || resuming) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= resumeAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resumeAt, resuming]);

  if (block.retrying) {
    if (resumeAt !== undefined) {
      const remainingMs = Math.max(0, resumeAt - now);
      const resetClock = new Date(resumeAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
      const guard = block.retrying.guard;
      const counter = guard ? "" : ` · (${block.retrying.attempt}/${block.retrying.max})`;
      return (
        <div className={"error-card retrying quota-wait" + (guard ? " quota-guard" : "")}>
          <div className="quota-wait-main">
            <Icon name="clock" size={12} className="error-spark" />
            <span>
              {resuming || remainingMs <= 0
                ? guard ? "Continuing in a new conversation from the checkpoint…" : `Resuming session… (${block.retrying.attempt}/${block.retrying.max})`
                : guard
                  ? `Stopped by the ${guard.threshold}% quota rule (${guard.label}: ${Math.round(guard.percent * 10) / 10}% left) — continuing from checkpoint in ${formatQuotaCountdown(remainingMs)} (at ${resetClock})`
                  : `Quota limit reached — auto-resuming in ${formatQuotaCountdown(remainingMs)} (at ${resetClock})${counter}`}
            </span>
            <InlineModelPicker selected={chosenModel || effectiveModel || ""} onSelect={setChosenModel} />
            <InlineAccountPicker model={chosenModel || effectiveModel || ""} selected={chosenAccount} onSelect={setChosenAccount} />
            <button
              type="button"
              className="ap-btn allow quota-resume-btn"
              disabled={resuming}
              onClick={() => {
                setResuming(true);
                post({
                  type: "resumeQuotaWait",
                  ...(callId ? { callId } : {}),
                  ...(chosenModel ? { model: chosenModel } : {}),
                  ...(chosenAccount !== undefined ? { account: chosenAccount } : {}),
                });
              }}
            >
              Resume now
            </button>
          </div>
          <span className="error-detail">{block.message}</span>
        </div>
      );
    }
    return (
      <div className="error-card retrying">
        <Icon name="brain" size={12} className="error-spark" />
        <span>Request failed, retrying ({block.retrying.attempt}/{block.retrying.max})… </span>
        <span className="error-detail">{block.message}</span>
      </div>
    );
  }
  return (
    <div className="error-card">
      <div className="error-card-head">Request failed</div>
      <div className="error-card-body">{block.message}</div>
      {canResume && <div className="error-card-actions">
        <InlineModelPicker selected={chosenModel || effectiveModel || ""} onSelect={setChosenModel} />
        <InlineAccountPicker model={chosenModel || effectiveModel || ""} selected={chosenAccount} onSelect={setChosenAccount} />
        <button
          type="button"
          className="ap-btn allow error-resume-btn"
          title="Continue from the last saved step without resending your message"
          disabled={resuming}
          onClick={() => {
            setResuming(true);
            post({
              type: "resumeCheckpoint",
              ...(chosenModel ? { model: chosenModel } : {}),
              ...(chosenAccount !== undefined ? { account: chosenAccount } : {}),
            });
          }}
        >
          {resuming ? "Resuming…" : "Resume"}
        </button>
      </div>}
    </div>
  );
}

function PersonaSelect({
  personas,
  personaId,
  onSelect,
}: {
  personas: PersonaInfo[];
  personaId: string;
  onSelect: (id: string) => void;
}) {
  if (!personas.length) return null;
  return (
    <div className="persona-select">
      <div className="persona-select-label">Persona</div>
      <Select aria-label="Persona" value={personaId} onChange={event => onSelect(event.target.value)}>
        {personas.map(persona => <option key={persona.id} value={persona.id} title={persona.description}>{persona.name}</option>)}
      </Select>
      <div className="persona-description">{personas.find(persona => persona.id === personaId)?.description}</div>
    </div>
  );
}

/** Approvals whose callId belongs to a tool inside this Task block. */
function approvalsForSubagent(block: ToolBlock, approvals?: Record<string, ApprovalRequestInfo>): ApprovalRequestInfo[] {
  if (!approvals) return [];
  const ids = new Set(
    (block.subBlocks ?? []).filter((b): b is ToolBlock => b.kind === "tool").map((b) => b.callId),
  );
  return Object.values(approvals).filter((r) => r.callId && ids.has(r.callId));
}

/** Map nested tool callId → parent Task callId. */
function parentTaskCallId(turns: Turn[], nestedCallId: string): string | undefined {
  for (const t of turns) {
    if (t.role !== "assistant") continue;
    for (const b of t.blocks) {
      if (b.kind !== "tool" || (b.name !== "Task" && b.name !== "task")) continue;
      for (const sb of b.subBlocks ?? []) {
        if (sb.kind === "tool" && sb.callId === nestedCallId) return b.callId;
      }
    }
  }
  return undefined;
}

/** Per-conversation "Allow editing model output" state for the visible chat. */
const ModelOutputEditContext = React.createContext<{ enabled: boolean; disabled: boolean;
  save: (turnIndex: number, blockIndex: number, kind: EditableKind, previousText: string, text: string) => void } | null>(null);
type EditableKind = "text" | "thinking" | "steering";

/** Index of a rendered block in the stored turn (presentation may re-split the final text). */
function sourceIndex(turn: AssistantTurn, block: AssistantBlock): number {
  const exact = turn.blocks.indexOf(block);
  if (exact >= 0 || block.kind !== "text") return exact;
  for (let i = turn.blocks.length - 1; i >= 0; i--) if (turn.blocks[i].kind === "text") return i;
  return -1;
}

export function OutputEditor({ initialText, label, onSave, onCancel }: { initialText: string; label: string; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = React.useState(initialText);
  const ref = React.useRef<HTMLTextAreaElement>(null);
  React.useLayoutEffect(() => {
    const field = ref.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [text]);
  React.useEffect(() => { ref.current?.focus(); }, []);
  return <div className="output-editor">
    <textarea ref={ref} className="output-editor-input" aria-label={label} value={text} onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Escape") { event.preventDefault(); onCancel(); }
        else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); onSave(text); }
      }} />
    <div className="output-editor-actions">
      <span className="output-editor-hint">Esc to cancel · Ctrl+Enter to save</span>
      <button type="button" className="btn-ghost" onClick={onCancel}>Cancel</button>
      <button type="button" className="btn-primary" disabled={text === initialText} onClick={() => onSave(text)}>Save</button>
    </div>
  </div>;
}

const EDIT_LABEL: Record<EditableKind, string> = { text: "Edit response text", thinking: "Edit thinking", steering: "Edit your update" };

/**
 * Edit affordance for one stored block. Cards with a header (thinking, steering)
 * place the button in their own header row via `render(action)`; response text
 * reserves a right-hand gutter for it, so the button never covers content.
 */
function EditableOutput({ turn, turnIndex, blockIndex, kind, render }: {
  turn: AssistantTurn; turnIndex?: number; blockIndex: number; kind: EditableKind;
  render: (action?: React.ReactNode) => React.ReactNode;
}) {
  const edit = React.useContext(ModelOutputEditContext);
  const [editing, setEditing] = React.useState(false);
  // `turn` is the stored turn at `turnIndex`, so editors start from the exact
  // saved block text. Passing it directly (rather than a context holding the
  // whole transcript) keeps settled messages from re-rendering on every
  // streaming frame.
  const source = turnIndex === undefined ? undefined : turn.blocks[blockIndex];
  const original = source && source.kind === kind ? source.text : undefined;
  // The user's own steering updates are always editable; model output only with the opt-in.
  const enabled = !!edit && (kind === "steering" || edit.enabled);
  React.useEffect(() => { if (edit?.disabled || !enabled) setEditing(false); }, [edit?.disabled, enabled]);
  if (!edit || !enabled || turnIndex === undefined || original === undefined) return <>{render()}</>;
  const label = EDIT_LABEL[kind];
  if (editing && !edit.disabled) return <OutputEditor initialText={original} label={label} onCancel={() => setEditing(false)}
    onSave={(text) => { setEditing(false); if (text !== original) edit.save(turnIndex, blockIndex, kind, original, text); }} />;
  const action = <button type="button" className="message-action output-edit-action" aria-label={label}
    title={edit.disabled ? "Wait for the run to finish to edit" : label} disabled={edit.disabled}
    onClick={(event) => { event.stopPropagation(); setEditing(true); }}><Icon name="edit" size={14} /></button>;
  if (kind !== "text") return <div className={`editable-output editable-${kind}`}>{render(action)}</div>;
  return <div className="editable-output editable-text">{render()}{action}</div>;
}

const AssistantContent = React.memo(function AssistantContent({ turn, turnIndex, running, canResume, phase, waitingTasks, onImplement, onOpenSubagent, approvals, taskApprovals }: {
  turn: AssistantTurn; turnIndex?: number; running: boolean; canResume?: boolean; phase?: string; waitingTasks?: WaitingTask[];
  onImplement?: (path: string) => void; onOpenSubagent?: (callId: string) => void;
  approvals: Record<string, ApprovalRequestInfo>; taskApprovals: Record<string, ApprovalRequestInfo[]>;
}) {
  const { activity, conclusion } = splitWork(turn, running);
  const resumable = canResume ? endingError(turn) : undefined;
  const waiting = running && turn.blocks.some(block => block.kind === "error" && !!block.retrying?.resumeAt);
  const forceOpen = turn.blocks.some(block =>
    block.kind === "error" && !!block.retrying?.resumeAt ||
    block.kind === "compaction" && !!block.paused ||
    block.kind === "tool" && (
      !!approvals[block.callId] || !!taskApprovals[block.callId]?.length ||
      block.status === "running" && (block.name === "AskQuestion" || block.name === "ask_question")
    ),
  );
  const render = (blocks: AssistantBlock[], live: boolean) => {
    const items = groupBlocks(blocks);
    return items.map((block, index) => {
      if (block.kind === "explore-group") return <ExploringSection key={index} tools={block.tools}
        live={live && index === items.length - 1} onImplement={onImplement} onOpenSubagent={onOpenSubagent} approvals={approvals} />;
      if (block.kind === "text") return <div className="block-group" key={index}>
        <EditableOutput turn={turn} turnIndex={turnIndex} blockIndex={sourceIndex(turn, block)} kind="text" render={() => <Markdown text={block.text} />} />
      </div>;
      if (block.kind === "thinking") return <EditableOutput key={index} turn={turn} turnIndex={turnIndex} blockIndex={sourceIndex(turn, block)} kind="thinking"
        render={(action) => <ThinkingCard block={block} action={action} />} />;
      if (block.kind === "error") return <div className="block-group" key={index}><ErrorCard block={block} canResume={block === resumable} /></div>;
      if (block.kind === "compaction") return <div className="block-group" key={index}><CompactionCard block={block} /></div>;
      if (block.kind === "checkpoint") return <div className="block-group" key={index}><CheckpointBox block={block} /></div>;
      if (block.kind === "max-steps") return <div className="block-group" key={index}><MaxStepsCard block={block} running={running} /></div>;
      if (block.kind === "verification") return <VerificationCard key={index} summary={block.summary} />;
      if (block.kind === "steering") return <EditableOutput key={index} turn={turn} turnIndex={turnIndex} blockIndex={sourceIndex(turn, block)} kind="steering"
        render={(action) => <SteeringNote text={block.text} action={action} />} />;
      if (block.kind === "resume") return <ResumeDivider key={index} block={block} />;
      return <div className="block-group" key={index}>
        <ToolCard block={block} onImplement={onImplement} onOpenSubagent={onOpenSubagent} awaitingApproval={!!taskApprovals[block.callId]?.length} />
        {approvals[block.callId] && <ApprovalCard request={approvals[block.callId]} inline />}
        {taskApprovals[block.callId]?.map(request => <ApprovalCard key={request.requestId} request={request} />)}
      </div>;
    });
  };
  return <WorkingSection running={running} waiting={waiting} startedAt={turn.startedAt} endedAt={turn.endedAt}
    waitingStartedAt={turn.waitingStartedAt} waitedMs={turn.waitedMs} durationMs={turn.durationMs}
    hasActivity={activity.length > 0} forceOpen={forceOpen} activity={render(activity, running)}
    conclusion={conclusion.length ? render(conclusion, false) : undefined}
    status={phase ? <div className="phase-row"><ThinkingStatus text={phase} />{waitingTasks?.length ? <WaitingTaskList tasks={waitingTasks} /> : null}</div> : undefined} />;
});

interface WaitingTask { id: string; title: string }

/** Tells the chat scroller to stop following the bottom (programmatic scroll-away). */
const UNFOLLOW_EVENT = "opencursor:unfollow-chat";

/** Scroll the chat to a task's card (the subagent card keyed by its call id) and flash it. */
function revealTask(id: string) {
  const el = Array.from(document.querySelectorAll<HTMLElement>("[data-call-id]")).find(node => node.dataset.callId === id);
  if (!el) return;
  // Jumping to a card is a deliberate scroll away from the tail: stop following
  // the bottom first, or the next streamed render pulls the view straight back.
  window.dispatchEvent(new Event(UNFOLLOW_EVENT));
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.remove("task-highlight");
  void el.offsetWidth;
  el.classList.add("task-highlight");
  window.setTimeout(() => el.classList.remove("task-highlight"), 2500);
}

function WaitingTaskList({ tasks }: { tasks: WaitingTask[] }) {
  const [open, setOpen] = React.useState(false);
  return <div className="waiting-tasks">
    <button type="button" className="waiting-tasks-toggle" aria-expanded={open} onClick={() => setOpen(o => !o)}>
      {open ? "Hide" : "Show"} {tasks.length} pending task{tasks.length === 1 ? "" : "s"}
    </button>
    {open && <ul className="waiting-tasks-list">
      {tasks.map(task => <li key={task.id}>
        <button type="button" className="waiting-task" title="Show in chat" onClick={() => revealTask(task.id)}>
          <Icon name="task" size={12} /> {task.title}
        </button>
      </li>)}
    </ul>}
  </div>;
}

function SubagentChat({
  block,
  approvals,
}: {
  block: import("./types").ToolBlock;
  approvals?: Record<string, ApprovalRequestInfo>;
}) {
  const parentRunning = React.useContext(TaskActivityContext);
  const subDone = block.subStatus === "finished" || block.subStatus === "cancelled" || block.subStatus === "error";
  const running = !subDone && (block.status === "running" || !!block.subStatus || (block.subBlocks?.length ?? 0) > 0);
  const sub = block.subBlocks ?? [];
  // A resumed subagent opens with its original task; the resume message sits on the divider.
  const taskPrompt = String(block.firstPrompt ?? block.input?.prompt ?? "").trim();
  const subType = String(block.input?.subagent_type || "").trim();
  const subName = subType && subType !== "generalPurpose" ? subType : "";
  const [promptOpen, setPromptOpen] = React.useState(false);
  const [resumeModel, setResumeModel] = React.useState<string>("");
  // undefined = keep the subagent's current account; "" = Auto.
  const [resumeAccount, setResumeAccount] = React.useState<string | undefined>(undefined);
  const pinnedApprovals = React.useMemo(() => approvalsForSubagent(block, approvals), [block, approvals]);
  const { modelList, selectedModel } = React.useContext(ModelPickerContext);
  const requestedModel = String(block.input?.model || "");
  const subModelId = (requestedModel && modelList.find((m) => m.id === requestedModel || (m.modelId || m.id.replace(/^.*::/, "")) === requestedModel)?.id) || selectedModel;

  return (
    <div className="subagent-view" data-running={running}>
      <TaskActivityContext.Provider value={parentRunning && running}>
      <div className="msg user subagent-task-msg message-shell">
        <div className="role">
          <Icon name="task" /> Task
          {subName ? <span className="sub-chip sub-type" title={`Subagent: ${subName}`}>{subName}</span> : null}
        </div>
        {taskPrompt ? (
          <div
            className={"subagent-prompt" + (promptOpen ? " open" : " clamp")}
            onClick={() => setPromptOpen((o) => !o)}
            role="button"
            title={promptOpen ? "Click to collapse" : "Click to expand"}
          >
            <Markdown text={taskPrompt} />
          </div>
        ) : (
          <span className="subagent-prompt-empty">(no task prompt)</span>
        )}
        <MessageActions variant="user" text={taskPrompt} />
      </div>
      <div className="msg assistant message-shell">
        <div className="role">
          <Icon name="bot" /> Subagent
          {block.subUsedTokens !== undefined && <ContextRing used={block.subUsedTokens} total={contextWindowFor(modelList, subModelId)} />}
        </div>
        <div className="bubble">
          {sub.length === 0 ? (
            <div className="sub-empty">{running ? "Starting…" : "No activity"}</div>
          ) : (
            groupBlocks(sub).map((b, bi) =>
              b.kind === "explore-group" ? (
                <ExploringSection key={bi} tools={b.tools} />
              ) : b.kind === "text" ? (
                <div className="block-group" key={bi}><Markdown text={b.text} /></div>
              ) : b.kind === "thinking" ? (
                <ThinkingCard key={bi} block={b} />
              ) : b.kind === "error" ? (
                <div className="block-group" key={bi}><ErrorCard block={b} callId={block.callId} defaultModel={subModelId} /></div>
              ) : b.kind === "compaction" ? (
                <div className="block-group" key={bi}><CompactionCard block={b} callId={block.callId} /></div>
              ) : b.kind === "checkpoint" ? (
                <div className="block-group" key={bi}><CheckpointBox block={b} /></div>
              ) : b.kind === "max-steps" ? (
                <div className="block-group" key={bi}><MaxStepsCard block={b} running={false} /></div>
              ) : b.kind === "verification" ? (
                <VerificationCard key={bi} summary={b.summary} />
              ) : b.kind === "steering" ? (
                <SteeringNote key={bi} text={b.text} />
              ) : b.kind === "resume" ? (
                <ResumeDivider key={bi} block={b} />
              ) : (
                <div className="block-group" key={bi}><ToolCard block={b} /></div>
              )
            )
          )}
          {running && (
            <div className="phase-row"><ThinkingStatus text="Working" /></div>
          )}
          {pinnedApprovals.length > 0 && (
            <div className="subagent-approvals">
              {pinnedApprovals.map((r) => (
                <ApprovalCard key={r.requestId} request={r} />
              ))}
            </div>
          )}
          {!running && (block.result || (!parentRunning && (block.subStatus === "cancelled" || block.subStatus === "error" || block.status === "error"))) && (
            <div className="sub-summary">
              <div className="sub-summary-head">
                <div className="sub-summary-label">Summary</div>
                {!parentRunning && (block.subStatus === "cancelled" || block.subStatus === "error" || block.status === "error") && (
                  <div className="sub-summary-resume-actions">
                    <InlineModelPicker selected={resumeModel || String(block.input?.model || "")} onSelect={setResumeModel} />
                    <InlineAccountPicker model={resumeModel || subModelId} selected={resumeAccount} onSelect={setResumeAccount} />
                    <button
                      type="button"
                      className="sub-resume-btn"
                      title="Resume interrupted subagent from last checkpoint without sending a user message"
                      aria-label="Resume subagent"
                      onClick={() =>
                        post({
                          type: "resumeCheckpoint",
                          callId: block.callId,
                          ...(resumeModel ? { model: resumeModel } : {}),
                          ...(resumeAccount !== undefined ? { account: resumeAccount } : {}),
                        })
                      }
                    >
                      <Icon name="play" size={10} />
                      <span>Resume from checkpoint</span>
                    </button>
                  </div>
                )}
              </div>
              {block.result ? <Markdown text={block.result} /> : null}
            </div>
          )}
        </div>
        <MessageActions variant="assistant" text={[responseText(sub), !running ? block.result : ""].filter(Boolean).join("\n\n")} />
      </div>
      </TaskActivityContext.Provider>
    </div>
  );
}

interface ChatSession {
  turns: Turn[];
  running: boolean;
  status: { text: string; error?: boolean; tasks?: WaitingTask[] };
  /** Host-confirmed pause: requested ("pending") or blocked at a boundary ("paused"). */
  pause?: "pending" | "paused";
  /** Tokens used in the last request (context consumption). */
  usedTokens?: number;
  /** Earlier conversations this one continues, shown read-only above it. */
  previous?: PreviousConversation[];
}
const NO_APPROVALS: ApprovalRequestInfo[] = [];
const NO_TASK_APPROVALS: Record<string, ApprovalRequestInfo[]> = {};
const NO_CALL_APPROVALS: Record<string, ApprovalRequestInfo> = {};
const ACTION_LABEL: Record<ApprovalRequestInfo["actionType"], string> = {
  shell: "Terminal command",
  edits: "File edit",
  delete: "File delete",
  outside: "Outside-workspace access",
  mcp: "MCP tool",
  web: "Web access",
};

/** In-chat approval prompt rendered on the tool/action card. Approve has a
 *  dropdown mirroring the Behavior settings for this action type (options
 *  update the global policy too). The agent stays blocked until resolved. */
const CHECKPOINT_PROMPT_COPY: Record<CheckpointPrompt["kind"], { text: (tokens: string, prompt: CheckpointPrompt) => string; checkpoint?: string; send?: string; retry?: string }> = {
  "cold-send": { text: (n) => `The prompt cache for this conversation has expired and no checkpoint exists. Sending now reads about ${n} tokens at full price.`, checkpoint: "Create checkpoint and continue", send: "Send without checkpoint" },
  manual: {
    text: (n, prompt) => prompt.running
      ? `Create a checkpoint? The run stops after the current step, then the picked model writes a summary of about ${n} tokens of history.`
      : prompt.warm
        ? `Create a checkpoint? The picked model writes a summary of about ${n} tokens of history. The cache is still warm on the current model and account.`
        : `The prompt cache has expired. Writing a checkpoint now reads about ${n} tokens at full price.`,
    checkpoint: "Create checkpoint",
  },
  "forced-switch": { text: () => "This account stopped responding and could not write a checkpoint. Pick a model and account to write it; that model reads the whole history uncached. The conversation continues on its own model.", checkpoint: "Create checkpoint and continue", retry: "Retry this account" },
  "switch-failed": { text: () => "The checkpoint could not be written.", send: "Send anyway" },
};

/** Asks who pays for a checkpoint that reads the history uncached, or whether to send without one. */
function CheckpointDecisionCard({ convId, prompt }: { convId: string; prompt: CheckpointPrompt }) {
  const copy = CHECKPOINT_PROMPT_COPY[prompt.kind];
  const [model, setModel] = React.useState("");
  // undefined = the account offered by the host; "" = Auto.
  const [account, setAccount] = React.useState<string | undefined>(undefined);
  const [sent, setSent] = React.useState(false);
  // The host re-posts the card when a choice did not go through.
  React.useEffect(() => setSent(false), [prompt]);
  const decide = (choice: "checkpoint" | "send" | "retry" | "cancel") => {
    setSent(true);
    post({ type: "checkpointDecision", convId, choice,
      ...(choice === "checkpoint" && model ? { model } : {}),
      ...(choice === "checkpoint" && account !== undefined ? { account } : {}) });
  };
  return (
    <div className="error-card retrying quota-wait checkpoint-decision" role="group" aria-label="Checkpoint decision">
      <div className="quota-wait-main">
        <Icon name="clock" size={12} className="error-spark" />
        <span>{copy.text(prompt.tokens.toLocaleString("en-US"), prompt)}</span>
      </div>
      {prompt.error && <span className="error-detail">{prompt.error}</span>}
      <div className="quota-wait-main">
        {copy.checkpoint && <InlineModelPicker selected={model || prompt.model} onSelect={setModel} />}
        {copy.checkpoint && <InlineAccountPicker model={model || prompt.model} selected={account ?? (model ? undefined : prompt.account)} onSelect={setAccount} />}
        <span className="checkpoint-decision-actions">
          {copy.checkpoint && <button type="button" className="ap-btn allow" disabled={sent} onClick={() => decide("checkpoint")}>{copy.checkpoint}</button>}
          {copy.send && <button type="button" className="ap-btn" disabled={sent} onClick={() => decide("send")}>{copy.send}</button>}
          {copy.retry && <button type="button" className="ap-btn" disabled={sent} onClick={() => decide("retry")}>{copy.retry}</button>}
          <button type="button" className="ap-btn" disabled={sent} onClick={() => decide("cancel")}>Cancel</button>
        </span>
      </div>
    </div>
  );
}

const SUBAGENT_CHECKPOINT_COPY: Record<SubagentCheckpointPrompt["kind"], { text: (tokens: string) => string; skip: string; cancel: string }> = {
  "pause-failed": { text: (n) => `Paused, but its checkpoint could not be written. Without one, resuming it later replays about ${n} tokens uncached.`, skip: "Skip checkpoint", cancel: "Cancel" },
  "resume-cold": { text: (n) => `Resuming with no checkpoint. Its cache has expired, so continuing replays about ${n} tokens uncached.`, skip: "Skip checkpoint and continue", cancel: "Cancel resume" },
};

/** One subagent waiting on a checkpoint decision. */
function SubagentCheckpointRow({ convId, prompt }: { convId: string; prompt: SubagentCheckpointPrompt }) {
  const copy = SUBAGENT_CHECKPOINT_COPY[prompt.kind];
  const [model, setModel] = React.useState("");
  const [account, setAccount] = React.useState<string | undefined>(undefined);
  const [sent, setSent] = React.useState(false);
  React.useEffect(() => setSent(false), [prompt]);
  const decide = (choice: "checkpoint" | "skip" | "cancel") => {
    setSent(true);
    post({ type: "subagentCheckpointDecision", convId, id: prompt.id, choice,
      ...(choice === "checkpoint" && model ? { model } : {}),
      ...(choice === "checkpoint" && account !== undefined ? { account } : {}) });
  };
  const locked = sent || prompt.busy;
  return (
    <div className="subagent-checkpoint-row" role="group" aria-label={`Checkpoint decision for ${prompt.title}`}>
      <div className="subagent-checkpoint-title"><Icon name="tools" size={12} /><strong>{prompt.title}</strong></div>
      <span>{copy.text(prompt.tokens.toLocaleString("en-US"))}</span>
      {prompt.error && <span className="error-detail">{prompt.error}</span>}
      {prompt.busy && <span className="error-detail">Writing checkpoint…</span>}
      <div className="quota-wait-main">
        <InlineModelPicker selected={model || prompt.model} onSelect={setModel} />
        <InlineAccountPicker model={model || prompt.model} selected={account ?? (model ? undefined : prompt.account)} onSelect={setAccount} />
        <span className="checkpoint-decision-actions">
          <button type="button" className="ap-btn allow" disabled={locked} onClick={() => decide("checkpoint")}>Create checkpoint</button>
          <button type="button" className="ap-btn" disabled={locked} onClick={() => decide("skip")}>{copy.skip}</button>
          <button type="button" className="ap-btn" disabled={locked} onClick={() => decide("cancel")}>{copy.cancel}</button>
        </span>
      </div>
    </div>
  );
}

/** Red box at the end of the chat, holding every subagent that waits on a checkpoint decision; scrolled into view when one arrives. */
function SubagentCheckpointBox({ convId, prompts }: { convId: string; prompts: SubagentCheckpointPrompt[] }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const newest = prompts[prompts.length - 1]?.id;
  React.useEffect(() => { ref.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }); }, [newest]);
  return (
    <div ref={ref} className="subagent-checkpoint-box" role="alert" aria-label="Subagents waiting on a checkpoint decision">
      <div className="subagent-checkpoint-head"><Icon name="clock" size={12} />{prompts.length === 1 ? "A subagent needs a checkpoint decision" : `${prompts.length} subagents need a checkpoint decision`}</div>
      {prompts.map(p => <SubagentCheckpointRow key={p.id} convId={convId} prompt={p} />)}
    </div>
  );
}

function ApprovalCard({ request, inline }: { request: ApprovalRequestInfo; inline?: boolean }) {
  const [menu, setMenu] = React.useState(false);
  const menuRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menu]);
  const resolve = (msg: Omit<Extract<OutMessage, { type: "resolveApproval" }>, "type" | "requestId">) =>
    post({ type: "resolveApproval", requestId: request.requestId, ...msg });
  const label = ACTION_LABEL[request.actionType].toLowerCase();
  return (
    <div className={"approval-card" + (inline ? " inline" : "")} onClick={(e) => e.stopPropagation()}>
      <div className="ap-head">
        <Icon name="tools" size={14} />
        <span className="ap-title">{ACTION_LABEL[request.actionType]} needs approval</span>
        <span className="ap-tool">{request.toolName}</span>
      </div>
      {!inline && <div className="ap-detail"><code>{request.detail}</code></div>}
      <div className="ap-actions">
        <div className="ap-approve-group" ref={menuRef}>
          <button className="ap-btn allow" onClick={() => resolve({ approve: true })}>Approve</button>
          <button className="ap-btn allow ap-arrow" title="Approve options (these also update Behavior settings)" onClick={() => setMenu((v) => !v)}>
            <Icon name="chevD" size={11} />
          </button>
          {menu && (
            <div className="ap-menu">
              {request.suggestion && (
                <button
                  className="ap-menu-item"
                  title={`Approve and add "${request.suggestion}" to the ${label} allow list`}
                  onClick={() => resolve({ approve: true, pattern: request.suggestion, addPattern: "allow" })}
                >
                  Always allow <code>{request.suggestion}</code>
                </button>
              )}
              <button
                className="ap-menu-item"
                title={`Approve and only ask for risky-looking ${label}s from now on`}
                onClick={() => resolve({ approve: true, setMode: "review" })}
              >
                Auto review {label}s
              </button>
              <button
                className="ap-menu-item"
                title={`Approve and run every ${label} without asking from now on`}
                onClick={() => resolve({ approve: true, setMode: "allow" })}
              >
                Run everything ({label}s)
              </button>
              {request.suggestion && (
                <button
                  className="ap-menu-item danger"
                  title={`Reject and add "${request.suggestion}" to the deny list`}
                  onClick={() => resolve({ approve: false, pattern: request.suggestion, addPattern: "deny" })}
                >
                  Always deny <code>{request.suggestion}</code>
                </button>
              )}
              <button className="ap-menu-item" onClick={() => post({ type: "openSettings", section: "behavior" })}>
                <Icon name="settings" size={12} /> Behavior settings…
              </button>
            </div>
          )}
        </div>
        <button className="ap-btn deny" onClick={() => resolve({ approve: false })}>Reject</button>
      </div>
    </div>
  );
}

/** Short two-tone chime via WebAudio (no asset files needed). */
function playCompletionSound() {
  try {
    const ctx = new AudioContext();
    const play = (freq: number, at: number) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = freq;
      o.type = "sine";
      g.gain.setValueAtTime(0.0001, ctx.currentTime + at);
      g.gain.exponentialRampToValueAtTime(0.08, ctx.currentTime + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.25);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + at);
      o.stop(ctx.currentTime + at + 0.3);
    };
    play(660, 0);
    play(880, 0.12);
    setTimeout(() => ctx.close(), 800);
  } catch { /* audio unavailable */ }
}

export function App() {
  const [mode, setMode] = React.useState<Mode>("agent");
  const [models, setModels] = React.useState<string[]>([]);
  const [modelList, setModelList] = React.useState<ModelDef[]>([]);
  const [selectedModel, setSelectedModel] = React.useState("");
  // OAuth account the active chat is pinned to ("" = balanced across accounts).
  const [oauthAccountId, setOauthAccountId] = React.useState("");
  const oauthAccountIdRef = React.useRef("");
  const [oauthAccounts, setOauthAccounts] = React.useState<OAuthAccountChoice[]>([]);
  const [conversations, setConversations] = React.useState<ConversationSummary[]>([]);
  const [activeId, setActiveId] = React.useState<string | undefined>(undefined);
  const [workspaceRoot, setWorkspaceRoot] = React.useState<string>();
  const [approvalPolicy, setApprovalPolicy] = React.useState<ApprovalPolicy>();
  const [openTabs, setOpenTabs] = React.useState<string[]>([]); // IDs of tabs visible in tab bar
  const workspaceReady = React.useRef(false);
  const [goals, setGoals] = React.useState<Record<string, ConversationGoal>>({});
  const [workflowDialog, setWorkflowDialog] = React.useState<"goal" | "review" | "steer" | null>(null);
  const [historyResults, setHistoryResults] = React.useState<{ requestId: number; list: ConversationSummary[] }>();
  // Per-tab composer drafts. Key "" = brand-new chat (no backend id yet).
  const draftsRef = React.useRef<Map<string, ComposerDraft>>(new Map());
  const [, setDraftTick] = React.useReducer((n: number) => n + 1, 0);
  const [replyQuotes, setReplyQuotes] = React.useState<Record<string, string>>({});
  const hasDraft = (id: string) => {
    const d = draftsRef.current.get(id);
    return !!(d && (d.text.trim() || d.attachments.length));
  };
  // Shared-draft key: one composer draft follows the user across tabs unless
  // the Per-Tab Composer Drafts setting is on.
  const SHARED_DRAFT = "\u0000shared";
  const setTabDraft = React.useCallback((id: string, d: ComposerDraft) => {
    const empty = !d.text.trim() && d.attachments.length === 0;
    if (empty) draftsRef.current.delete(id);
    else draftsRef.current.set(id, d);
    if (workspaceReady.current) post({ type: "updateChatWorkspace", state: { drafts: Object.fromEntries(draftsRef.current) } });
    // Keep a New Chat tab pinned while its composer has content.
    if (id === "") {
      setOpenTabs((t) => {
        if (!empty && !t.includes("")) return [...t, ""];
        if (empty && t.includes("") && activeIdRef.current) return t.filter((x) => x !== "");
        return t;
      });
      setDraftTick();
    }
  }, []);
  React.useEffect(() => {
    if (workspaceReady.current) post({ type: "updateChatWorkspace", state: { openTabs } });
  }, [openTabs]);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const toggleHistory = React.useCallback((open?: boolean) => {
    setHistoryOpen((current) => {
      const next = open ?? !current;
      if (workspaceReady.current && next !== current) post({ type: "updateChatWorkspace", state: { historyPanelOpen: next } });
      return next;
    });
  }, []);
  const [historyWidth, setHistoryWidth] = React.useState<number | undefined>(undefined);
  const resizeHistory = React.useCallback((width: number) => {
    setHistoryWidth(width);
    if (workspaceReady.current) post({ type: "updateChatWorkspace", state: { historyPanelWidth: width } });
  }, []);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const moreRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [moreOpen]);
  const [tabMenu, setTabMenu] = React.useState<{ id: string; x: number; y: number } | null>(null);
  const tabMenuRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!tabMenu) return;
    const onDown = (e: MouseEvent) => {
      if (!tabMenuRef.current?.contains(e.target as Node)) setTabMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setTabMenu(null); };
    const close = () => setTabMenu(null);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [tabMenu]);
  const [personas, setPersonas] = React.useState<PersonaInfo[]>([]);
  const [personaId, setPersonaId] = React.useState("default");
  const [hasProviders, setHasProviders] = React.useState(true);
  const [teams, setTeams] = React.useState<TeamInfo[]>([]);
  const [activeTeamIds, setActiveTeamIds] = React.useState<string[]>([]);
  const [refineModel, setRefineModel] = React.useState("");
  const [uiPrefs, setUiPrefs] = React.useState<{ chatTextSize: string; submitWithCtrlEnter: boolean; maxTabCount: number; completionSound: boolean; perTabDrafts: boolean; motion?: MotionPreference; historyPanelSide?: HistoryPanelSide }>({ chatTextSize: "default", submitWithCtrlEnter: false, maxTabCount: 0, completionSound: false, perTabDrafts: true, motion: "full" });
  React.useEffect(() => { setMotionPreference(uiPrefs.motion); }, [uiPrefs.motion]);
  const historySide = uiPrefs.historyPanelSide ?? "left";
  const uiPrefsRef = React.useRef(uiPrefs);
  React.useEffect(() => { uiPrefsRef.current = uiPrefs; }, [uiPrefs]);
  const draftKey = uiPrefs.perTabDrafts !== false ? (activeId ?? "") : SHARED_DRAFT;
  const tabModelsRef = React.useRef<Map<string, string>>(new Map());
  const tabModesRef = React.useRef<Map<string, Mode>>(new Map());
  const initialModelRef = React.useRef("");
  const initialModeRef = React.useRef<Mode>("agent");
  const selectedModelRef = React.useRef("");
  React.useEffect(() => { selectedModelRef.current = selectedModel; }, [selectedModel]);
  const modeRef = React.useRef<Mode>("agent");
  React.useEffect(() => { modeRef.current = mode; }, [mode]);
  const openTabsRef = React.useRef<string[]>([]);
  React.useEffect(() => { openTabsRef.current = openTabs; }, [openTabs]);
  const [pendingChanges, setPendingChanges] = React.useState<PendingChangeInfo[]>([]);
  // Pending in-chat approval requests, keyed by conversation id.
  const [approvals, setApprovals] = React.useState<Record<string, ApprovalRequestInfo[]>>({});
  const [checkpointPrompts, setCheckpointPrompts] = React.useState<Record<string, CheckpointPrompt>>({});
  const [subagentCheckpoints, setSubagentCheckpoints] = React.useState<Record<string, SubagentCheckpointPrompt[]>>({});
  const [reviewOpen, setReviewOpen] = React.useState(false);
  const reviewDetailsId = React.useId();
  const changeTotals = pendingChanges.reduce((total, change) => ({
    added: total.added + (change.added ?? 0), removed: total.removed + (change.removed ?? 0),
  }), { added: 0, removed: 0 });
  // Editing an earlier user message: index of that turn. The edit composer
  // shares the global model/mode selection (one selection for all composers).
  const [editingIndex, setEditingIndex] = React.useState<number | null>(null);
  const [imagePreview, setImagePreview] = React.useState<{ images: Attachment[]; activeId: string } | null>(null);
  React.useEffect(() => { setImagePreview(null); }, [activeId]);
  // Pending edit awaiting the revert-confirm dialog. `restore` = return the
  // message to the bottom composer instead of resending it.
  const [revertPrompt, setRevertPrompt] = React.useState<{ index: number; text: string; attachments: Attachment[]; restore?: boolean } | null>(null);
  // Editing/resending a message from an earlier conversation of the chain.
  const [previousEditing, setPreviousEditing] = React.useState<{ convId: string; index: number } | null>(null);
  const [previousPrompt, setPreviousPrompt] = React.useState<{
    convId: string; index: number; text: string; attachments: Attachment[]; restore?: boolean;
    requestId: string; estimate?: { tokens: number; cacheWarm: boolean; changes: number; missing?: boolean };
  } | null>(null);
  // Message restored into the bottom composer (as if not yet sent).
  const [draft, setDraft] = React.useState<{ text: string; attachments?: Attachment[] } | null>(null);
  // callId of the subagent currently opened as its own tab (null = parent chat).
  const [subTab, setSubTab] = React.useState<string | null>(null);
  const subTabRef = React.useRef(subTab);
  subTabRef.current = subTab;
  const scrollRef = React.useRef<HTMLDivElement>(null);
  // Single source of truth: one independent session per conversation id. The
  // visible chat just renders the active session. Avoids any snapshot races.
  const sessionsRef = React.useRef<Map<string, ChatSession>>(new Map());
  const [, force] = React.useReducer((n) => n + 1, 0);
  // Mirror of activeId readable inside the stable message handler.
  const activeIdRef = React.useRef<string | undefined>(undefined);
  React.useEffect(() => { activeIdRef.current = activeId; }, [activeId]);
  // Enforce Max Tab Count (0 = unlimited): drop oldest non-active tabs when over.
  React.useEffect(() => {
    const max = uiPrefs.maxTabCount;
    if (!max || max < 1 || openTabs.length <= max) return;
    setOpenTabs((tabs) => {
      const keep = [...tabs];
      while (keep.length > max) {
        // Prefer dropping real chats over a New Chat tab that still has typed text.
        const idx = keep.findIndex((id) => id !== activeIdRef.current && !(id === "" && hasDraft("")));
        if (idx === -1) break;
        keep.splice(idx, 1);
      }
      return keep;
    });
  }, [openTabs, uiPrefs.maxTabCount]);

  // Scroll the active tab into view when it changes (new/opened from history).
  const tabBarRef = React.useRef<HTMLDivElement>(null);
  const tabDropIndicatorRef = React.useRef<HTMLDivElement>(null);
  const tabReorder = useTabReorder({
    barRef: tabBarRef,
    indicatorRef: tabDropIndicatorRef,
    onDrop: (id, slot) => setOpenTabs((tabs) => moveToSlot(tabs, tabs.indexOf(id), slot)),
  });
  // Keyed on the set of tabs, not their order, so a drag-reorder keeps the scroll position.
  const openTabSetKey = [...openTabs].sort().join("\u0000");
  React.useEffect(() => {
    tabBarRef.current?.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, openTabSetKey]);

  // Brand-new (id-less) chats use the "" key until the backend assigns an id.
  const sessionFor = (id: string | undefined): ChatSession => {
    const key = id ?? "";
    let s = sessionsRef.current.get(key);
    if (!s) { s = { turns: [], running: false, status: { text: "" } }; sessionsRef.current.set(key, s); }
    return s;
  };
  const active = sessionFor(activeId);
  const turns = active.turns;
  const previous = active.previous;
  const isRunning = active.running;
  const status = active.status;
  const pause = isRunning ? active.pause : undefined;
  const allowOutputEdits = !!activeId && conversations.some((c) => c.id === activeId && c.allowModelOutputEdits);
  const setOutputEditing = (enabled: boolean) => {
    if (!activeId) return;
    setConversations((list) => list.map((c) => c.id === activeId ? { ...c, allowModelOutputEdits: enabled } : c));
    post({ type: "setModelOutputEditing", convId: activeId, enabled });
  };
  const saveOutputEdit = React.useCallback((turnIndex: number, blockIndex: number, kind: EditableKind, previousText: string, text: string) => {
    const convId = activeIdRef.current;
    const s = convId ? sessionsRef.current.get(convId) : undefined;
    if (!convId || !s || s.running) return;
    const turn = s.turns[turnIndex];
    if (turn?.role === "assistant" && turn.blocks[blockIndex]?.kind === kind) {
      // Optimistic; the host replies with its authoritative transcript.
      s.turns = s.turns.map((t, i) => i !== turnIndex || t.role !== "assistant" ? t : { ...t, blocks: t.blocks.map((b, bi) => bi === blockIndex ? { ...b, text } as AssistantBlock : b) });
      force();
    }
    post({ type: "editModelOutput", convId, turnIndex, blockIndex, kind, previousText, text });
  }, []);
  const outputEdit = React.useMemo(() => ({ enabled: allowOutputEdits, disabled: isRunning, save: saveOutputEdit }), [allowOutputEdits, isRunning, saveOutputEdit]);
  // The host supplies a fresh transcript whenever a conversation is selected.
  // Keep only the visible chat and live background runs instead of retaining
  // every transcript (including attachments and tool output) ever opened.
  React.useEffect(() => {
    for (const [id, session] of sessionsRef.current) {
      if (id !== (activeId ?? "") && !session.running) sessionsRef.current.delete(id);
    }
  });
  // Whether the view is pinned to the bottom. Starts true; flips off ONLY on an
  // explicit user gesture scrolling up (wheel/touch/scrollbar drag), back on
  // when the user returns to the bottom (gesture or the jump button). Mirrored
  // in state so the "scroll to bottom" button can render.
  const stickRef = React.useRef(true);
  const [following, setFollowing] = React.useState(true);
  const setStick = React.useCallback((v: boolean) => {
    stickRef.current = v;
    setFollowing(v);
  }, []);
  // When the user sends a message, pin that new user bubble to the top of the
  // viewport (fresh-chat feel) instead of the default stick-to-bottom.
  const pinTopRef = React.useRef(false);
  // True while we're performing a programmatic scroll, so onScroll ignores the
  // resulting events (otherwise stick-state flip-flops → back-and-forth jank).
  const selfScrollRef = React.useRef(false);
  // Detects conversation switches so we can restore that tab's reading position.
  const prevActiveIdRef = React.useRef<string | undefined>(activeId);
  // Per-conversation reading position, so switching tabs doesn't throw the user
  // to the bottom. Anchored to a turn group + offset rather than raw scrollTop:
  // groups use content-visibility:auto, so absolute offsets drift as off-screen
  // groups get measured after the switch.
  const scrollMemoRef = React.useRef(new Map<string, { stick: true } | { stick: false; group: number; offset: number }>());
  const saveScrollRafRef = React.useRef(0);
  // Bumped on every user scroll gesture; an in-flight restore aborts when it changes.
  const gestureSeqRef = React.useRef(0);
  // Host-owned durable queue. UI snapshots never trigger execution.
  const queueRef = React.useRef<Map<string, (QueuedMessage & { steering?: boolean; optimisticSteering?: boolean })[]>>(new Map());
  const pendingSteeringRef = React.useRef(new Map<string, Map<string, QueuedMessage>>());
  // The last group gets a min-height = viewport so it can be pinned to the top
  // without any real spacer element (purely visual "virtual" space that grows no
  // extra scrollable height beyond one viewport). Set imperatively so it tracks
  // the scroll area size. Never applied to the first group (already at top).
  const lastGroupRef = React.useRef<HTMLDivElement>(null);
  // The group currently carrying that virtual space (tracked so clearing it
  // never has to query every group in the transcript on each frame).
  const spacedGroupRef = React.useRef<HTMLElement | null>(null);

  // Give the last group a min-height of one viewport so its user message can be
  // scrolled to the top ("virtual space") without adding real extra scroll beyond
  // one screen. Not applied to a lone first group (it already sits at the top).
  const sizeSpacer = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Clear stale virtual space from groups that are no longer last.
    const spaced = spacedGroupRef.current;
    if (spaced && spaced !== lastGroupRef.current) {
      spaced.style.minHeight = "";
      spacedGroupRef.current = null;
    }
    const group = lastGroupRef.current;
    if (!group) return;
    // Grow the last group so the max scroll position lands exactly with the
    // group's top at the viewport top — no more (no overscroll under the sticky
    // header) and no less. `trailing` = space after the group (container bottom
    // padding) and is invariant to the group's own height, so this is stable.
    const gTop = group.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    const trailing = el.scrollHeight - gTop - group.offsetHeight;
    const minH = Math.max(0, Math.round(el.clientHeight - trailing));
    const target = `${minH}px`;
    if (group.style.minHeight !== target) group.style.minHeight = target;
    spacedGroupRef.current = group;
  }, []);

  // Turn groups use content-visibility: auto, so a never-rendered group above
  // the viewport counts as a 300px placeholder until its bottom edge scrolls
  // into view; it then grows to its real height downward, shoving the content
  // being read off-screen. Native scroll anchoring can't help: it anchors to
  // that very group, whose top doesn't move. So compensate by hand — the
  // observer fires after layout but before paint, so the swap never shows.
  const groupSizerRef = React.useRef<{ host: HTMLElement; observer: ResizeObserver; heights: WeakMap<Element, number>; observed: Set<Element> } | null>(null);
  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let sizer = groupSizerRef.current;
    if (sizer?.host !== el) {
      sizer?.observer.disconnect();
      const heights = new WeakMap<Element, number>();
      const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const group = entry.target;
          const height = entry.borderBoxSize?.[0]?.blockSize ?? group.getBoundingClientRect().height;
          const before = heights.get(group);
          heights.set(group, height);
          if (before === undefined || !group.isConnected || stickRef.current) continue;
          const delta = height - before;
          if (Math.abs(delta) < 1) continue;
          const viewTop = el.getBoundingClientRect().top;
          const top = group.getBoundingClientRect().top;
          // Only groups that were (essentially) above the viewport: a group the
          // user is looking at that grows (expanding a card) must not move.
          if (top < viewTop && top + before <= viewTop + 160) el.scrollTop += delta;
        }
      });
      sizer = groupSizerRef.current = { host: el, observer, heights, observed: new Set() };
    }
    for (const group of sizer.observed) {
      if (!group.isConnected) { sizer.observer.unobserve(group); sizer.observed.delete(group); }
    }
    for (const group of el.querySelectorAll(".chat-turn-group")) {
      if (sizer.observed.has(group)) continue;
      sizer.observed.add(group);
      sizer.observer.observe(group);
    }
  });
  React.useEffect(() => () => groupSizerRef.current?.observer.disconnect(), []);

  React.useEffect(() => {
    window.addEventListener("resize", sizeSpacer);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(sizeSpacer);
    if (scrollRef.current) observer?.observe(scrollRef.current);
    return () => { window.removeEventListener("resize", sizeSpacer); observer?.disconnect(); };
  }, [sizeSpacer]);

  // Stick-to-bottom may ONLY be re-armed by an explicit user gesture that lands
  // at the bottom (wheel down / touch / scrollbar drag). Scroll *events* alone
  // are never trusted: after a send the pinned-to-top position IS the scroll
  // bottom (the spacer sizes it that way), and layout shifts (tool cards
  // collapsing, scrollTop clamping when content shrinks, trailing smooth-scroll
  // frames) fire bottom-position scroll events that used to flip follow mode
  // back on and drag the pinned message up as the run streamed.
  const draggingRef = React.useRef(false);
  // Whether the user scrolled at all since the last send (any gesture). Gates
  // the end-of-run "reveal": we only auto-scroll to the tail if they never moved.
  const userScrolledRef = React.useRef(false);
  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = () => el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    // Evaluate after the browser applies the gesture's scroll (next frame).
    const evalStick = () => requestAnimationFrame(() => { setStick(atBottom()); });
    const onWheel = (e: WheelEvent) => {
      gestureSeqRef.current++;
      userScrolledRef.current = true;
      if (e.deltaY < 0) setStick(false); // scrolling up always unsticks
      else evalStick(); // scrolling down re-arms only if it lands at the bottom
    };
    const onDown = () => { gestureSeqRef.current++; draggingRef.current = true; }; // possible scrollbar drag
    const onUp = () => { draggingRef.current = false; };
    const onTouch = () => { gestureSeqRef.current++; userScrolledRef.current = true; evalStick(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      if (event.target.closest('input, textarea, select, [contenteditable="true"], [role="combobox"]')) return;
      if (event.key === " " && event.target.closest('button, [role="button"], summary')) return;
      if (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return;
      gestureSeqRef.current++;
      userScrolledRef.current = true;
      if (["ArrowUp", "PageUp", "Home"].includes(event.key) || event.key === " " && event.shiftKey) setStick(false);
      else evalStick();
    };
    const onUnfollow = () => { userScrolledRef.current = true; pinTopRef.current = false; setStick(false); };
    window.addEventListener(UNFOLLOW_EVENT, onUnfollow);
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchmove", onTouch, { passive: true });
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("keydown", onKey);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener(UNFOLLOW_EVENT, onUnfollow);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchmove", onTouch);
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerup", onUp);
    };
  }, [setStick]);

  const restoringRef = React.useRef(false);
  const turnGroups = (el: HTMLElement) =>
    Array.from(el.querySelectorAll<HTMLElement>(".chat-turn-group")).filter((g) => g.parentElement === el);
  // Remember where the reader is in the current conversation (keyed by the
  // conversation the DOM is showing, i.e. prevActiveIdRef after a switch).
  const saveScrollPos = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el || restoringRef.current || subTabRef.current) return;
    const key = prevActiveIdRef.current ?? "";
    if (stickRef.current) { scrollMemoRef.current.set(key, { stick: true }); return; }
    const top = el.getBoundingClientRect().top;
    const groups = turnGroups(el);
    const gi = groups.findIndex((g) => g.getBoundingClientRect().bottom > top);
    if (gi < 0) return;
    scrollMemoRef.current.set(key, { stick: false, group: gi, offset: top - groups[gi].getBoundingClientRect().top });
  }, []);

  const onScroll = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!saveScrollRafRef.current) saveScrollRafRef.current = requestAnimationFrame(() => {
      saveScrollRafRef.current = 0;
      saveScrollPos();
    });
    // Ignore scroll events we triggered ourselves (prevents feedback loops that
    // make the stick-to-bottom state flip-flop → visible back-and-forth jank).
    if (selfScrollRef.current) return;
    // Scroll events alone never change follow state — layout shifts during
    // streaming (cards collapsing, clamping) fire them constantly. Only a
    // scrollbar drag (pointer held) is treated as user-driven here; wheel and
    // touch are handled by their own listeners above.
    if (!draggingRef.current) return;
    userScrolledRef.current = true;
    setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 8);
  }, [setStick]);

  // Jump-to-bottom button: scroll to the end and re-arm follow mode.
  const scrollToBottom = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setStick(true);
    selfScrollRef.current = true;
    el.scrollTo({ top: el.scrollHeight - el.clientHeight, behavior: "smooth" });
    window.setTimeout(() => { selfScrollRef.current = false; }, 450);
  }, [setStick]);

  // Returning to the main chat (close subagent tab / Back button): snap to bottom.
  // The chat list is remounted, so wait for layout (rAF) before measuring height.
  const prevSubTabRef = React.useRef<string | null>(subTab);
  React.useEffect(() => {
    const wasOpen = prevSubTabRef.current;
    prevSubTabRef.current = subTab;
    if (subTab || !wasOpen) return; // only fire on close (had a subTab, now null)
    setStick(true);
    userScrolledRef.current = false;
    pinTopRef.current = false;
    const snap = () => {
      const el = scrollRef.current;
      if (!el) return;
      selfScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      window.setTimeout(() => { selfScrollRef.current = false; }, 60);
    };
    // Two frames: after remount paints and after spacer sizing settles.
    requestAnimationFrame(() => { snap(); requestAnimationFrame(snap); });
  }, [subTab, setStick]);

  // Keep the view anchored as content changes: pin a freshly sent message to the
  // top once, otherwise follow the bottom only while the user is already there.
  // Runs after every render (streaming deltas); all scrolls are instant/idempotent
  // so re-running is cheap and never fights itself.
  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Switching conversations: cancel any pending pin and restore where the user
    // was reading in that tab (or land at the bottom if they were following).
    if (prevActiveIdRef.current !== activeId) {
      prevActiveIdRef.current = activeId;
      pinTopRef.current = false;
      const memo = scrollMemoRef.current.get(activeId ?? "");
      if (memo && !memo.stick) {
        userScrolledRef.current = true;
        setStick(false);
        sizeSpacer();
        const seq = gestureSeqRef.current;
        // Re-apply for a few frames: off-screen groups (content-visibility:auto)
        // and markdown/code blocks settle their real heights after the first pass.
        let n = 12;
        const restore = () => {
          const c = scrollRef.current;
          if (!c || gestureSeqRef.current !== seq || prevActiveIdRef.current !== activeId) { restoringRef.current = false; return; }
          const g = turnGroups(c)[memo.group];
          if (g) {
            restoringRef.current = true;
            selfScrollRef.current = true;
            c.scrollTop += g.getBoundingClientRect().top - c.getBoundingClientRect().top + memo.offset;
            selfScrollRef.current = false;
          }
          if (n-- > 0) requestAnimationFrame(restore);
          else restoringRef.current = false;
        };
        restore();
        return;
      }
      userScrolledRef.current = false;
      setStick(true);
      // Synchronous snap in the layout effect = the first painted frame is
      // already at the end (no visible travel from the top).
      selfScrollRef.current = true;
      sizeSpacer();
      el.scrollTop = el.scrollHeight;
      selfScrollRef.current = false;
      // A long transcript keeps growing after this pass (markdown, code blocks,
      // tool cards laying out), so re-snap for a few frames until it settles.
      // ponytail: frame-count heuristic; swap for a ResizeObserver if it drifts.
      let n = 12;
      const snap = () => {
        const c = scrollRef.current;
        if (!c || !stickRef.current) return;
        selfScrollRef.current = true;
        c.scrollTop = c.scrollHeight;
        selfScrollRef.current = false;
        if (n-- > 0) requestAnimationFrame(snap);
      };
      requestAnimationFrame(snap);
    }
    sizeSpacer();
    if (pinTopRef.current) {
      pinTopRef.current = false;
      // Autoscroll stays ON by default after a send: the pinned-to-top position
      // IS the scroll bottom (the spacer sizes it that way), so follow mode and
      // the pin agree. Only a manual scroll-up turns follow off.
      setStick(true);
      userScrolledRef.current = false;
      // Earlier-conversation groups precede the current ones and would match first.
      const last = el.querySelector<HTMLElement>(".chat-turn-group:not(.previous-turn-group):last-child");
      if (last) {
        const top = el.scrollTop + (last.getBoundingClientRect().top - el.getBoundingClientRect().top);
        selfScrollRef.current = true;
        el.scrollTo({ top, behavior: "smooth" });
        // Release the self-scroll guard after the smooth animation settles.
        window.setTimeout(() => { selfScrollRef.current = false; }, 450);
      }
      return;
    }
    if (stickRef.current) {
      selfScrollRef.current = true;
      el.scrollTop = el.scrollHeight; // instant; no-op when already at the bottom
      requestAnimationFrame(() => { selfScrollRef.current = false; });
    }
  });


  // The host owns and persists every transcript (live and settled). The
  // webview never sends turn snapshots back: after a reload its copy may be
  // partial, and a late snapshot would overwrite a background run's result.

  // Reconcile each session's `running` flag with the host's authoritative set of
  // in-flight runs (after a webview reload the agent may still be working).
  const markRunning = (ids?: string[]) => {
    if (!ids) return;
    const set = new Set(ids);
    for (const [id, s] of sessionsRef.current) {
      if (!id) continue;
      const live = set.has(id);
      if (live && !s.running) {
        s.running = true;
        s.turns = applyEvent(s.turns, { type: "run-status", status: "running" });
        if (!s.status.text) s.status = { text: "Thinking" };
      } else if (!live && s.running) {
        // Host no longer has this run (stop, crash, IDE reopen) — clear Working.
        s.running = false;
        s.pause = undefined;
        s.status = { text: "" };
        s.turns = forceSettleOpenWork(closeTrailingThinking(s.turns), "cancelled");
      }
    }
  };

  // Seed a session's turns from persisted data without clobbering a live run.
  const seedSession = (id: string | undefined, persisted: Turn[], usedTokens?: number, running = false) => {
    if (!id) return;
    // Stale "running" tools left on disk after IDE close → settle them.
    const restored = restoreTurns(persisted, running);
    const clean = running ? applyEvent(restored, { type: "run-status", status: "running" }) : restored;
    const s = sessionsRef.current.get(id);
    if (!s) {
      sessionsRef.current.set(id, { turns: clean, running, status: { text: running ? "Working" : "" }, usedTokens });
    } else {
      // The host owns live snapshots as well as persisted history.
      s.running = running;
      s.turns = clean;
      if (usedTokens !== undefined) s.usedTokens = usedTokens;
    }
  };

  React.useEffect(() => {
    // rAF-batch stream-driven re-renders so tool/args/text deltas don't thrash React.
    let raf = 0;
    const scheduleForce = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        force();
      });
    };
    const handler = (event: MessageEvent<InMessage>) => {
      const msg = event.data;
      switch (msg.type) {
        case "initialState": {
          setWorkspaceRoot(msg.workspaceRoot);
          setApprovalPolicy(msg.approvalPolicy);
          const initMode = msg.mode || "agent";
          const initModel = msg.selectedModel || "";
          initialModeRef.current = initMode;
          initialModelRef.current = initModel;
          const activeKey = msg.activeId ?? "";
          const initialTabs = msg.workspaceState
            ? [...new Set([...msg.workspaceState.openTabs, ...msg.activeId ? [msg.activeId] : []])]
            : msg.activeId ? [msg.activeId] : [];
          tabModelsRef.current = new Map(Object.entries(msg.workspaceState?.models ?? {}));
          tabModesRef.current = new Map(Object.entries(msg.workspaceState?.modes ?? {}));
          for (const t of [...initialTabs, activeKey]) {
            if (!tabModelsRef.current.has(t) && initModel) tabModelsRef.current.set(t, initModel);
            if (!tabModesRef.current.has(t)) tabModesRef.current.set(t, initMode);
          }
          const resolvedModel = tabModelsRef.current.get(activeKey) ?? initModel;
          const resolvedMode = tabModesRef.current.get(activeKey) ?? initMode;
          selectedModelRef.current = resolvedModel;
          modeRef.current = resolvedMode;
          setMode(resolvedMode);
          setSelectedModel(resolvedModel);
          oauthAccountIdRef.current = msg.oauthAccountId ?? "";
          setOauthAccountId(oauthAccountIdRef.current);
          if (msg.oauthAccounts) setOauthAccounts(msg.oauthAccounts);
          seedSession(msg.activeId, msg.turns || [], msg.usedTokens, msg.runningConvIds?.includes(msg.activeId ?? "") ?? false);
          if (msg.activeId) sessionFor(msg.activeId).previous = msg.previous?.length ? msg.previous : undefined;
          markRunning(msg.runningConvIds);
          for (const s of sessionsRef.current.values()) s.pause = undefined;
          for (const [id, state] of msg.pausedConvIds ?? []) sessionFor(id).pause = state;
          setActiveId(msg.activeId);
          setPersonas(msg.personas || []);
          setPersonaId(msg.activePersonaId || "default");
          setHasProviders(!!msg.hasProviders);
          if (msg.teams) setTeams(msg.teams);
          if (msg.activeTeamIds) setActiveTeamIds(msg.activeTeamIds);
          if (msg.refineModel !== undefined) setRefineModel(msg.refineModel);
          const nextPerTabDrafts = msg.uiPrefs ? msg.uiPrefs.perTabDrafts !== false : true;
          if (msg.uiPrefs) setUiPrefs({ ...msg.uiPrefs, perTabDrafts: nextPerTabDrafts });
          if (msg.workspaceState) {
            const loadedDrafts = new Map(Object.entries(msg.workspaceState.drafts));
            if (nextPerTabDrafts && loadedDrafts.has(SHARED_DRAFT) && !loadedDrafts.has(activeKey)) {
              loadedDrafts.set(activeKey, loadedDrafts.get(SHARED_DRAFT)!);
              loadedDrafts.delete(SHARED_DRAFT);
            }
            draftsRef.current = loadedDrafts;
            setOpenTabs(initialTabs);
            setHistoryOpen(msg.workspaceState.historyPanelOpen === true);
            setHistoryWidth(msg.workspaceState.historyPanelWidth);
            setDraftTick();
          } else if (msg.activeId) setOpenTabs((t) => t.includes(msg.activeId!) ? t : [...t, msg.activeId!]);
          workspaceReady.current = true;
          force();
          break;
        }
        case "workflowState": {
          const next = new Map<string, (QueuedMessage & { steering?: boolean; optimisticSteering?: boolean })[]>();
          const ids = new Set([...Object.keys(msg.queues), ...Object.keys(msg.steeringQueues ?? {}), ...pendingSteeringRef.current.keys()]);
          for (const id of ids) {
            const rows = [...msg.queues[id] ?? []] as (QueuedMessage & { steering?: boolean; optimisticSteering?: boolean })[];
            const previous = queueRef.current.get(id) ?? [];
            const mailbox = msg.steeringQueues?.[id] ?? [];
            const waiting = new Map((pendingSteeringRef.current.get(id) ?? new Map()).entries());
            for (const item of mailbox) waiting.set(item.id, item);
            for (const item of waiting.values()) {
              if (rows.some(row => row.id === item.id)) continue;
              const index = previous.findIndex(row => row.id === item.id);
              rows.splice(index < 0 ? rows.length : Math.min(index, rows.length), 0, {
                ...item, steering: mailbox.some(entry => entry.id === item.id),
                optimisticSteering: !mailbox.some(entry => entry.id === item.id),
              });
            }
            next.set(id, rows);
          }
          queueRef.current = next;
          setGoals(msg.goals);
          force();
          break;
        }
        case "queueSteeringResult":
          pendingSteeringRef.current.get(msg.convId)?.delete(msg.requestId);
          if (!msg.accepted) queueRef.current.set(msg.convId, (queueRef.current.get(msg.convId) ?? [])
            .filter(item => item.id !== msg.requestId || !item.optimisticSteering));
          force();
          break;
        case "conversationSearchResults":
          setHistoryResults({ requestId: msg.requestId, list: msg.list });
          break;
        case "resendEstimate":
          setPreviousPrompt((p) => p && p.requestId === msg.requestId
            ? { ...p, estimate: { tokens: msg.tokens, cacheWarm: msg.cacheWarm, changes: msg.changes, missing: msg.missing } } : p);
          break;
        case "conversationRedirected": {
          // The optimistic turn added to the old chat belongs to the continuation.
          const old = sessionFor(msg.from);
          old.turns = msg.fromTurns ?? old.turns;
          old.running = false;
          old.status = { text: "" };
          setOpenTabs((tabs) => [...new Set(tabs.map((id) => (id === msg.from ? msg.to : id)))]);
          force();
          break;
        }
        case "requestAccepted":
          if (msg.created) {
            const pending = sessionsRef.current.get("");
            if (pending) { sessionsRef.current.set(msg.convId, pending); sessionsRef.current.delete(""); }
            const m = tabModelsRef.current.get("");
            if (m !== undefined) { tabModelsRef.current.set(msg.convId, m); tabModelsRef.current.delete(""); }
            const md = tabModesRef.current.get("");
            if (md !== undefined) { tabModesRef.current.set(msg.convId, md); tabModesRef.current.delete(""); }
            activeIdRef.current = msg.convId;
            setActiveId(msg.convId);
            setOpenTabs((tabs) => [...new Set([...tabs.filter((id) => id !== ""), msg.convId])]);
          }
          break;
        case "steeringAccepted":
          sessionFor(msg.convId).status = { text: "Update will apply at the next agent step" };
          force();
          break;
        case "queueDraft": {
          const key = uiPrefsRef.current.perTabDrafts !== false ? msg.convId : SHARED_DRAFT;
          draftsRef.current.set(key, msg.draft);
          if (activeIdRef.current === msg.convId) setDraft(msg.draft);
          setDraftTick();
          break;
        }
        case "subagentCheckpointPrompt":
          setSubagentCheckpoints((all) => {
            const list = (all[msg.convId] ?? []).filter(p => p.id !== (msg.prompt?.id ?? msg.id));
            const next = msg.prompt ? [...list, msg.prompt] : list;
            const { [msg.convId]: _old, ...rest } = all;
            return next.length ? { ...rest, [msg.convId]: next } : rest;
          });
          break;
        case "checkpointPrompt":
          setCheckpointPrompts((all) => {
            const { [msg.convId]: _closed, ...rest } = all;
            return msg.prompt ? { ...rest, [msg.convId]: msg.prompt } : rest;
          });
          break;
        case "runPause": {
          const s = sessionFor(msg.convId);
          s.pause = msg.state === "off" ? undefined : msg.state;
          if (s.running && !s.status.error) {
            if (msg.state === "paused") s.status = { text: "Paused" };
            else if (msg.state === "off" && s.status.text === "Paused") s.status = { text: "Planning next moves" };
          }
          if (msg.convId === activeIdRef.current) force();
          break;
        }
        case "modelSelected": {
          const fallbackModel = msg.model || "";
          const activeKey = activeIdRef.current ?? "";
          tabModelsRef.current.set(activeKey, fallbackModel);
          selectedModelRef.current = fallbackModel;
          setSelectedModel(fallbackModel); // auto hidden for now
          break;
        }
        case "accountSelected": {
          if (msg.convId !== activeIdRef.current) break;
          oauthAccountIdRef.current = msg.accountId;
          setOauthAccountId(msg.accountId);
          break;
        }
        case "configState":
          if (msg.approvalPolicy) setApprovalPolicy(msg.approvalPolicy);
          setPersonas(msg.personas || []);
          setHasProviders(!!msg.hasProviders);
          if (msg.teams) setTeams(msg.teams);
          if (msg.activeTeamIds) setActiveTeamIds(msg.activeTeamIds);
          if (msg.refineModel !== undefined) setRefineModel(msg.refineModel);
          if (msg.oauthAccounts) setOauthAccounts(msg.oauthAccounts);
          if (msg.uiPrefs) setUiPrefs({ ...msg.uiPrefs, perTabDrafts: msg.uiPrefs.perTabDrafts !== false });
          // Only follow the global default persona for brand-new (empty) chats.
          if (sessionFor(activeIdRef.current).turns.length === 0) setPersonaId(msg.activePersonaId || "default");
          break;
        case "modelsFetched":
          setModels(msg.models || []);
          if (msg.modelList) setModelList(msg.modelList);
          break;
        case "pendingChanges":
          setPendingChanges(msg.changes || []);
          break;
        case "conversations":
          setConversations(msg.list || []);
          { const ids = new Set((msg.list || []).map((c: ConversationSummary) => c.id));
            setOpenTabs((t) => t.filter((id) => id === "" || ids.has(id)));
            // Keep the "" pending session (brand-new chat awaiting its id).
            for (const k of [...sessionsRef.current.keys()]) if (k !== "" && !ids.has(k)) sessionsRef.current.delete(k);
            for (const k of [...scrollMemoRef.current.keys()]) if (k !== "" && !ids.has(k)) scrollMemoRef.current.delete(k);
          }
          if (msg.activeId) setOpenTabs((t) => t.includes(msg.activeId!) ? t : [...t, msg.activeId!]);
          markRunning(msg.runningConvIds);
          break;
        case "modelOutputEdited": {
          const s = sessionsRef.current.get(msg.convId);
          if (s && !s.running) s.turns = msg.turns;
          if (msg.convId === activeIdRef.current) force();
          break;
        }
        case "loadConversation": {
          setWorkspaceRoot(msg.workspaceRoot);
          if (!msg.activeId) sessionsRef.current.set("", { turns: [], running: false, status: { text: "" } });
          else {
            seedSession(msg.activeId, msg.turns || [], msg.usedTokens, msg.running === true);
            sessionFor(msg.activeId).previous = msg.previous?.length ? msg.previous : undefined;
          }
          const nextKey = msg.activeId ?? "";
          const turnModel = [...(msg.turns ?? [])].reverse().find((t): t is UserTurn => t.role === "user" && !!t.model)?.model;
          const turnMode = [...(msg.turns ?? [])].reverse().find((t): t is UserTurn => t.role === "user" && !!t.mode)?.mode as Mode | undefined;
          const nextModel = tabModelsRef.current.get(nextKey) ?? msg.selectedModel ?? turnModel ?? initialModelRef.current ?? selectedModelRef.current;
          const nextMode: Mode = tabModesRef.current.get(nextKey) ?? msg.mode ?? turnMode ?? initialModeRef.current ?? modeRef.current;
          if (nextModel) tabModelsRef.current.set(nextKey, nextModel);
          if (nextMode) tabModesRef.current.set(nextKey, nextMode);
          selectedModelRef.current = nextModel;
          modeRef.current = nextMode;
          setSelectedModel(nextModel);
          setMode(nextMode);
          oauthAccountIdRef.current = msg.oauthAccountId ?? "";
          setOauthAccountId(oauthAccountIdRef.current);
          setActiveId(msg.activeId);
          if (msg.personaId) setPersonaId(msg.personaId);
          setOpenTabs((t) => {
            let next = t;
            if (msg.activeId && !next.includes(msg.activeId)) next = [...next, msg.activeId];
            // Brand-new chat (no id yet): show a New Chat tab.
            if (!msg.activeId && !next.includes("")) next = [...next, ""];
            // Drop empty New Chat tab when leaving it for a real conversation (draft keeps it).
            if (msg.activeId && next.includes("") && !hasDraft("")) next = next.filter((id) => id !== "");
            return next;
          });
          force();
          break;
        }
        case "runStarted": {
          // First message in a brand-new chat: migrate the pending (id-less) session.
          if (msg.created) {
            const pending = sessionsRef.current.get("") ;
            if (pending) { sessionsRef.current.set(msg.convId, pending); sessionsRef.current.delete(""); }
            const queued = queueRef.current.get("");
            if (queued) { queueRef.current.set(msg.convId, queued); queueRef.current.delete(""); }
            const d = draftsRef.current.get("");
            if (d) { draftsRef.current.set(msg.convId, d); draftsRef.current.delete(""); }
            const m = tabModelsRef.current.get("");
            if (m !== undefined) { tabModelsRef.current.set(msg.convId, m); tabModelsRef.current.delete(""); }
            const md = tabModesRef.current.get("");
            if (md !== undefined) { tabModesRef.current.set(msg.convId, md); tabModesRef.current.delete(""); }
            if (!activeIdRef.current) {
              activeIdRef.current = msg.convId;
              setActiveId(msg.convId);
            }
            setOpenTabs((t) => {
              const next = t.filter((id) => id !== "");
              return next.includes(msg.convId) ? next : [...next, msg.convId];
            });
          }
          const s = sessionFor(msg.convId);
          if (msg.turns) s.turns = msg.turns;
          s.running = true;
          s.turns = applyEvent(s.turns, { type: "run-status", status: "running" });
          s.status = { text: "Thinking" };
          force();
          break;
        }
        case "error": {
          const s = sessionFor(msg.convId ?? activeIdRef.current);
          s.running = false;
          s.turns = applyEvent(s.turns, { type: "run-status", status: "error" });
          s.status = { text: "Error: " + msg.message, error: true };
          force();
          break;
        }
        case "questionAnswered": {
          const s = sessionFor(msg.convId);
          s.turns = setQuestionAnswers(s.turns, msg.callId, msg.answers);
          force();
          break;
        }
        case "approvalRequest":
          setApprovals((a) => {
            const list = a[msg.convId] || [];
            if (list.some((r) => r.requestId === msg.request.requestId)) return a;
            return { ...a, [msg.convId]: [...list, msg.request] };
          });
          break;
        case "approvalResolved":
          setApprovals((a) => ({ ...a, [msg.convId]: (a[msg.convId] || []).filter((r) => r.requestId !== msg.requestId) }));
          break;
        case "agentEvent": {
          const ev = msg.event;
          const s = sessionFor(msg.convId);
          const settled = ev.type === "run-status" && (ev.status === "finished" || ev.status === "cancelled" || ev.status === "error");
          if (ev.type === "run-status") {
            s.turns = applyEvent(s.turns, ev);
            s.status = { text: ev.status === "running" ? "Planning next moves" : ev.status === "finished" ? "" : ev.status };
            if (settled) {
              const wasRunning = s.running;
              s.running = false;
              s.pause = undefined;
              if (wasRunning && ev.status === "finished" && uiPrefsRef.current.completionSound) playCompletionSound();
              // Close open thinking + cancel any still-spinning tools/subagents.
              s.turns = forceSettleOpenWork(
                closeTrailingThinking(s.turns),
                ev.status === "error" ? "error" : "cancelled",
              );
            }
          } else {
            s.turns = applyEvent(s.turns, ev);
            if (ev.type === "user-steering" && ev.requestId) {
              pendingSteeringRef.current.get(msg.convId)?.delete(ev.requestId);
              queueRef.current.set(msg.convId, (queueRef.current.get(msg.convId) ?? []).filter(item => item.id !== ev.requestId));
            }
            if (ev.type === "thinking-delta") s.status = { text: "Thinking" };
            else if (ev.type === "text-delta") s.status = { text: "Generating" };
            else if (ev.type === "tool-call-started") s.status = { text: capitalize(toolLabel(ev.name)) };
            else if (ev.type === "tool-call-args") {/* keep current tool label while args stream */}
            else if (ev.type === "tool-call-completed") s.status = { text: "Planning next moves" };
            else if (ev.type === "retry") s.status = { text: `Retrying (${ev.attempt}/${ev.max})…` };
            else if (ev.type === "usage" && (!ev.source || ev.source === "parent")) s.usedTokens = ev.totalTokens;
            else if (ev.type === "compaction") s.status = { text: ev.status === "running" ? "Summarizing conversation" : ev.paused ? "Waiting for your decision" : "Planning next moves" };
            else if (ev.type === "shell-notify") s.status = { text: ev.message, tasks: ev.tasks };
            else if (ev.type === "error") {
              // The host records the error block in its own transcript.
              s.status = { text: "Error: " + ev.message, error: true };
            } else if (ev.type === "mode-changed") {
              const targetKey = msg.convId ?? activeIdRef.current ?? "";
              tabModesRef.current.set(targetKey, ev.mode);
              if (targetKey === (activeIdRef.current ?? "")) {
                modeRef.current = ev.mode;
                setMode(ev.mode);
              }
              post({ type: "setMode", mode: ev.mode, ...(msg.convId ? { convId: msg.convId } : {}) });
            }
          }
          // Background runs update their session without rerendering the visible
          // transcript on every token. Settling still updates the tab indicator.
          if (msg.convId !== activeIdRef.current && !settled) break;
          // Immediate paint on settle / tool complete; coalesce stream deltas.
          if (
            settled ||
            ev.type === "tool-call-completed" ||
            ev.type === "tool-call-started" ||
            ev.type === "user-steering" ||
            ev.type === "retry" ||
            ev.type === "compaction" ||
            ev.type === "checkpoint" ||
            ev.type === "error" ||
            ev.type === "run-result"
          ) {
            force();
          } else {
            scheduleForce();
          }
          break;
        }
      }
    };
    window.addEventListener("message", handler);
    post({ type: "ready" });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("message", handler);
    };
  }, []);

  const sendNow = React.useCallback((convId: string | undefined, text: string, attachments?: Attachment[], model?: string, mode2?: Mode) => {
    const s = sessionFor(convId);
    if (!s.running && !(queueRef.current.get(convId ?? "") ?? []).some(item => item.status !== "running")) {
      s.turns = [...s.turns, { role: "user", text, attachments, model, mode: mode2 }];
      s.running = true;
      s.turns = applyEvent(s.turns, { type: "run-status", status: "running" });
    }
    pinTopRef.current = true;
    force();
    // The host applies the account only to a chat this send creates; existing chats already hold their pick.
    post({ ...sendMessageIntent(convId, text, attachments, model, mode2), requestId: crypto.randomUUID(), ...(oauthAccountIdRef.current ? { oauthAccountId: oauthAccountIdRef.current } : {}) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onSubmit = (text: string, attachments: Attachment[]) => {
    sendNow(activeIdRef.current, text, attachments.length ? attachments : undefined, selectedModel, mode);
  };

  // Queue item actions.
  const queued = (queueRef.current.get(activeId ?? "") ?? []).filter((item) => item.status !== "running");
  const isQueuedSteering = (item: typeof queued[number]) => !!item.steering || !!pendingSteeringRef.current.get(activeId ?? "")?.has(item.id);
  const removeQueued = (i: number) => {
    const item = queued[i];
    if (activeId && item && !isQueuedSteering(item)) post({ type: "queueAction", convId: activeId, id: item.id, action: "remove" });
  };
  const editQueued = (i: number) => {
    const item = queued[i];
    if (activeId && item && !isQueuedSteering(item)) post({ type: "queueAction", convId: activeId, id: item.id, action: "edit" });
  };
  const runQueuedNow = (i: number, model?: string, account?: string) => {
    const item = queued[i];
    if (activeId && item && !isQueuedSteering(item)) post({ type: "queueAction", convId: activeId, id: item.id, action: "run", ...(model ? { model } : {}), ...(account !== undefined ? { account } : {}) });
  };
  const resume429QueuedNow = (i: number, model?: string, account?: string) => {
    const item = queued[i];
    if (activeId && item && !isQueuedSteering(item)) post({ type: "queueAction", convId: activeId, id: item.id, action: "resume429", ...(model ? { model } : {}), ...(account !== undefined ? { account } : {}) });
  };
  const steerQueued = (item: QueuedMessage) => {
    if (activeId && isRunning && item.status === "queued" && item.text.trim() && !item.attachments?.length) {
      const pending = pendingSteeringRef.current.get(activeId) ?? new Map<string, QueuedMessage>();
      if (pending.has(item.id) || queueRef.current.get(activeId)?.find(row => row.id === item.id)?.steering) return;
      pending.set(item.id, item);
      pendingSteeringRef.current.set(activeId, pending);
      force();
      post({ type: "queueAction", convId: activeId, id: item.id, action: "steer" });
    }
  };

  // Edits are only dismissed explicitly (Cancel button / Esc) so clicking
  // elsewhere never discards what the user typed.
  const startEdit = (index: number, _turn: UserTurn) => {
    if (isRunning) return;
    setPreviousEditing(null);
    setEditingIndex(index);
  };

  // Resend an edited earlier message. If there are file changes below it, ask the
  // user whether to revert them first; otherwise resend straight away.
  const requestEditSubmit = (index: number, text: string, attachments: Attachment[]) => {
    if (isRunning) return;
    if (changesSince(pendingChanges, index).length > 0) {
      setRevertPrompt({ index, text, attachments });
    } else {
      commitEdit(index, text, attachments, false);
    }
  };

  // Revert to a message: drop it + everything after, put its text back into the
  // bottom composer as an unsent draft.
  const requestRevert = (index: number, turn: UserTurn) => {
    if (isRunning) return;
    if (changesSince(pendingChanges, index).length > 0) {
      setRevertPrompt({ index, text: turn.text, attachments: turn.attachments ?? [], restore: true });
    } else {
      restoreMessage(index, turn.text, turn.attachments ?? [], false);
    }
  };

  const restoreMessage = (index: number, text: string, attachments: Attachment[], revertFiles: boolean) => {
    const s = sessionFor(activeIdRef.current);
    if (s.running) return;
    s.turns = s.turns.slice(0, index);
    setDraft({ text, attachments: attachments.length ? attachments : undefined });
    setRevertPrompt(null);
    setEditingIndex(null);
    force();
    post({ type: "revertToMessage", index, revertFiles });
  };

  const commitEdit = (index: number, text: string, attachments: Attachment[], revertFiles: boolean) => {
    const s = sessionFor(activeIdRef.current);
    if (s.running) return;
    // Drop this turn and everything after it, then append the edited message.
    s.turns = [...s.turns.slice(0, index), { role: "user", text, attachments: attachments.length ? attachments : undefined, model: selectedModel, mode }];
    s.running = true;
    s.turns = applyEvent(s.turns, { type: "run-status", status: "running" });
    s.status = { text: "Starting" };
    setEditingIndex(null);
    setRevertPrompt(null);
    pinTopRef.current = true;
    force();
    post({ type: "sendMessage", convId: activeIdRef.current ?? null, text, attachments: attachments.length ? attachments : undefined, fromIndex: index, model: selectedModel, mode, revertFiles });
  };

  const renderEditComposer = (focusKey: string, turn: UserTurn, onSubmit: (text: string, attachments: Attachment[]) => void, onCancel: () => void) => (
    <Composer
      editing
      initialText={turn.text}
      initialAttachments={turn.attachments}
      focusKey={focusKey}
      mode={mode}
      onMode={(m) => selectTabMode(m)}
      teams={teams}
      activeTeamIds={activeTeamIds}
      onTeams={(ids) => {
        setActiveTeamIds(ids);
        post({ type: "setActiveTeams", teamIds: ids });
      }}
      models={models}
      modelList={modelList}
      selectedModel={selectedModel}
      onSelectModel={(m) => selectTabModel(m)}
      oauthAccounts={oauthAccounts}
      oauthAccountId={oauthAccountId}
      onSelectAccount={composerOnSelectAccount}
      onSaveModelOptions={(modelId, options) => {
        setModelList((prev) => prev.map((m) => (m.id === modelId ? { ...m, options } : m)));
        post({ type: "saveModelOptions", modelId, options });
      }}
      onResetModelOptions={(modelId) => post({ type: "resetModelOptions", modelId })}
      refineModel={refineModel}
      onRefineModel={composerOnRefineModel}
      isRunning={isRunning}
      onSubmit={onSubmit}
      onCancel={onCancel}
      onCancelEdit={onCancel}
      submitWithCtrlEnter={uiPrefs.submitWithCtrlEnter}
    />
  );

  // Earlier conversations of the chain: same actions, but they leave the current
  // conversation, so the user confirms first (edit/resend also shows the cost).
  const askPrevious = (convId: string, index: number, text: string, attachments: Attachment[], restore?: boolean) => {
    if (isRunning) return;
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setPreviousPrompt({ convId, index, text, attachments, restore, requestId });
    post({ type: "estimateResend", requestId, convId, index, text });
  };
  const commitPrevious = (revertFiles: boolean) => {
    const p = previousPrompt;
    if (!p || isRunning || !activeIdRef.current) return;
    const s = sessionFor(activeIdRef.current);
    if (s.running) return;
    setPreviousPrompt(null);
    setPreviousEditing(null);
    post({ type: "editPrevious", fromConvId: activeIdRef.current, convId: p.convId, fromIndex: p.index, text: p.text,
      attachments: p.attachments.length ? p.attachments : undefined, model: selectedModel, account: oauthAccountIdRef.current, mode, revertFiles, restore: p.restore });
  };
  const onPreviousEdit = useStableCallback((convId: string, index: number) => { if (!isRunning) { setEditingIndex(null); setPreviousEditing({ convId, index }); } });
  const onPreviousResend = useStableCallback((convId: string, index: number, turn: UserTurn) => askPrevious(convId, index, turn.text, turn.attachments ?? []));
  const onPreviousRevert = useStableCallback((convId: string, index: number, turn: UserTurn) => askPrevious(convId, index, turn.text, turn.attachments ?? [], true));
  const onPreviousRetry = useStableCallback((convId: string, index: number) => {
    const conv = previous?.find((c) => c.id === convId);
    for (let preceding = index - 1; conv && preceding >= 0; preceding--) {
      const turn = conv.turns[preceding];
      if (turn.role === "user") { askPrevious(convId, preceding, turn.text, turn.attachments ?? []); return; }
    }
  });

  const onPreviousFork = useStableCallback((convId: string, index: number) => post({ type: "forkConversation", id: convId, atIndex: index }));

  const retryResponse = (index: number) => {
    for (let preceding = index - 1; preceding >= 0; preceding--) {
      const turn = turns[preceding];
      if (turn.role === "user") {
        requestEditSubmit(preceding, turn.text, turn.attachments ?? []);
        return;
      }
    }
  };

  const selectTabMode = React.useCallback((m: Mode) => {
    const currentKey = activeIdRef.current ?? "";
    for (const t of openTabsRef.current) {
      if (t !== currentKey && !tabModesRef.current.has(t)) {
        tabModesRef.current.set(t, initialModeRef.current || modeRef.current);
      }
    }
    tabModesRef.current.set(currentKey, m);
    modeRef.current = m;
    setMode(m);
    post({ type: "setMode", mode: m, ...(activeIdRef.current ? { convId: activeIdRef.current } : {}) });
    if (workspaceReady.current) {
      post({ type: "updateChatWorkspace", state: { modes: Object.fromEntries(tabModesRef.current) } });
    }
  }, []);

  const selectTabModel = React.useCallback((m: string) => {
    const currentKey = activeIdRef.current ?? "";
    for (const t of openTabsRef.current) {
      if (t !== currentKey && !tabModelsRef.current.has(t) && (initialModelRef.current || selectedModelRef.current)) {
        tabModelsRef.current.set(t, initialModelRef.current || selectedModelRef.current);
      }
    }
    tabModelsRef.current.set(currentKey, m);
    selectedModelRef.current = m;
    setSelectedModel(m);
    post({ type: "selectModel", model: m, ...(activeIdRef.current ? { convId: activeIdRef.current } : {}) });
    if (workspaceReady.current) {
      post({ type: "updateChatWorkspace", state: { models: Object.fromEntries(tabModelsRef.current) } });
    }
  }, []);

  // Switch to agent mode and kick off implementation of a written plan.
  // Stable identity so memoized tool cards aren't invalidated every frame.
  const onImplement = React.useCallback((planPath: string) => {
    selectTabMode("agent");
    const text = planPath
      ? `Implement the plan in \`${planPath}\`. Read it first, then execute every step. Keep going until it is fully done.`
      : "Implement the plan you just wrote. Execute every step until it is fully done.";
    const s = sessionFor(activeIdRef.current);
    s.turns = [...s.turns, { role: "user", text }];
    pinTopRef.current = true;
    force();
    post(sendMessageIntent(activeIdRef.current, text, undefined, undefined, "agent"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectTabMode]);

  const onOpenSubagent = React.useCallback((id: string) => setSubTab(id), []);

  // Locate the subagent (task) ToolBlock for the open sub-tab.
  const findSub = (callId: string): import("./types").ToolBlock | undefined => {
    for (const t of turns) {
      if (t.role !== "assistant") continue;
      for (const b of t.blocks) {
        if (b.kind === "tool" && b.callId === callId) return b;
      }
    }
    return undefined;
  };
  const subBlock = subTab ? findSub(subTab) : undefined;
  // Pending approvals for the active conversation, keyed by tool callId so
  // the prompt renders directly on its tool card. Requests without a callId
  // (e.g. beforeSubmit) fall back to the bottom stack.
  const activeApprovals = approvals[activeId ?? ""] || NO_APPROVALS;
  const approvalsByCall = React.useMemo(() => {
    const m: Record<string, ApprovalRequestInfo> = {};
    for (const r of activeApprovals) if (r.callId) m[r.callId] = r;
    return m;
  }, [activeApprovals]);
  // Nested tool approvals → parent Task callId (shown on the subagent card).
  const approvalsByTask = React.useMemo(() => {
    if (!activeApprovals.length) return NO_TASK_APPROVALS;
    const m: Record<string, ApprovalRequestInfo[]> = {};
    for (const r of activeApprovals) {
      if (!r.callId) continue;
      const parent = parentTaskCallId(turns, r.callId);
      if (!parent) continue;
      (m[parent] ??= []).push(r);
    }
    return m;
  }, [activeApprovals, turns]);
  const orphanApprovals = activeApprovals.filter((r) => !r.callId);
  // If the sub-tab's block vanished (new conversation loaded), drop back to parent.
  React.useEffect(() => {
    if (subTab && !subBlock) setSubTab(null);
  }, [subTab, subBlock]);

  const closeTab = (id: string) => {
    if (uiPrefsRef.current.perTabDrafts !== false) draftsRef.current.delete(id);
    tabModelsRef.current.delete(id);
    tabModesRef.current.delete(id);
    setOpenTabs((tabs) => {
      const next = tabs.filter((t) => t !== id);
      // If we closed the active tab, switch to another or start fresh
      const wasActive = id === activeId || (id === "" && !activeId);
      if (wasActive) {
        const idx = tabs.indexOf(id);
        const fallback = next[Math.min(idx, next.length - 1)];
        if (fallback !== undefined) {
          if (fallback === "") post({ type: "newConversation" });
          else post({ type: "selectConversation", id: fallback });
        } else {
          // No tabs left → new conversation
          post({ type: "newConversation" });
        }
      }
      return next;
    });
  };

  // Stable handlers for memoized transcript messages (always the latest closure).
  const onUserEdit = useStableCallback((index: number, turn: UserTurn) => startEdit(index, turn));
  const onUserResend = useStableCallback((index: number, turn: UserTurn) => requestEditSubmit(index, turn.text, turn.attachments ?? []));
  const onUserRevert = useStableCallback((index: number, turn: UserTurn) => requestRevert(index, turn));
  const onRetryResponse = useStableCallback((index: number) => retryResponse(index));
  const onForkResponse = useStableCallback((index: number) => {
    if (activeIdRef.current) post({ type: "forkConversation", id: activeIdRef.current, atIndex: index });
  });
  const onPreviewImage = React.useCallback((images: Attachment[], id: string) => setImagePreview({ images, activeId: id }), []);

  // Stable handlers for the memoized bottom composer (always the latest closure).
  const composerOnMode = useStableCallback((m: Mode) => selectTabMode(m));
  const composerOnTeams = useStableCallback((ids: string[]) => {
    setActiveTeamIds(ids);
    post({ type: "setActiveTeams", teamIds: ids });
  });
  const composerOnRefineModel = useStableCallback((model: string) => {
    setRefineModel(model);
    post({ type: "setRefineModel", model });
  });
  const composerOnSelectModel = useStableCallback((m: string) => selectTabModel(m));
  const composerOnSelectAccount = useStableCallback((accountId: string) => {
    oauthAccountIdRef.current = accountId;
    setOauthAccountId(accountId);
    post({ type: "selectAccount", accountId, ...(activeIdRef.current ? { convId: activeIdRef.current } : {}) });
  });
  const composerOnSaveModelOptions = useStableCallback((modelId: string, options: ModelOption[]) => {
    setModelList((prev) => prev.map((m) => (m.id === modelId ? { ...m, options } : m)));
    post({ type: "saveModelOptions", modelId, options });
  });
  const composerOnResetModelOptions = useStableCallback((modelId: string) => post({ type: "resetModelOptions", modelId }));
  const composerOnRunNextQueued = useStableCallback(() => runQueuedNow(queued.findIndex(item => !isQueuedSteering(item))));
  const composerOnTabDraft = useStableCallback((d: ComposerDraft) => setTabDraft(draftKey, d));
  // The quote lives beside the draft, never inside it, so typed text is untouched.
  const replyToSelection = useStableCallback((text: string) => {
    setReplyQuotes(quotes => ({ ...quotes, [draftKey]: text }));
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>('.editor[aria-label="Message OpenCursor"]')?.focus());
  });
  const clearReplyQuote = useStableCallback(() => setReplyQuotes(quotes => {
    if (!(draftKey in quotes)) return quotes;
    const next = { ...quotes };
    delete next[draftKey];
    return next;
  }));
  const composerOnSubmit = useStableCallback((text: string, attachments: Attachment[]) => {
    setDraft(null);
    draftsRef.current.delete(draftKey);
    post({ type: "updateChatWorkspace", state: { drafts: Object.fromEntries(draftsRef.current) } });
    onSubmit(text, attachments);
  });
  const composerOnCancel = useStableCallback(() => post({ type: "cancelRun", convId: activeId }));
  const composerOnTogglePause = useStableCallback(() => post({ type: "setPause", convId: activeId, paused: !pause }));
  const composerOnCreateCheckpoint = useStableCallback(() => post({ type: "createCheckpoint", convId: activeId }));

  return (
    <ModelPickerContext.Provider value={{ models, modelList, selectedModel, oauthAccounts, oauthAccountId, onSaveModelOptions: composerOnSaveModelOptions, onResetModelOptions: composerOnResetModelOptions }}>
    <div className={"app" + (uiPrefs.chatTextSize !== "default" ? ` text-${uiPrefs.chatTextSize}` : "")}>
      <div className="chat-header">
        <div
          className="tab-bar"
          ref={tabBarRef}
          onWheel={(e) => {
            if (e.deltaY === 0) return;
            e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {openTabs.map((tabId) => {
            const c = tabId ? conversations.find((x) => x.id === tabId) : undefined;
            const title = c ? c.title : "New Chat";
            const isActive = tabId === "" ? !activeId && !subTab : tabId === activeId && !subTab;
            return (
              <div
                key={tabId || "new"}
                className={"tab" + (isActive ? " active" : "") + (tabReorder.draggingId === tabId ? " dragging" : "")}
                data-tab-id={tabId}
                onPointerDown={(e) => tabReorder.onPointerDown(e, tabId)}
                onClick={() => {
                  if (tabReorder.consumeClick()) return;
                  if (subTab) setSubTab(null);
                  if (tabId === "") {
                    if (activeId) post({ type: "newConversation" });
                  } else if (tabId !== activeId) {
                    post({ type: "selectConversation", id: tabId });
                  }
                }}
                onMouseDown={(e) => {
                  // middle-click closes tab (not delete)
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTab(tabId);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabMenu(tabId ? { id: tabId, x: e.clientX, y: e.clientY } : null);
                }}
              >
                {tabId !== activeId && sessionsRef.current.get(tabId)?.running && <span className="status-spinner tab-spin" />}
                <span className="tab-title">{title}</span>
                <span
                  className="tab-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tabId);
                  }}
                >
                  <Icon name="close" size={12} />
                </span>
              </div>
            );
          })}
          {/* Fallback New Chat tab when nothing is open and no draft tab exists */}
          {openTabs.length === 0 && !activeId && (
            <div className={"tab" + (!subTab ? " active" : "")}>
              <span className="tab-title">New Chat</span>
            </div>
          )}
          {/* Virtual tab for an opened subagent run. */}
          {subBlock && (
            <div className="tab subagent-tab active" title="Subagent">
              <span className="tab-icon"><Icon name="task" size={12} /></span>
              <span className="tab-title">{subBlock.input?.description || "Subagent"}</span>
              <span className="tab-close" onClick={(e) => { e.stopPropagation(); setSubTab(null); }}>
                <Icon name="close" size={12} />
              </span>
            </div>
          )}
          <div ref={tabDropIndicatorRef} className="tab-drop-indicator" aria-hidden="true" />
        </div>
        {tabMenu && (
          <div
            ref={tabMenuRef}
            className="more-menu tab-context-menu"
            role="menu"
            style={{ position: "fixed", left: tabMenu.x, top: tabMenu.y, right: "auto" }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <button role="menuitem" onClick={() => { post({ type: "copyConversationId", id: tabMenu.id }); setTabMenu(null); }}>
              <Icon name="copy" size={13} /> Copy conversation ID
            </button>
          </div>
        )}
        <div className="actions">
          <button className="hicon" title="New Chat" onClick={() => post({ type: "newConversation" })}>
            <Icon name="plus" size={14} />
          </button>
          <button className={"hicon" + (historyOpen ? " on" : "")} title={historyOpen ? "Hide history" : "Show history"} aria-label={historyOpen ? "Hide history" : "Show history"} aria-pressed={historyOpen} onClick={() => toggleHistory()}>
            <Icon name={historySide === "right" ? "panelRight" : "panelLeft"} size={14} />
          </button>
          <button className="hicon" title="Settings" onClick={() => post({ type: "openSettings" })}>
            <Icon name="settings" size={14} />
          </button>
          <div className="more-menu-wrap" ref={moreRef}>
            <button className="hicon" title="More" onClick={() => setMoreOpen((v) => !v)}>
              <Icon name="more" size={14} />
            </button>
            {moreOpen && (
              <div className="more-menu">
                <button title="Create an isolated checkout from committed HEAD. Uncommitted changes stay in this checkout." onClick={() => { setMoreOpen(false); post({ type: "createWorktreeConversation" }); }}><Icon name="gitBranch" size={13} /> New worktree chat</button>
                <button onClick={() => { setMoreOpen(false); setWorkflowDialog("review"); }}><Icon name="code" size={13} /> Review code</button>
                <button disabled={!!activeId && !!goals[activeId] && goals[activeId].status !== "complete"} onClick={() => { setMoreOpen(false); setWorkflowDialog("goal"); }}><Icon name="list" size={13} /> Start a goal</button>
                <button disabled={!isRunning || !activeId} onClick={() => { setMoreOpen(false); setWorkflowDialog("steer"); }}><Icon name="edit" size={13} /> Update active task</button>
                <button disabled={!activeId || isRunning} onClick={() => { setMoreOpen(false); if (activeId) post({ type: "forkConversation", id: activeId }); }}><Icon name="plus" size={13} /> Fork conversation</button>
                <button disabled={!activeId || isRunning} onClick={() => { setMoreOpen(false); if (activeId) post({ type: "archiveConversation", id: activeId, archived: true }); }}><Icon name="history" size={13} /> Archive conversation</button>
                <button role="menuitemcheckbox" aria-checked={allowOutputEdits} disabled={!activeId}
                  title="Show an edit button on this conversation's assistant text and thinking. Edits change what the model sees next."
                  onClick={() => { setMoreOpen(false); setOutputEditing(!allowOutputEdits); }}>
                  <Icon name={allowOutputEdits ? "check" : "edit"} size={13} /> Allow editing model output
                </button>
                <button onClick={() => { setMoreOpen(false); post({ type: "openBrowserTab" }); }}>
                  <Icon name="globe" size={13} /> Open Browser Tab
                </button>
                <button
                  disabled={!activeId}
                  onClick={() => { setMoreOpen(false); post({ type: "exportConversation", convId: activeId }); }}
                >
                  <Icon name="download" size={13} /> Export Conversation
                </button>
                <button
                  disabled={openTabs.length === 0}
                  onClick={() => { setMoreOpen(false); draftsRef.current.clear(); post({ type: "updateChatWorkspace", state: { drafts: {} } }); setOpenTabs([]); post({ type: "newConversation" }); }}
                >
                  <Icon name="close" size={13} /> Close All Tabs
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="chat-shell" data-history-side={historySide}>
      {historyOpen && (
        <HistoryPanel
          list={conversations}
          activeId={activeId}
          side={historySide}
          width={historyWidth}
          onResize={resizeHistory}
          onSelect={(id) => post({ type: "selectConversation", id })}
          onDelete={(id) => post({ type: "deleteConversation", id })}
          onPin={(id, pinned) => post({ type: "pinConversation", id, pinned })}
          onArchive={(id, archived) => post({ type: "archiveConversation", id, archived })}
          onFork={(id) => post({ type: "forkConversation", id })}
          onSearch={(query, archived, requestId) => post({ type: "searchConversations", query, archived, requestId })}
          results={historyResults}
          onClose={() => toggleHistory(false)}
        />
      )}
      <div className="chat-column">
      {activeId && goals[activeId] && <GoalBanner goal={goals[activeId]} onStatus={(status) => post({ type: "setGoalStatus", convId: activeId, status })} />}
      {workspaceRoot && <div className="worktree-banner" title={workspaceRoot}><Icon name="gitBranch" size={12} /><span>Isolated worktree · {workspaceRoot.split(/[\\/]/).pop()}</span><button className="btn-ghost" onClick={() => post({ type: "openMention", kind: "folder", path: workspaceRoot })}>Show folder</button></div>}
      {workflowDialog && <WorkflowDialog kind={workflowDialog} onClose={() => setWorkflowDialog(null)}
        onGoal={(objective, tokenBudget) => post({ type: "setGoal", convId: activeId, objective, tokenBudget })}
        onReview={(target) => post({ type: "startReview", target })}
        onSteer={(text) => { if (activeId) post({ type: "steerMessage", convId: activeId, text }); }} />}

      <div className={"chat-messages" + (!subBlock && hasProviders && turns.length === 0 ? " is-empty" : "")} data-running={isRunning} data-following={following} ref={scrollRef} onScroll={onScroll} tabIndex={0} role="region" aria-label="Conversation">
        <TaskActivityContext.Provider value={isRunning}>
        <ModelOutputEditContext.Provider value={outputEdit}>
        {subBlock ? (
          <SubagentChat block={subBlock} approvals={approvalsByCall} />
        ) : !hasProviders ? (
          <div className="setup-screen">
            <img className="app-logo" src={document.getElementById("root")?.dataset.icon} alt="OpenCursor" />
            <StaggerReveal>
              <h1 className="setup-title t-stagger-line">Build with OpenCursor</h1>
              <div className="setup-desc t-stagger-line t-stagger-line--2">Connect your account, add an API key, or run a local model to start building.</div>
            </StaggerReveal>
            <button className="setup-btn" onClick={() => post({ type: "openSettings", section: "providers" })}>
              Get started <Icon name="chevR" size={14} />
            </button>
          </div>
        ) : turns.length === 0 ? (
          <div className="chat-empty">
            <img className="app-logo" src={document.getElementById("root")?.dataset.icon} alt="OpenCursor" />
            <StaggerReveal>
              <h1 className="empty-title t-stagger-line">Let’s build something</h1>
              <div className="empty-hint t-stagger-line t-stagger-line--2">Turn an idea into code.</div>
            </StaggerReveal>
            <div className="empty-actions">
              {([
                { icon: "code", label: "Explore code", text: "Give me an overview of this codebase and explain how the main parts fit together." },
                { icon: "tools", label: "Find a bug", text: "Look through this codebase for a bug and explain how to fix it." },
                { icon: "list", label: "Make a plan", text: "Help me plan a change to this project. First, ask me what I want to build." },
              ] as const).map((suggestion) => (
                <button className="empty-action" key={suggestion.label} onClick={() => setDraft({ text: suggestion.text })}>
                  <Icon name={suggestion.icon} size={14} /> {suggestion.label}
                </button>
              ))}
            </div>
            <PersonaSelect
              personas={personas}
              personaId={personaId}
              onSelect={(p) => {
                setPersonaId(p);
                post({ type: "setPersona", personaId: p });
              }}
            />
          </div>
        ) : (
          <>
          {previous && <PreviousTranscript previous={previous} actions={{
            isRunning, editing: previousEditing ?? undefined, onPreviewImage, onReply: replyToSelection,
            onEdit: onPreviousEdit, onResend: onPreviousResend, onRevert: onPreviousRevert, onRetry: onPreviousRetry,
            onFork: onPreviousFork,
            renderEditor: (convId, index, turn) => renderEditComposer(`prev-edit-${convId}-${index}`, turn,
              (text, attachments) => askPrevious(convId, index, text, attachments), () => setPreviousEditing(null)),
          }} />}
          {/* Keep each user message and its assistant response in one scroll group. */}
          <CheckpointOwnerContext.Provider value={activeId ?? undefined}>
          {groupTurns(turns).map((group, gi, all) => (
            // Pin-to-top space only on the last group when it isn't the first one.
            <div className="chat-turn-group" key={gi} ref={gi === all.length - 1 && all.length > 1 ? lastGroupRef : undefined}>
              {group.map(({ turn, index }) =>
                turn.role === "user" ? (
                  editingIndex === index ? (
                    <div className="msg user editing" key={index}>
                      {renderEditComposer(`edit-${index}`, turn, (text, attachments) => requestEditSubmit(index, text, attachments), () => setEditingIndex(null))}
                    </div>
                  ) : (
                    <UserMessage key={index} turn={turn} index={index} isRunning={isRunning}
                      onEdit={onUserEdit} onResend={onUserResend} onRevert={onUserRevert} onPreviewImage={onPreviewImage} />
                  )
                ) : (
                  <AssistantMessage key={index} turn={turn} index={index} isRunning={isRunning}
                    running={isRunning && (turn === turns[turns.length - 1] || hasLiveWork(turn.blocks))}
                    canResume={!isRunning && turn === turns[turns.length - 1]}
                    phase={isRunning && turn === turns[turns.length - 1] && !status.error ? status.text : undefined}
                    waitingTasks={isRunning && turn === turns[turns.length - 1] && !status.error ? status.tasks : undefined}
                    onImplement={onImplement} onOpenSubagent={onOpenSubagent} approvals={approvalsByCall} taskApprovals={approvalsByTask}
                    onRetry={group[0].turn.role === "user" ? onRetryResponse : undefined}
                    onFork={index === group[group.length - 1].index ? onForkResponse : undefined} onReply={replyToSelection} />
                )
              )}

            </div>
          ))}
          </CheckpointOwnerContext.Provider>
          {activeId && subagentCheckpoints[activeId] && <SubagentCheckpointBox convId={activeId} prompts={subagentCheckpoints[activeId]} />}
          {activeId && checkpointPrompts[activeId] && <CheckpointDecisionCard convId={activeId} prompt={checkpointPrompts[activeId]} />}
          </>
        )}
        </ModelOutputEditContext.Provider>
        </TaskActivityContext.Provider>
      </div>

      <div className="bottom-stack" style={hasProviders && !subBlock ? undefined : { display: "none" }}>
        {!following && turns.length > 0 && (
          <button className="scroll-bottom-btn" title="Scroll to bottom" onClick={scrollToBottom}>
            <Icon name="chevD" size={14} />
          </button>
        )}
        {orphanApprovals.map((r) => (
          <ApprovalCard key={r.requestId} request={r} />
        ))}
        {status.error && (
          <div className="status" style={{ padding: "0 14px" }}>
            <span className="error">{status.text}</span>
          </div>
        )}
        {(pendingChanges.length > 0 || queued.length > 0) && <div className="composer-tray">
        {pendingChanges.length > 0 && (
          <div className="review-bar">
            <div className="review-head" onClick={() => setReviewOpen((open) => !open)}>
              <div className="review-title" role="button" tabIndex={0} aria-label="Changed files"
                aria-expanded={reviewOpen} aria-controls={reviewDetailsId} onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setReviewOpen((open) => !open);
                  }
                }}>
                <TextSwap text={`${pendingChanges.length} file${pendingChanges.length === 1 ? "" : "s"} changed`} />
                <span className="rv-stats">
                  {changeTotals.added > 0 && <span className="rv-add" aria-label={`${changeTotals.added} lines added`}><TextSwap text={`+${changeTotals.added}`} /></span>}
                  {changeTotals.removed > 0 && <span className="rv-del" aria-label={`${changeTotals.removed} lines removed`}><TextSwap text={`-${changeTotals.removed}`} /></span>}
                </span>
              </div>
              <div className="review-actions">
                <button className="rv-link" onClick={(event) => { event.stopPropagation(); post({ type: "rejectAllChanges" }); }}>Undo All</button>
                <button className="rv-link" onClick={(event) => { event.stopPropagation(); post({ type: "acceptAllChanges" }); }}>Keep All</button>
              </div>
            </div>
            <AnimatedDisclosure open={reviewOpen}>
            <div className="review-details" id={reviewDetailsId}>
            <div className="review-list">
              {pendingChanges.map((c) => {
                const name = c.path.split(/[\\/]/).pop() || c.path;
                return (
                  <div className="review-item" key={c.path}>
                    <button className="rv-file" title={c.path} aria-label={`Review changes to ${c.path}`} onClick={() => post({ type: "diffChange", path: c.path })}>
                      <Icon name="file" size={13} />
                      <span className="rv-name">{name}</span>
                      {!c.existedBefore && <span className="rv-tag">new</span>}
                      <span className="rv-stats">
                        {(c.added ?? 0) > 0 && <span className="rv-add">+{c.added}</span>}
                        {(c.removed ?? 0) > 0 && <span className="rv-del">-{c.removed}</span>}
                      </span>
                    </button>
                    <span className="rv-item-actions">
                      <button className="rv-icon reject" title="Undo" onClick={() => post({ type: "rejectChange", path: c.path })}>
                        <Icon name="close" size={13} />
                      </button>
                      <button className="rv-icon accept" title="Keep" onClick={() => post({ type: "acceptChange", path: c.path })}>
                        <Icon name="check" size={13} />
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
            </div>
            </AnimatedDisclosure>
          </div>
        )}
        {queued.length > 0 && (
          <div className="queue-bar">
            {queued.map((q, i) => (
              <QueuedMessageRow key={q.id} item={q} running={isRunning} canMoveUp={queued.slice(0, i).some(item => !isQueuedSteering(item))}
                steering={isQueuedSteering(q)}
                onSteer={() => steerQueued(q)} onRun={(m, a) => runQueuedNow(i, m, a)} onResume429={(m, a) => resume429QueuedNow(i, m, a)}
                onEdit={() => editQueued(i)} onRemove={() => removeQueued(i)}
                onMoveUp={() => activeId && post({ type: "queueAction", convId: activeId, id: q.id, action: "up" })} />
            ))}
          </div>
        )}
        </div>}
        <MemoComposer
          focusKey={activeId ?? "new"}
          approvalPolicy={approvalPolicy}
          persona={turns.length ? personas.find(persona => persona.id === personaId) : undefined}
          mode={mode}
          onMode={composerOnMode}
          teams={teams}
          activeTeamIds={activeTeamIds}
          onTeams={composerOnTeams}
          models={models}
          modelList={modelList}
          selectedModel={selectedModel}
          onSelectModel={composerOnSelectModel}
          oauthAccounts={oauthAccounts}
          oauthAccountId={oauthAccountId}
          onSelectAccount={composerOnSelectAccount}
          onSaveModelOptions={composerOnSaveModelOptions}
          onResetModelOptions={composerOnResetModelOptions}
          refineModel={refineModel}
          onRefineModel={composerOnRefineModel}
          isRunning={isRunning}
          isFirst={turns.length === 0}
          usedTokens={active.usedTokens}
          queuedCount={queued.filter(item => !isQueuedSteering(item)).length}
          onRunNextQueued={composerOnRunNextQueued}
          draft={draft}
          tabDraft={draftsRef.current.get(draftKey) ?? null}
          onTabDraft={composerOnTabDraft}
          onSubmit={composerOnSubmit}
          onCancel={composerOnCancel}
          pause={pause}
          onTogglePause={composerOnTogglePause}
          onCreateCheckpoint={composerOnCreateCheckpoint}
          submitWithCtrlEnter={uiPrefs.submitWithCtrlEnter}
          replyQuote={replyQuotes[draftKey] ?? null}
          onClearQuote={clearReplyQuote}
        />
      </div>
      </div>
      </div>

      <ImagePreview images={imagePreview?.images ?? []} activeId={imagePreview?.activeId ?? null} onClose={() => setImagePreview(null)} />
      {previousPrompt && (() => {
        const e = previousPrompt.estimate;
        const title = previous?.find((c) => c.id === previousPrompt.convId)?.title;
        const close = () => setPreviousPrompt(null);
        return (
        <div className="modal-overlay" onClick={close}>
          <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="previous-prompt-title" onClick={(ev) => ev.stopPropagation()}>
            <div className="modal-title" id="previous-prompt-title">{previousPrompt.restore ? "Revert to an old conversation?" : "This is an old conversation"}</div>
            <div className="modal-body">
              <p>
                This message is from {title ? <>“{title}”</> : "an earlier conversation"}, before the current one was continued from a checkpoint.
                {" "}{previousPrompt.restore ? "Reverting" : "Sending"} here returns to that conversation; the newer conversation{previous && previous.findIndex((c) => c.id === previousPrompt.convId) < previous.length - 1 ? "s" : ""} below the divider will be archived (still available in History).
              </p>
              {!previousPrompt.restore && (
                !e ? <p className="resend-estimate">Estimating input tokens…</p> : e.missing ? <p className="resend-estimate">Could not estimate the input size.</p> : (
                  <p className="resend-estimate">
                    This will send about <strong>{e.tokens.toLocaleString()}</strong> input tokens
                    {e.cacheWarm ? " (prompt cache still warm, so most are billed as cache reads)." : ", with no prompt cache to reuse."}
                  </p>
                )
              )}
              {!!e?.changes && <p>{e.changes} file{e.changes === 1 ? " was" : "s were"} changed since that message. Revert {e.changes === 1 ? "it" : "them"} too?</p>}
            </div>
            <div className="modal-actions">
              <button className="btn-ghost" onClick={close}>Cancel</button>
              {e?.changes ? (
                <>
                  <button className="btn-ghost" disabled={isRunning} onClick={() => commitPrevious(false)}>{previousPrompt.restore ? "Revert, keep files" : "Send, keep files"}</button>
                  <button className="btn-primary" disabled={isRunning} onClick={() => commitPrevious(true)}>{previousPrompt.restore ? "Revert files too" : "Send and revert files"}</button>
                </>
              ) : (
                <button className="btn-primary" disabled={isRunning || (!previousPrompt.restore && !e)} onClick={() => commitPrevious(false)}>{previousPrompt.restore ? "Revert" : "Send anyway"}</button>
              )}
            </div>
          </div>
        </div>
        );
      })()}
      {revertPrompt && (() => {
        const since = changesSince(pendingChanges, revertPrompt.index).length;
        return (
        <div className="modal-overlay" onClick={() => setRevertPrompt(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">Revert file changes?</div>
            <div className="modal-body">
              Resending from an earlier message will remove the messages after it. {since} file{since === 1 ? " was" : "s were"} changed since that message — revert {since === 1 ? "it" : "them"} too?
            </div>
            <div className="modal-actions">
              <button className="btn-ghost" onClick={() => setRevertPrompt(null)}>Cancel</button>
              <button className="btn-ghost" disabled={isRunning} onClick={() => (revertPrompt.restore ? restoreMessage : commitEdit)(revertPrompt.index, revertPrompt.text, revertPrompt.attachments, false)}>Don't revert</button>
              <button className="btn-primary" disabled={isRunning} onClick={() => (revertPrompt.restore ? restoreMessage : commitEdit)(revertPrompt.index, revertPrompt.text, revertPrompt.attachments, true)}>Revert</button>
            </div>
          </div>
        </div>
        );
      })()}
    </div>
    </ModelPickerContext.Provider>
  );
}
