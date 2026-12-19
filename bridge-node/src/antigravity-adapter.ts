import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ApprovalDecision,
  ContextReference,
  Conversation,
  RunState
} from "./types.ts";
import type { EventStore } from "./event-store.ts";
import { classifyRisk } from "./security.ts";
import type { WorkspaceEngine } from "./workspace-engine.ts";

interface PendingApproval {
  approvalId: string;
  conversationId: string;
  turnId: string;
  resolve: (decision: ApprovalDecision, reason: string) => void;
}

interface PendingQuestion {
  questionId: string;
  conversationId: string;
  turnId: string;
  resolve: (selectedIds: string[], customText: string) => void;
}

export interface AntigravityAdapterOptions {
  demoMode?: boolean;
  appDataDir?: string;
  onPushEvent?: (conversationId: string, title: string, body: string, riskLevel?: string, approvalId?: string) => void;
}

/**
 * Unified Native Antigravity Runtime Adapter:
 * 1. Seamless In-Place Execution (`agy acp --app-data-dir antigravity --stdio`):
 *    Resumes ANY existing desktop or mobile conversation UUID directly in-place via ACP
 *    `session/resume` + `session/set_model` + `session/prompt` + `session/close` — ZERO duplicate
 *    or forked desktop conversations, full KV-cache reuse, native token-by-token streaming,
 *    multimodal image support, and live `session/request_permission` mobile approvals.
 * 2. Sub-Second Desktop -> Mobile Sync:
 *    Syncs all desktop projects/conversations from `conversation_summaries.db` (plus optional
 *    `ConversationService` overlay), and live-watches open SSE conversations' `transcript.jsonl`
 *    at 450ms intervals so typing on Desktop Antigravity streams into iPhone near-instantly.
 */
export class AntigravityAdapter {
  private readonly store: EventStore;
  private readonly workspace: WorkspaceEngine;
  private readonly demoMode: boolean;
  private readonly appDataDir: string;
  private readonly appDataDirName: string;
  private readonly onPushEvent?: AntigravityAdapterOptions["onPushEvent"];

  private readonly pendingApprovals: Map<string, PendingApproval> = new Map();
  private readonly pendingQuestions: Map<string, PendingQuestion> = new Map();
  private readonly activeAbortControllers: Map<string, AbortController> = new Map();
  private readonly activeChildProcs: Map<string, ChildProcess> = new Map();
  private readonly activeAcpHandles: Map<string, { sessionId: string; cancel: () => void }> = new Map();
  private readonly cliSessionMap: Map<string, string> = new Map();
  private readonly mirroredStepIndices: Map<string, number> = new Map();
  private readonly transcriptFileCursors: Map<string, { size: number; mtimeMs: number; offset: number; remainder: string }> = new Map();
  private readonly lastUserTurnIdByConv: Map<string, string> = new Map();
  private readonly activeDesktopPollers: Map<string, NodeJS.Timeout> = new Map();
  private readonly liveStreamRefCount: Map<string, number> = new Map();
  private readonly liveStreamTimers: Map<string, NodeJS.Timeout> = new Map();
  private readonly recentMobilePrompts: Map<string, Array<{ text: string; atMs: number }>> = new Map();
  private readonly activeCliRelayConvs: Set<string> = new Set();
  private mirrorTimer: NodeJS.Timeout | null = null;

  constructor(store: EventStore, workspace: WorkspaceEngine, opts: AntigravityAdapterOptions = {}) {
    this.store = store;
    this.workspace = workspace;
    this.demoMode = Boolean(opts.demoMode);
    this.appDataDir = opts.appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity");
    this.appDataDirName = path.basename(this.appDataDir) || "antigravity";
    this.onPushEvent = opts.onPushEvent;
  }

  public hasDesktopLS(): boolean {
    return Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);
  }

  public registerLiveStream(conversationId: string): void {
    const nextCount = (this.liveStreamRefCount.get(conversationId) || 0) + 1;
    this.liveStreamRefCount.set(conversationId, nextCount);
    if (!this.liveStreamTimers.has(conversationId)) {
      const timer = setInterval(() => {
        if (this.activeCliRelayConvs.has(conversationId)) return;
        this.syncTranscriptForConversation(conversationId);
      }, 450);
      this.liveStreamTimers.set(conversationId, timer);
    }
  }

  public unregisterLiveStream(conversationId: string): void {
    const nextCount = (this.liveStreamRefCount.get(conversationId) || 0) - 1;
    if (nextCount <= 0) {
      this.liveStreamRefCount.delete(conversationId);
      const timer = this.liveStreamTimers.get(conversationId);
      if (timer) {
        clearInterval(timer);
        this.liveStreamTimers.delete(conversationId);
      }
    } else {
      this.liveStreamRefCount.set(conversationId, nextCount);
    }
  }

  public startDesktopMirror(): void {
    this.syncDesktopState().catch(() => {});
    this.mirrorTimer = setInterval(() => {
      this.syncDesktopState().catch(() => {});
    }, 1500);
  }

  public stop(): void {
    if (this.mirrorTimer) clearInterval(this.mirrorTimer);
    for (const timer of this.activeDesktopPollers.values()) clearInterval(timer);
    this.activeDesktopPollers.clear();
    for (const timer of this.liveStreamTimers.values()) clearInterval(timer);
    this.liveStreamTimers.clear();
    this.liveStreamRefCount.clear();
    for (const handle of this.activeAcpHandles.values()) {
      try {
        handle.cancel();
      } catch {
        // ignore
      }
    }
    this.activeAcpHandles.clear();
    for (const abort of this.activeAbortControllers.values()) abort.abort();
    this.activeAbortControllers.clear();
    for (const proc of this.activeChildProcs.values()) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.activeChildProcs.clear();
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
  }

  public async syncDesktopState(): Promise<void> {
    // 1. Sync all real desktop project folders + conversations from conversation_summaries.db
    const dbRows = this.workspace.syncDesktopProjectsFromDb();
    for (const row of dbRows) {
      const existing = this.store.getConversation(row.conversationId);
      const isLocallyStreaming = this.activeCliRelayConvs.has(row.conversationId);
      const upperStatus = row.status.toUpperCase();
      const dbRunState: RunState =
        (upperStatus.endsWith("_RUNNING") || upperStatus === "RUNNING")
          ? "RUN_STATE_RUNNING"
          : (upperStatus.endsWith("_CANCELLING") || upperStatus === "CANCELLING")
            ? "RUN_STATE_CANCELLING"
            : "RUN_STATE_IDLE";
      const runState: RunState = isLocallyStreaming ? (existing?.runState || "RUN_STATE_RUNNING") : dbRunState;
      const prevState = existing?.runState;

      const conv: Conversation = {
        id: row.conversationId,
        projectId: row.projectId,
        title: row.title || existing?.title || "桌面会话",
        summary: row.preview || existing?.summary || "",
        runState,
        model: existing?.model || "Gemini 4 Neon",
        effort: existing?.effort || "high",
        pinned: existing?.pinned || false,
        starred: existing?.starred || false,
        archived: existing?.archived || false,
        tags: existing?.tags || [],
        groupId: row.groupId || existing?.groupId || "",
        latestSequence: existing?.latestSequence || 0,
        createdAtMs: existing?.createdAtMs || row.lastModifiedMs,
        updatedAtMs: Math.max(existing?.updatedAtMs || 0, row.lastModifiedMs),
        source: "desktop_mirror"
      };
      this.store.upsertConversation(conv);

      if (!isLocallyStreaming && prevState && prevState !== runState &&
          (this.mirroredStepIndices.has(row.conversationId) || this.liveStreamRefCount.has(row.conversationId))) {
        this.syncTranscriptForConversation(row.conversationId);
        this.store.appendEvent(row.conversationId, `desktop_state_${Date.now()}`, {
          type: "runStateChanged",
          state: runState,
          focus: runState === "RUN_STATE_RUNNING" ? "桌面端正在执行..." : "就绪"
        });
      }
    }

    // 2. Overlay live state (title/pinned/starred/runState) from running Language Server ConversationService
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (lsAddr && csrf) {
      try {
        const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/ListConversations`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf
          },
          body: JSON.stringify({ pageSize: 100, includeArchived: true }),
          signal: AbortSignal.timeout(2000)
        });
        if (res.ok) {
          const data = (await res.json()) as {
            conversations?: Array<{
              id: string;
              metadata?: { projectId?: string; createTime?: string; tags?: string[] };
              annotations?: { title?: string; pinned?: boolean; starred?: boolean; archived?: boolean; conversationGroupId?: string };
              state?: { summary?: string; runState?: string; updateTime?: string };
            }>;
          };
          for (const item of data.conversations || []) {
            const existing = this.store.getConversation(item.id);
            const rawProjId = item.metadata?.projectId || existing?.projectId || "outside-of-project";
            if (!this.store.getProject(rawProjId)) {
              this.workspace.registerWorkspace(
                "",
                rawProjId,
                rawProjId === "outside-of-project" ? "Scratchpad · 自由对话" : `Project ${rawProjId.slice(0, 6)}`
              );
            }
            const nextState = mapLsRunState(item.state?.runState);
            const prevState = existing?.runState;
            const conv: Conversation = {
              id: item.id,
              projectId: rawProjId,
              title: item.annotations?.title || item.state?.summary?.slice(0, 48) || existing?.title || "桌面会话",
              summary: item.state?.summary || existing?.summary || "",
              runState: nextState,
              model: existing?.model || "Gemini 4 Neon",
              effort: existing?.effort || "high",
              pinned: item.annotations?.pinned ?? existing?.pinned ?? false,
              starred: item.annotations?.starred ?? existing?.starred ?? false,
              archived: item.annotations?.archived ?? existing?.archived ?? false,
              tags: item.metadata?.tags || existing?.tags || [],
              groupId: item.annotations?.conversationGroupId || existing?.groupId || "",
              latestSequence: existing?.latestSequence || 0,
              createdAtMs: item.metadata?.createTime ? Date.parse(item.metadata.createTime) : (existing?.createdAtMs || Date.now()),
              updatedAtMs: item.state?.updateTime ? Date.parse(item.state.updateTime) : Date.now(),
              source: "desktop_mirror"
            };
            this.store.upsertConversation(conv);
            if (prevState && prevState !== nextState && this.mirroredStepIndices.has(item.id)) {
              this.store.appendEvent(item.id, `ls_state_${Date.now()}`, {
                type: "runStateChanged",
                state: nextState,
                focus: nextState === "RUN_STATE_RUNNING" ? "桌面端正在运行..." : "就绪"
              });
            }
          }
        }
      } catch {
        // LS unavailable
      }
    }

    // 3. Incrementally poll transcripts for any already-opened mirrored conversation (skip those actively running CLI relay)
    for (const convId of this.mirroredStepIndices.keys()) {
      if (this.activeCliRelayConvs.has(convId)) continue;
      this.syncTranscriptForConversation(convId);
    }
  }

  /**
   * Loads and incrementally syncs a desktop conversation's real `transcript.jsonl`
   * (`USER_INPUT`, `PLANNER_RESPONSE` with `thinking`/`tool_calls`/`content`, `ERROR_MESSAGE`).
   */
  public syncTranscriptForConversation(conversationId: string): void {
    // Never read transcript.jsonl while an active in-place ACP turn is streaming directly into EventStore
    if (this.activeCliRelayConvs.has(conversationId)) return;
    const transcriptPath = path.join(this.appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
    let stat: fs.Stats;
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      return;
    }

    const prevCursor = this.transcriptFileCursors.get(conversationId);
    // O(1) stat fast-path: skip full file read & thousands of JSON.parse calls when file hasn't changed
    if (prevCursor && prevCursor.size === stat.size && prevCursor.mtimeMs === stat.mtimeMs) {
      return;
    }

    let lastStepIndex = this.mirroredStepIndices.get(conversationId) ?? -1;
    // If we haven't indexed this session in memory yet, check if events were already persisted to SQLite
    if (lastStepIndex === -1) {
      const existingEvents = this.store.getEventsAfter(conversationId, 0, 2000);
      for (const e of existingEvents) {
        const match = /^step_(\d+)$/.exec(e.turnId);
        if (match) {
          lastStepIndex = Math.max(lastStepIndex, parseInt(match[1], 10));
        }
      }
    }

    try {
      // Incremental tail read when file only grew; full read if first time or truncated
      let chunkText: string;
      let nextRemainder = "";
      const readOffset = prevCursor && stat.size >= prevCursor.offset ? prevCursor.offset : 0;
      const prefix = prevCursor && stat.size >= prevCursor.offset ? prevCursor.remainder : "";

      if (readOffset > 0) {
        const deltaLen = stat.size - readOffset;
        if (deltaLen <= 0) {
          this.transcriptFileCursors.set(conversationId, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            offset: readOffset,
            remainder: prefix
          });
          return;
        }
        const fd = fs.openSync(transcriptPath, "r");
        try {
          const buf = Buffer.allocUnsafe(deltaLen);
          const bytesRead = fs.readSync(fd, buf, 0, deltaLen, readOffset);
          chunkText = prefix + buf.subarray(0, bytesRead).toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
      } else {
        chunkText = fs.readFileSync(transcriptPath, "utf8");
      }

      const endsWithNewline = chunkText.endsWith("\n");
      const lines = chunkText.split("\n");
      if (!endsWithNewline && lines.length > 0) {
        nextRemainder = lines.pop() || "";
      }

      let currentTurnId = this.lastUserTurnIdByConv.get(conversationId) || "step_0";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        const stepIdx = typeof obj.step_index === "number" ? obj.step_index : -1;
        const type = String(obj.type || "");
        const stepTurnId = `step_${stepIdx}`;

        // Always track the latest USER_INPUT turn ID even when skipping already-indexed lines,
        // so incremental PLANNER_RESPONSE steps stay grouped in a single assistant turn.
        if (type === "USER_INPUT") {
          const cleanText = extractUserRequestText(String(obj.content || ""));
          if (cleanText) {
            currentTurnId = stepTurnId;
            this.lastUserTurnIdByConv.set(conversationId, currentTurnId);
          }
          if (stepIdx <= lastStepIndex) continue;
          if (cleanText && !this.consumeRecentMobilePrompt(conversationId, cleanText)) {
            this.store.appendEvent(conversationId, stepTurnId, {
              type: "userMessage",
              clientMsgId: `desktop_step_${conversationId}_${stepIdx}`,
              text: cleanText,
              references: []
            });
          }
          lastStepIndex = stepIdx;
          continue;
        }

        if (stepIdx <= lastStepIndex) continue;

        if (type === "PLANNER_RESPONSE") {
          const thinking = String(obj.thinking || "").trim();
          const content = String(obj.content || "").trim();
          const toolCalls = Array.isArray(obj.tool_calls) ? (obj.tool_calls as Array<{ name?: string; args?: Record<string, unknown> }>) : [];
          const assistantTurnId = `${currentTurnId}_resp`;

          if (thinking) {
            this.store.appendEvent(conversationId, assistantTurnId, {
              type: "thinkingDelta",
              delta: thinking + "\n",
              completed: String(obj.status || "DONE") === "DONE" || Boolean(content)
            });
          }

          for (let ti = 0; ti < toolCalls.length; ti++) {
            const tc = toolCalls[ti];
            const toolName = String(tc.name || "tool");
            const args = tc.args || {};
            const summary = summarizeToolArgs(toolName, args);
            this.store.appendEvent(conversationId, assistantTurnId, {
              type: "toolCall",
              toolCall: {
                callId: `desktop_${stepIdx}_${ti}`,
                toolName,
                category: inferToolCategory(toolName),
                summary,
                argumentsJson: JSON.stringify(args).slice(0, 600),
                outputPreview: "",
                status: String(obj.status || "DONE") === "DONE" ? "succeeded" : "running",
                durationMs: 0
              }
            });
          }

          if (content) {
            this.store.appendEvent(conversationId, assistantTurnId, {
              type: "textDelta",
              delta: content,
              completed: true
            });
          }
          lastStepIndex = stepIdx;
        } else if (type === "ERROR_MESSAGE") {
          lastStepIndex = stepIdx;
        } else {
          lastStepIndex = Math.max(lastStepIndex, stepIdx);
        }
      }

      this.mirroredStepIndices.set(conversationId, lastStepIndex);
      this.transcriptFileCursors.set(conversationId, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        offset: stat.size,
        remainder: nextRemainder
      });
    } catch {
      // Ignore partial write races
    }
  }

  /**
   * Creates a real Antigravity conversation inside `~/.gemini/antigravity` so Desktop & Mobile
   * always share one single UUID (via ConversationService if available, else ACP `session/new`).
   */
  public async createDesktopSyncedConversation(params: {
    projectId: string;
    title: string;
    model: string;
    effort: string;
    initialPrompt?: string;
  }): Promise<Conversation> {
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const now = Date.now();
    const project = this.store.getProject(params.projectId);
    const cwd = project?.rootPath && fs.existsSync(project.rootPath) ? project.rootPath : process.cwd();

    if (!this.demoMode && lsAddr && csrf) {
      try {
        const body: Record<string, unknown> = {
          title: params.title || "新对话",
          model: mapModelToConversationServiceTier(params.model)
        };
        if (params.projectId && params.projectId !== "outside-of-project" && !params.projectId.startsWith("proj_")) {
          body.projectId = params.projectId;
        }

        const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(4000)
        });

        if (res.ok) {
          const data = (await res.json()) as {
            conversation?: {
              id: string;
              metadata?: { projectId?: string };
              annotations?: { title?: string };
              state?: { runState?: string };
            };
          };
          if (data.conversation?.id) {
            const createdId = data.conversation.id;
            const conv: Conversation = {
              id: createdId,
              projectId: data.conversation.metadata?.projectId || params.projectId || "outside-of-project",
              title: data.conversation.annotations?.title || params.title || "新对话",
              summary: params.initialPrompt?.slice(0, 80) || "",
              runState: "RUN_STATE_IDLE",
              model: params.model,
              effort: params.effort,
              pinned: false,
              starred: false,
              archived: false,
              tags: ["mobile"],
              groupId: "",
              latestSequence: 0,
              createdAtMs: now,
              updatedAtMs: now,
              source: "conversation_service"
            };
            this.store.upsertConversation(conv);
            if (params.initialPrompt && params.initialPrompt.trim().length > 0) {
              await this.sendPrompt({
                conversationId: createdId,
                clientMsgId: `init_${crypto.randomBytes(6).toString("hex")}`,
                text: params.initialPrompt.trim(),
                model: params.model,
                effort: params.effort
              });
            }
            return this.store.getConversation(createdId) || conv;
          }
        }
      } catch {
        // Fallback to ACP session/new below
      }
    }

    // Standalone / LaunchAgent mode: mint a real Antigravity UUID directly inside `~/.gemini/antigravity`
    if (!this.demoMode) {
      const acpSessionId = await this.mintAcpDesktopSession(cwd).catch(() => null);
      if (acpSessionId) {
        const conv: Conversation = {
          id: acpSessionId,
          projectId: params.projectId,
          title: params.title || "新对话",
          summary: params.initialPrompt?.slice(0, 80) || "",
          runState: "RUN_STATE_IDLE",
          model: params.model,
          effort: params.effort,
          pinned: false,
          starred: false,
          archived: false,
          tags: ["mobile"],
          groupId: "",
          latestSequence: 0,
          createdAtMs: now,
          updatedAtMs: now,
          source: "acp"
        };
        this.store.upsertConversation(conv);
        if (params.initialPrompt && params.initialPrompt.trim().length > 0) {
          await this.sendPrompt({
            conversationId: acpSessionId,
            clientMsgId: `init_${crypto.randomBytes(6).toString("hex")}`,
            text: params.initialPrompt.trim(),
            model: params.model,
            effort: params.effort
          });
        }
        return this.store.getConversation(acpSessionId) || conv;
      }
    }

    const id = `conv_${crypto.randomBytes(6).toString("hex")}`;
    const conv: Conversation = {
      id,
      projectId: params.projectId,
      title: params.title || "新对话",
      summary: "",
      runState: "RUN_STATE_IDLE",
      model: params.model,
      effort: params.effort,
      pinned: false,
      starred: false,
      archived: false,
      tags: ["mobile"],
      groupId: "",
      latestSequence: 0,
      createdAtMs: now,
      updatedAtMs: now,
      source: "acp"
    };
    this.store.upsertConversation(conv);
    return conv;
  }

  public async sendPrompt(params: {
    conversationId: string;
    clientMsgId: string;
    text: string;
    model?: string;
    effort?: string;
    references?: ContextReference[];
    attachments?: { id: string; fileName: string; mimeType: string; dataBase64?: string }[];
  }): Promise<{ accepted: boolean; userMessageSequence: number; redirectedConversationId?: string }> {
    const existingSeq = this.store.checkIdempotency(params.clientMsgId);
    if (existingSeq !== null) {
      return { accepted: true, userMessageSequence: existingSeq };
    }

    const conv = this.store.getConversation(params.conversationId);
    if (!conv) throw new Error("Conversation not found");

    const model = params.model || conv.model || "Gemini 4 Neon";
    const effort = params.effort || conv.effort || "high";
    const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;

    // Auto-title empty "新对话" based on first user prompt
    if (conv.title === "新对话" || conv.title === "New Conversation") {
      const autoTitle = params.text.replace(/\s+/g, " ").trim().slice(0, 34);
      this.store.updateConversationFields(params.conversationId, { title: autoTitle, model, effort });
      this.syncTitleToDesktopLS(params.conversationId, autoTitle).catch(() => {});
    } else if (params.model || params.effort) {
      this.store.updateConversationFields(params.conversationId, { model, effort });
    }

    this.recordRecentMobilePrompt(params.conversationId, params.text);

    const userEvt = this.store.appendEvent(
      params.conversationId,
      turnId,
      {
        type: "userMessage",
        clientMsgId: params.clientMsgId,
        text: params.text,
        references: params.references || [],
        attachments: (params.attachments || []).map(({ id, fileName, mimeType }) => ({ id, fileName, mimeType }))
      },
      params.clientMsgId
    );

    const abort = new AbortController();
    this.activeAbortControllers.set(params.conversationId, abort);
    this.store.appendEvent(params.conversationId, turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: `正在连接 ${model} (${effort})...`
    });

    if (this.demoMode) {
      this.runSimulatedTurn(params.conversationId, turnId, params.text, params.references || [], abort.signal).catch((err) => {
        this.emitError(params.conversationId, turnId, String(err));
      });
    } else {
      // Execute directly IN-PLACE inside the shared Antigravity desktop conversation UUID via ACP.
      // Never forks or spawns a duplicate desktop conversation!
      this.runViaDesktopAcp(
        conv,
        turnId,
        params.text,
        model,
        effort,
        params.references || [],
        params.attachments || [],
        abort.signal
      ).catch((err) => {
        if (!abort.signal.aborted) {
          this.emitError(params.conversationId, turnId, err instanceof Error ? err.message : String(err));
        }
      });
    }

    return { accepted: true, userMessageSequence: userEvt.sequence };
  }

  private async mintAcpDesktopSession(cwd: string): Promise<string | null> {
    return await new Promise<string | null>((resolve) => {
      const proc = spawn("agy", ["acp", "--app-data-dir", this.appDataDirName, "--stdio"], {
        cwd,
        env: { ...process.env },
        stdio: ["pipe", "pipe", "pipe"]
      });
      let buf = "";
      let resolved = false;
      let createdId: string | null = null;
      const done = (val: string | null) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        try { proc.kill("SIGTERM"); } catch { /* ignore */ }
        resolve(val);
      };
      const timer = setTimeout(() => done(createdId), 12_000);
      const send = (obj: Record<string, unknown>) => {
        try { proc.stdin?.write(JSON.stringify(obj) + "\n"); } catch { /* ignore */ }
      };

      proc.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith("{")) continue;
          let msg: Record<string, unknown>;
          try { msg = JSON.parse(t) as Record<string, unknown>; } catch { continue; }
          if (msg.id === 1) {
            send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, mcpServers: [] } });
          } else if (msg.id === 2) {
            const res = (msg.result || {}) as Record<string, unknown>;
            createdId = typeof res.sessionId === "string" && res.sessionId ? res.sessionId : null;
            if (createdId) {
              send({ jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId: createdId } });
            } else {
              done(null);
            }
          } else if (msg.id === 3) {
            done(createdId);
          }
        }
      });
      proc.on("error", () => done(null));
      proc.on("close", () => done(createdId));
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "agy-bridge", version: "1.0.0" } }
      });
    });
  }

  /**
   * Unified in-place execution engine via `agy acp --app-data-dir antigravity --stdio`.
   * Appends turns directly to the exact same conversation UUID used by Desktop Antigravity
   * (zero duplicate sessions, zero history-summary hacks, full KV-cache reuse, live streaming & approvals).
   */
  private async runViaDesktopAcp(
    conv: Conversation,
    turnId: string,
    text: string,
    model: string,
    effort: string,
    references: ContextReference[],
    attachments: { id: string; fileName: string; mimeType: string; dataBase64?: string }[],
    signal: AbortSignal
  ): Promise<void> {
    const project = this.store.getProject(conv.projectId);
    const cwd = project?.rootPath && fs.existsSync(project.rootPath) ? project.rootPath : process.cwd();
    const hostSettings = this.store.getHostSettings();

    const refPrefix = references.length > 0
      ? `参考上下文：\n${references.map((r) => `- ${r.displayLabel} (${r.value})`).join("\n")}\n\n`
      : "";
    const fullPrompt = `${refPrefix}${text}`;

    const isUuidConv = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conv.id);
    const targetResumeId = this.cliSessionMap.get(conv.id) || (isUuidConv ? conv.id : undefined);

    const acpArgs = ["acp", "--app-data-dir", this.appDataDirName, "--stdio"];
    if (hostSettings.toolExecutionPolicy === "always-proceed") {
      acpArgs.push("--dangerously-skip-permissions");
    }

    this.activeCliRelayConvs.add(conv.id);
    let streamedAnyText = false;
    let activeSessionId = targetResumeId || "";
    const toolCallState = new Map<string, { toolName: string; summary: string; argsJson: string; startedAtMs: number }>();

    try {
      const proc = spawn("agy", acpArgs, {
        cwd,
        env: { ...process.env },
        stdio: ["pipe", "pipe", "pipe"]
      });
      this.activeChildProcs.set(conv.id, proc);

      let nextRpcId = 1;
      let stdoutBuf = "";
      let stderrText = "";
      const pendingRpc = new Map<number, { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }>();

      const sendRaw = (payload: Record<string, unknown>) => {
        if (!proc.stdin || proc.stdin.destroyed) return;
        proc.stdin.write(JSON.stringify(payload) + "\n");
      };

      const callRpc = (method: string, params: Record<string, unknown>, timeoutMs = 0): Promise<Record<string, unknown>> => {
        const id = nextRpcId++;
        return new Promise((resolve, reject) => {
          let timer: NodeJS.Timeout | undefined;
          if (timeoutMs > 0) {
            timer = setTimeout(() => {
              pendingRpc.delete(id);
              reject(new Error(`ACP ${method} timed out`));
            }, timeoutMs);
          }
          pendingRpc.set(id, {
            resolve: (val) => {
              if (timer) clearTimeout(timer);
              resolve(val);
            },
            reject: (err) => {
              if (timer) clearTimeout(timer);
              reject(err);
            }
          });
          sendRaw({ jsonrpc: "2.0", id, method, params });
        });
      };

      const handlePermissionRequest = async (reqId: unknown, params: Record<string, unknown>) => {
        const toolCall = (params.toolCall || {}) as Record<string, unknown>;
        const options = Array.isArray(params.options)
          ? (params.options as Array<{ optionId?: string; kind?: string; name?: string }>)
          : [];
        const toolName = String(toolCall.name || toolCall.title || "tool");
        const rawInput = (toolCall.rawInput && typeof toolCall.rawInput === "object")
          ? (toolCall.rawInput as Record<string, unknown>)
          : {};
        const commandOrTarget = summarizeToolArgs(toolName, rawInput) || String(toolCall.title || toolName);
        const risk = classifyRisk(toolName, commandOrTarget);

        const pickOption = (decision: ApprovalDecision): string => {
          if (decision === "APPROVAL_DECISION_DENY") {
            return options.find((o) => String(o.kind || "").includes("reject"))?.optionId
              || options[options.length - 1]?.optionId || "reject_once";
          }
          if (decision === "APPROVAL_DECISION_APPROVE_ALWAYS") {
            return options.find((o) => String(o.kind || "").includes("allow_always"))?.optionId
              || options.find((o) => String(o.kind || "").includes("allow"))?.optionId
              || options[0]?.optionId || "allow_always";
          }
          return options.find((o) => String(o.kind || "").includes("allow_once"))?.optionId
            || options.find((o) => String(o.kind || "").includes("allow"))?.optionId
            || options[0]?.optionId || "allow_once";
        };

        if (hostSettings.toolExecutionPolicy === "always-proceed") {
          sendRaw({ jsonrpc: "2.0", id: reqId, result: { outcome: { outcome: "selected", optionId: pickOption("APPROVAL_DECISION_APPROVE_ONCE") } } });
          return;
        }

        const approvalId = `apr_${crypto.randomBytes(5).toString("hex")}`;
        this.store.appendEvent(conv.id, turnId, {
          type: "approvalRequest",
          approval: {
            approvalId,
            toolName,
            title: String(toolCall.title || `允许执行 ${toolName}？`),
            commandOrTarget,
            rationale: risk.riskLevel === "RISK_LEVEL_HIGH"
              ? "检测到高危系统或破坏性操作，需要移动端 Face ID 确认。"
              : "Antigravity 请求授权执行该操作。",
            riskLevel: risk.riskLevel,
            requireBiometric: risk.requireBiometric
          }
        });
        this.store.appendEvent(conv.id, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_WAITING_APPROVAL",
          focus: `等待审批: ${toolName}`
        });
        this.onPushEvent?.(conv.id, "需要审批操作", commandOrTarget, risk.riskLevel, approvalId);

        const decision = await new Promise<ApprovalDecision>((resolve) => {
          const onAbortWait = () => {
            this.pendingApprovals.delete(approvalId);
            resolve("APPROVAL_DECISION_DENY");
          };
          signal.addEventListener("abort", onAbortWait, { once: true });
          this.pendingApprovals.set(approvalId, {
            approvalId,
            conversationId: conv.id,
            turnId,
            resolve: (d) => {
              signal.removeEventListener("abort", onAbortWait);
              resolve(d);
            }
          });
        });

        sendRaw({
          jsonrpc: "2.0",
          id: reqId,
          result: { outcome: { outcome: "selected", optionId: pickOption(decision) } }
        });
      };

      const handleUpdate = (u: Record<string, unknown>) => {
        const kind = String(u.sessionUpdate || u.type || "");
        if (kind === "agent_thought_chunk") {
          const content = (u.content || {}) as Record<string, unknown>;
          const delta = typeof content.text === "string" ? content.text : "";
          if (delta) {
            this.store.appendEvent(conv.id, turnId, {
              type: "thinkingDelta",
              delta,
              completed: false
            });
          }
        } else if (kind === "agent_message_chunk") {
          const content = (u.content || {}) as Record<string, unknown>;
          const delta = typeof content.text === "string" ? content.text : "";
          if (delta) {
            streamedAnyText = true;
            this.store.appendEvent(conv.id, turnId, {
              type: "textDelta",
              delta,
              completed: false
            });
          }
        } else if (kind === "tool_call" || kind === "tool_call_update") {
          const callId = String(u.toolCallId || `acp_tool_${Date.now()}`);
          const prev = toolCallState.get(callId);
          const rawArgs = (u.args && typeof u.args === "object")
            ? (u.args as Record<string, unknown>)
            : ((u.rawInput && typeof u.rawInput === "object") ? (u.rawInput as Record<string, unknown>) : {});
          const toolName = String(u.name || prev?.toolName || u.kind || "tool");
          const summary =
            String(u.title || "").trim() ||
            summarizeToolArgs(toolName, rawArgs) ||
            prev?.summary ||
            toolName;
          const argsJson = Object.keys(rawArgs).length > 0
            ? JSON.stringify(rawArgs).slice(0, 600)
            : (prev?.argsJson || "{}");
          const startedAtMs = prev?.startedAtMs || Date.now();
          toolCallState.set(callId, { toolName, summary, argsJson, startedAtMs });

          const rawStatus = String(u.status || "in_progress").toLowerCase();
          const status: "running" | "succeeded" | "failed" | "rejected" =
            rawStatus === "completed" || rawStatus === "done" || rawStatus === "succeeded" ? "succeeded" :
            rawStatus === "failed" || rawStatus === "error" ? "failed" :
            rawStatus === "cancelled" || rawStatus === "rejected" ? "rejected" : "running";

          let outputPreview = "";
          if (u.rawOutput !== undefined) {
            outputPreview = typeof u.rawOutput === "string"
              ? u.rawOutput.slice(0, 700)
              : JSON.stringify(u.rawOutput).slice(0, 700);
          }

          if (status === "running") {
            this.store.appendEvent(conv.id, turnId, {
              type: "runStateChanged",
              state: "RUN_STATE_RUNNING",
              focus: `执行 ${toolName}: ${summary.slice(0, 48)}`
            });
          }

          this.store.appendEvent(conv.id, turnId, {
            type: "toolCall",
            toolCall: {
              callId,
              toolName,
              category: inferToolCategory(toolName),
              summary,
              argumentsJson: argsJson,
              outputPreview,
              status,
              durationMs: status === "running" ? 0 : Math.max(1, Date.now() - startedAtMs)
            }
          });
        } else if (kind === "session_info_update") {
          const newTitle = typeof u.title === "string" ? u.title.trim() : "";
          if (newTitle && newTitle !== conv.title && (conv.title === "新对话" || conv.title === "New Conversation" || conv.title === "未命名对话")) {
            this.store.updateConversationFields(conv.id, { title: newTitle });
          }
        }
      };

      proc.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split("\n");
        stdoutBuf = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            continue;
          }

          if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
            const waiter = pendingRpc.get(msg.id);
            if (waiter) {
              pendingRpc.delete(msg.id);
              if (msg.error) {
                const errObj = msg.error as { message?: string; data?: unknown };
                waiter.reject(new Error(errObj.message || JSON.stringify(errObj)));
              } else {
                waiter.resolve((msg.result || {}) as Record<string, unknown>);
              }
            }
          } else if (msg.method === "session/update") {
            const p = (msg.params || {}) as Record<string, unknown>;
            if (p.update && typeof p.update === "object") {
              handleUpdate(p.update as Record<string, unknown>);
            }
          } else if (msg.method === "session/request_permission" && msg.id !== undefined) {
            handlePermissionRequest(msg.id, (msg.params || {}) as Record<string, unknown>).catch(() => {});
          }
        }
      });

      proc.stderr?.on("data", (chunk: Buffer) => {
        stderrText += chunk.toString("utf8");
      });

      const procClosed = new Promise<number | null>((resolve) => {
        proc.on("close", (code) => {
          for (const [, waiter] of pendingRpc) {
            waiter.reject(new Error(stderrText.trim() || `ACP process exited (${code})`));
          }
          pendingRpc.clear();
          resolve(code);
        });
      });

      const onAbort = () => {
        if (activeSessionId) {
          sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: activeSessionId } });
        }
        setTimeout(() => {
          try { proc.kill("SIGTERM"); } catch { /* ignore */ }
        }, 350);
      };
      signal.addEventListener("abort", onAbort, { once: true });

      try {
        // 1. Initialize ACP handshake
        await callRpc("initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "agy-bridge", version: "1.0.0" }
        }, 12_000);

        // 2. Resume exact desktop conversation UUID in-place (or mint once for non-UUID legacy IDs)
        let sessionResp: Record<string, unknown>;
        if (targetResumeId) {
          try {
            sessionResp = await callRpc("session/resume", {
              sessionId: targetResumeId,
              cwd,
              mcpServers: []
            }, 20_000);
            activeSessionId = String(sessionResp.sessionId || targetResumeId);
          } catch {
            // Fallback to session/load if resume rejected
            sessionResp = await callRpc("session/load", {
              sessionId: targetResumeId,
              cwd,
              mcpServers: []
            }, 20_000);
            activeSessionId = String(sessionResp.sessionId || targetResumeId);
          }
        } else {
          sessionResp = await callRpc("session/new", { cwd, mcpServers: [] }, 20_000);
          activeSessionId = String(sessionResp.sessionId || "");
        }

        if (!activeSessionId) {
          throw new Error("ACP did not return a valid sessionId");
        }
        this.cliSessionMap.set(conv.id, activeSessionId);
        this.activeAcpHandles.set(conv.id, {
          sessionId: activeSessionId,
          cancel: onAbort
        });

        // 3. Apply selected model & effort cleanly
        const modelsObj = (sessionResp.models || {}) as {
          currentModelId?: string;
          availableModels?: Array<{ modelId: string; name?: string }>;
        };
        const targetModelId = resolveAcpModelId(model, effort, modelsObj.availableModels || []);
        if (targetModelId && targetModelId !== modelsObj.currentModelId) {
          await callRpc("session/set_model", { sessionId: activeSessionId, modelId: targetModelId }, 8_000).catch(() => {});
        }

        // 4. Apply execution mode (matches desktop auto-approve for safe tools)
        const targetModeId = hostSettings.toolExecutionPolicy === "strict" ? "default" : "auto";
        await callRpc("session/set_mode", { sessionId: activeSessionId, modeId: targetModeId }, 6_000).catch(() => {});

        this.store.appendEvent(conv.id, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_RUNNING",
          focus: `${model} 思考中...`
        });

        // 5. Build multimodal prompt blocks (text + optional iOS image attachments)
        const promptBlocks: Array<Record<string, unknown>> = [{ type: "text", text: fullPrompt }];
        for (const att of attachments) {
          if (att.dataBase64 && att.mimeType.startsWith("image/")) {
            promptBlocks.push({
              type: "image",
              data: att.dataBase64,
              mimeType: att.mimeType
            });
          }
        }

        // 6. Run turn in-place inside the shared Antigravity conversation
        await callRpc("session/prompt", {
          sessionId: activeSessionId,
          prompt: promptBlocks
        });

        // 7. Release session immediately so switching back to Desktop Antigravity is zero-friction
        await callRpc("session/close", { sessionId: activeSessionId }, 5_000).catch(() => {});
      } finally {
        signal.removeEventListener("abort", onAbort);
        this.activeAcpHandles.delete(conv.id);
        this.activeChildProcs.delete(conv.id);
        this.activeAbortControllers.delete(conv.id);
        try { proc.stdin?.end(); } catch { /* ignore */ }
        try { proc.kill("SIGTERM"); } catch { /* ignore */ }
        await Promise.race([procClosed, new Promise((r) => setTimeout(r, 800))]);
      }

      if (!signal.aborted) {
        this.store.appendEvent(conv.id, turnId, { type: "thinkingDelta", delta: "", completed: true });
        this.store.appendEvent(conv.id, turnId, { type: "textDelta", delta: "", completed: true });
        this.emitDiffSummary(conv.id, turnId, conv.projectId);
        this.store.appendEvent(conv.id, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_IDLE",
          focus: "已完成"
        });
        this.onPushEvent?.(conv.id, "任务已完成", `${conv.title} 已完成回复`);
      }
    } finally {
      this.advanceMirroredStepIndexToLatest(conv.id);
      this.activeCliRelayConvs.delete(conv.id);
      // Re-sync cursor after brief flush grace so trailing transcript writes never double-echo
      setTimeout(() => {
        if (!this.activeCliRelayConvs.has(conv.id)) {
          this.advanceMirroredStepIndexToLatest(conv.id);
        }
      }, 650);
    }
  }

  private recordRecentMobilePrompt(conversationId: string, text: string): void {
    const now = Date.now();
    const list = (this.recentMobilePrompts.get(conversationId) || []).filter((x) => now - x.atMs < 20_000);
    list.push({ text: text.trim(), atMs: now });
    this.recentMobilePrompts.set(conversationId, list);
  }

  private consumeRecentMobilePrompt(conversationId: string, text: string): boolean {
    const now = Date.now();
    const list = (this.recentMobilePrompts.get(conversationId) || []).filter((x) => now - x.atMs < 20_000);
    const trimmed = text.trim();
    const idx = list.findIndex((x) => x.text === trimmed || trimmed.endsWith(x.text));
    if (idx === -1) {
      this.recentMobilePrompts.set(conversationId, list);
      return false;
    }
    list.splice(idx, 1);
    this.recentMobilePrompts.set(conversationId, list);
    return true;
  }

  private advanceMirroredStepIndexToLatest(conversationId: string): void {
    const transcriptPath = path.join(this.appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(transcriptPath)) return;
    try {
      const stat = fs.statSync(transcriptPath);
      const raw = fs.readFileSync(transcriptPath, "utf8");
      const lines = raw.split("\n");
      let maxIdx = this.mirroredStepIndices.get(conversationId) ?? -1;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof obj.step_index === "number") {
            maxIdx = Math.max(maxIdx, obj.step_index);
          }
        } catch {
          // ignore
        }
      }
      if (maxIdx >= 0) {
        this.mirroredStepIndices.set(conversationId, maxIdx);
      }
      this.transcriptFileCursors.set(conversationId, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        offset: stat.size,
        remainder: ""
      });
    } catch {
      // ignore
    }
  }

  public async syncAnnotationsToDesktopLS(
    conversationId: string,
    annotations: { title?: string; pinned?: boolean; starred?: boolean; archived?: boolean }
  ): Promise<void> {
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!lsAddr || !csrf) return;
    const clean: Record<string, unknown> = {};
    if (annotations.title !== undefined) clean.title = annotations.title;
    if (annotations.pinned !== undefined) clean.pinned = annotations.pinned;
    if (annotations.starred !== undefined) clean.starred = annotations.starred;
    if (annotations.archived !== undefined) clean.archived = annotations.archived;
    if (Object.keys(clean).length === 0) return;

    await fetch(`http://${lsAddr}/product.v1.ConversationService/UpdateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf
      },
      body: JSON.stringify({ conversationId, annotations: clean }),
      signal: AbortSignal.timeout(2500)
    });
  }

  public async deleteInDesktopLS(conversationId: string): Promise<void> {
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!lsAddr || !csrf) return;
    await fetch(`http://${lsAddr}/product.v1.ConversationService/DeleteConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(2500)
    });
  }

  private async syncTitleToDesktopLS(conversationId: string, title: string): Promise<void> {
    await this.syncAnnotationsToDesktopLS(conversationId, { title });
  }

  public cancelRun(conversationId: string): boolean {
    const handle = this.activeAcpHandles.get(conversationId);
    if (handle) {
      try {
        handle.cancel();
      } catch {
        // ignore
      }
      this.activeAcpHandles.delete(conversationId);
    }
    const abort = this.activeAbortControllers.get(conversationId);
    if (abort) {
      abort.abort();
      this.activeAbortControllers.delete(conversationId);
    }
    const proc = this.activeChildProcs.get(conversationId);
    if (proc) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.activeChildProcs.delete(conversationId);
    }
    const poller = this.activeDesktopPollers.get(conversationId);
    if (poller) {
      clearInterval(poller);
      this.activeDesktopPollers.delete(conversationId);
    }
    this.store.appendEvent(conversationId, `cancel_${Date.now()}`, {
      type: "runStateChanged",
      state: "RUN_STATE_IDLE",
      focus: "已中止"
    });
    return true;
  }

  public submitApproval(params: {
    conversationId: string;
    approvalId: string;
    decision: ApprovalDecision;
    reason?: string;
  }): boolean {
    const pending = this.pendingApprovals.get(params.approvalId);
    if (!pending) return false;
    this.pendingApprovals.delete(params.approvalId);
    this.store.appendEvent(params.conversationId, pending.turnId, {
      type: "approvalResolved",
      approvalId: params.approvalId,
      decision: params.decision,
      reason: params.reason || ""
    });
    this.store.appendEvent(params.conversationId, pending.turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: params.decision === "APPROVAL_DECISION_DENY" ? "处理已拒绝命令" : "正在执行已批准命令"
    });
    pending.resolve(params.decision, params.reason || "");
    return true;
  }

  public answerQuestion(params: {
    conversationId: string;
    questionId: string;
    selectedOptionIds: string[];
    customText: string;
  }): boolean {
    const pending = this.pendingQuestions.get(params.questionId);
    if (!pending) return false;
    this.pendingQuestions.delete(params.questionId);
    this.store.appendEvent(params.conversationId, pending.turnId, {
      type: "questionAnswered",
      questionId: params.questionId,
      selectedOptionIds: params.selectedOptionIds,
      customText: params.customText
    });
    this.store.appendEvent(params.conversationId, pending.turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: "根据你的选择继续执行"
    });
    pending.resolve(params.selectedOptionIds, params.customText);
    return true;
  }

  private async runSimulatedTurn(
    conversationId: string,
    turnId: string,
    text: string,
    references: ContextReference[],
    signal: AbortSignal
  ): Promise<void> {
    const conv = this.store.getConversation(conversationId);
    const sleep = (ms: number) => new Promise<void>((res, rej) => {
      const t = setTimeout(res, ms);
      signal.addEventListener("abort", () => {
        clearTimeout(t);
        rej(new Error("aborted"));
      }, { once: true });
    });

    try {
      const thoughtChunks = [
        "正在检查工作区 Git 状态与最近变更，定位需要修改的核心模块...\n",
        `用户指令：「${text.slice(0, 60)}」`,
        references.length > 0 ? `，附带上下文引用 ${references.map((r) => r.displayLabel).join(", ")}。\n` : "。\n",
        "将先读取关键配置文件并验证构建环境，如涉及终端命令执行则请求移动端审批。"
      ];
      for (const chunk of thoughtChunks) {
        await sleep(160);
        this.store.appendEvent(conversationId, turnId, { type: "thinkingDelta", delta: chunk, completed: false });
      }
      this.store.appendEvent(conversationId, turnId, { type: "thinkingDelta", delta: "", completed: true });

      const tools = [
        { id: `c_${Date.now()}_1`, name: "read_file", cat: "read" as const, summary: "读取 PRD-Technical-Design.md" },
        { id: `c_${Date.now()}_2`, name: "grep_search", cat: "search" as const, summary: "检索 SmartMultipath 传输状态机" }
      ];
      for (const t of tools) {
        this.store.appendEvent(conversationId, turnId, {
          type: "toolCall",
          toolCall: {
            callId: t.id,
            toolName: t.name,
            category: t.cat,
            summary: t.summary,
            argumentsJson: JSON.stringify({ query: t.summary }),
            outputPreview: "",
            status: "running",
            durationMs: 0
          }
        });
        await sleep(220);
        this.store.appendEvent(conversationId, turnId, {
          type: "toolCall",
          toolCall: {
            callId: t.id,
            toolName: t.name,
            category: t.cat,
            summary: t.summary,
            argumentsJson: JSON.stringify({ query: t.summary }),
            outputPreview: "Found 4 matching symbols in AgyTransport & AgyDomain",
            status: "succeeded",
            durationMs: 220
          }
        });
      }

      if (/审批|approve|deploy|rm\s+-rf|run|test|构建|发布/i.test(text)) {
        const isHigh = /rm\s+-rf|force|prod|发布|deploy/i.test(text);
        const cmd = isHigh
          ? "git push origin main --force && rm -rf ./DerivedData/Cache"
          : "xcodebuild test -scheme AgyGo -destination 'platform=iOS Simulator,name=iPhone 17'";
        const risk = classifyRisk("run_command", cmd);
        const approvalId = `apr_${crypto.randomBytes(5).toString("hex")}`;

        this.store.appendEvent(conversationId, turnId, {
          type: "approvalRequest",
          approval: {
            approvalId,
            toolName: "run_command",
            title: isHigh ? "高危终端命令需要 Face ID 确认" : "允许运行自动化测试命令？",
            commandOrTarget: cmd,
            rationale: isHigh
              ? "检测到强制推送或递归删除操作，已触发高风险生物识别保护。"
              : "验证本次修改后的 iOS 单元测试与多路径断线续传用例。",
            riskLevel: risk.riskLevel,
            requireBiometric: risk.requireBiometric
          }
        });
        this.store.appendEvent(conversationId, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_WAITING_APPROVAL",
          focus: "等待移动端审批命令"
        });
        this.onPushEvent?.(conversationId, "需要审批终端命令", cmd, risk.riskLevel, approvalId);

        const decision = await new Promise<ApprovalDecision>((resolve) => {
          this.pendingApprovals.set(approvalId, {
            approvalId,
            conversationId,
            turnId,
            resolve: (d) => resolve(d)
          });
        });

        this.store.appendEvent(conversationId, turnId, {
          type: "toolCall",
          toolCall: {
            callId: `cmd_${Date.now()}`,
            toolName: "run_command",
            category: "command",
            summary: cmd.slice(0, 64),
            argumentsJson: JSON.stringify({ command: cmd }),
            outputPreview: decision === "APPROVAL_DECISION_DENY"
              ? "Command rejected by user from iOS client."
              : "Executed 18 tests, with 0 failures (0.84s)",
            status: decision === "APPROVAL_DECISION_DENY" ? "rejected" : "succeeded",
            durationMs: 840
          }
        });
      }

      const reply = [
        `已完成针对 **「${text.slice(0, 48)}」** 的分析与执行：\n\n`,
        "### 核心变更摘要\n",
        "- **桌面端双向实时同步**：新建对话直连官方 `ConversationService`，实时呈现于桌面端对应 Project 文件夹下。\n",
        "- **逐 Token 流式输出**：实时解析 `text_delta`、`thinking_delta` 与工具执行状态，零模型配置报错。\n"
      ];
      for (const piece of reply) {
        await sleep(90);
        this.store.appendEvent(conversationId, turnId, { type: "textDelta", delta: piece, completed: false });
      }
      this.store.appendEvent(conversationId, turnId, { type: "textDelta", delta: "", completed: true });

      this.emitDiffSummary(conversationId, turnId, conv?.projectId);
      this.store.appendEvent(conversationId, turnId, {
        type: "runStateChanged",
        state: "RUN_STATE_IDLE",
        focus: "已完成"
      });
    } catch (err) {
      if (!signal.aborted) this.emitError(conversationId, turnId, String(err));
    } finally {
      this.activeAbortControllers.delete(conversationId);
    }
  }

  private emitDiffSummary(conversationId: string, turnId: string, projectId?: string): void {
    if (!projectId) return;
    const diff = this.workspace.getWorkspaceDiff(projectId);
    this.store.appendEvent(conversationId, turnId, {
      type: "diffSummary",
      projectId,
      filesChanged: diff.files.length,
      insertions: diff.totalInsertions,
      deletions: diff.totalDeletions
    });
  }

  private emitError(conversationId: string, turnId: string, message: string): void {
    this.store.appendEvent(conversationId, turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_ERROR",
      focus: "执行出错",
      errorMessage: message
    });
  }
}

export function resolveAcpModelId(
  model: string,
  effort: string,
  availableModels: Array<{ modelId: string; name?: string }> = []
): string {
  const m = (model || "").toLowerCase();
  const effLower = (effort || "high").toLowerCase();
  const eff =
    effLower === "xhigh" || effLower === "max" ? "xhigh" :
    effLower === "low" ? "low" :
    effLower === "medium" ? "medium" : "high";

  // Direct exact match against available ACP model IDs first
  if (availableModels.some((x) => x.modelId.toLowerCase() === m)) {
    return availableModels.find((x) => x.modelId.toLowerCase() === m)!.modelId;
  }

  let candidate = `gemini-4-neon-${eff}`;
  if (m.includes("opus")) {
    candidate = `claude-opus-5-5-${eff === "xhigh" ? "high" : eff}`;
  } else if (m.includes("sonnet")) {
    candidate = `claude-sonnet-5-5-${eff === "xhigh" ? "high" : eff}`;
  } else if (m.includes("orchestrator")) {
    candidate = m.includes("neon") ? "gemini-pro-orchestrator-neon" : "gemini-pro-orchestrator";
  } else if (m.includes("carbon")) {
    candidate = `gemini-4-carbon-${eff === "xhigh" ? "high" : eff}`;
  } else if (m.includes("helium")) {
    candidate = `gemini-helium-${eff}`;
  } else if (m.includes("hydrogen")) {
    candidate = `gemini-4-hydrogen-${eff}`;
  } else if (m.includes("neon")) {
    candidate = `gemini-4-neon-${eff}`;
  }

  if (availableModels.length === 0) return candidate;
  const exact = availableModels.find((x) => x.modelId === candidate);
  if (exact) return exact.modelId;

  // Fallback to same family if specific effort tier isn't offered
  const family = candidate.replace(/-(low|medium|high|xhigh)$/, "");
  const sameFamily = availableModels.find((x) => x.modelId.startsWith(family));
  if (sameFamily) return sameFamily.modelId;

  return availableModels[0].modelId;
}

function mapModelToConversationServiceTier(model: string): "pro" | "flash" | "flash_lite" {
  const m = model.toLowerCase();
  if (m.includes("neon") || m.includes("carbon") || m.includes("pro")) return "pro";
  if (m.includes("lite")) return "flash_lite";
  return "flash";
}

function extractUserRequestText(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (match && match[1]) return match[1].trim();
  return raw.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, "").trim();
}

function summarizeToolArgs(toolName: string, args: Record<string, unknown>): string {
  const clean = (v: unknown) => String(v ?? "").replace(/^"|"$/g, "");
  if (args.CommandLine) return clean(args.CommandLine).slice(0, 72);
  if (args.Path) return path.basename(clean(args.Path));
  if (args.AbsolutePath) return path.basename(clean(args.AbsolutePath));
  if (args.TargetFile) return path.basename(clean(args.TargetFile));
  if (args.DirectoryPath) return path.basename(clean(args.DirectoryPath)) || clean(args.DirectoryPath);
  if (args.SearchPath) return path.basename(clean(args.SearchPath));
  if (args.Query) return clean(args.Query).slice(0, 64);
  if (args.query) return clean(args.query).slice(0, 64);
  if (args.focus) return clean(args.focus).slice(0, 64);
  return toolName;
}

function mapLsRunState(raw?: string): RunState {
  switch (raw) {
    case "RUN_STATE_RUNNING":
      return "RUN_STATE_RUNNING";
    case "RUN_STATE_CANCELLING":
      return "RUN_STATE_CANCELLING";
    default:
      return "RUN_STATE_IDLE";
  }
}

function inferToolCategory(name: string): "read" | "edit" | "command" | "search" | "mcp" | "agent" {
  const n = name.toLowerCase();
  if (n.includes("read") || n.includes("view") || n.includes("list")) return "read";
  if (n.includes("edit") || n.includes("write") || n.includes("patch") || n.includes("replace")) return "edit";
  if (n.includes("command") || n.includes("bash") || n.includes("shell") || n.includes("term")) return "command";
  if (n.includes("search") || n.includes("grep") || n.includes("find")) return "search";
  if (n.includes("mcp")) return "mcp";
  return "agent";
}
