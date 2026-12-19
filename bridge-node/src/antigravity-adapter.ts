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
 * Dual-Mode Antigravity Runtime Adapter:
 * 1. Desktop Sync (Primary): Syncs real desktop Projects & Conversations from `ConversationService`
 *    + `conversation_summaries.db`, parses real `transcript.jsonl` (`USER_INPUT` / `PLANNER_RESPONSE`),
 *    and creates new conversations directly in the running desktop Antigravity Language Server so
 *    they appear live in the desktop sidebar.
 * 2. Real-Time Streaming Engine (`agy -p --output-format stream-json --model "<ValidModel>"`):
 *    Provides token-by-token streaming (`text_delta`, `thinking_delta`, tool steps) with valid model
 *    resolution and multi-turn `--conversation` resumption — eliminating "plan model not specified".
 */
export class AntigravityAdapter {
  private readonly store: EventStore;
  private readonly workspace: WorkspaceEngine;
  private readonly demoMode: boolean;
  private readonly appDataDir: string;
  private readonly onPushEvent?: AntigravityAdapterOptions["onPushEvent"];

  private readonly pendingApprovals: Map<string, PendingApproval> = new Map();
  private readonly pendingQuestions: Map<string, PendingQuestion> = new Map();
  private readonly activeAbortControllers: Map<string, AbortController> = new Map();
  private readonly activeChildProcs: Map<string, ChildProcess> = new Map();
  private readonly cliSessionMap: Map<string, string> = new Map();
  private readonly mirroredStepIndices: Map<string, number> = new Map();
  private readonly transcriptFileCursors: Map<string, { size: number; mtimeMs: number; offset: number; remainder: string }> = new Map();
  private readonly lastUserTurnIdByConv: Map<string, string> = new Map();
  private readonly activeDesktopPollers: Map<string, NodeJS.Timeout> = new Map();
  private readonly activeCliRelayConvs: Set<string> = new Set();
  private mirrorTimer: NodeJS.Timeout | null = null;

  constructor(store: EventStore, workspace: WorkspaceEngine, opts: AntigravityAdapterOptions = {}) {
    this.store = store;
    this.workspace = workspace;
    this.demoMode = Boolean(opts.demoMode);
    this.appDataDir = opts.appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity");
    this.onPushEvent = opts.onPushEvent;
  }

  public hasDesktopLS(): boolean {
    return Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);
  }

  public startDesktopMirror(): void {
    this.syncDesktopState().catch(() => {});
    this.mirrorTimer = setInterval(() => {
      this.syncDesktopState().catch(() => {});
    }, 2500);
  }

  public stop(): void {
    if (this.mirrorTimer) clearInterval(this.mirrorTimer);
    for (const timer of this.activeDesktopPollers.values()) clearInterval(timer);
    this.activeDesktopPollers.clear();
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
      const upperStatus = row.status.toUpperCase();
      const runState: RunState =
        (upperStatus.endsWith("_RUNNING") || upperStatus === "RUNNING")
          ? "RUN_STATE_RUNNING"
          : (existing?.runState || "RUN_STATE_IDLE");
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
          if (cleanText) {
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
   * Creates a conversation directly in Desktop Antigravity 2.0 via official ConversationService
   * whenever the desktop Language Server is online, guaranteeing instant desktop sidebar sync.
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

    if (!this.demoMode && lsAddr && csrf) {
      try {
        const body: Record<string, unknown> = {
          title: params.title || "新对话",
          model: mapModelToConversationServiceTier(params.model)
        };
        if (params.projectId && params.projectId !== "outside-of-project" && !params.projectId.startsWith("proj_")) {
          body.projectId = params.projectId;
        }
        if (params.initialPrompt && params.initialPrompt.trim().length > 0) {
          body.prompt = [{ text: params.initialPrompt.trim() }];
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
              runState: mapLsRunState(data.conversation.state?.runState),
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
              this.watchDesktopConversationRun(createdId);
            }
            return conv;
          }
        }
      } catch {
        // Fallback to local/CLI conversation creation below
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
    const existingEvents = this.store.getEventsAfter(params.conversationId, 0, 5);
    const isFirstTurnOfEmptyConv = existingEvents.length === 0;

    // Auto-title empty "新对话" based on first user prompt
    if (conv.title === "新对话" || conv.title === "New Conversation") {
      const autoTitle = params.text.replace(/\s+/g, " ").trim().slice(0, 34);
      this.store.updateConversationFields(params.conversationId, { title: autoTitle, model, effort });
      this.syncTitleToDesktopLS(params.conversationId, autoTitle).catch(() => {});
    } else if (params.model || params.effort) {
      this.store.updateConversationFields(params.conversationId, { model, effort });
    }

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
    } else if (this.hasDesktopLS()) {
      // Always execute via Desktop Antigravity 2.0 ConversationService when desktop LS is live so BOTH
      // brand-new conversations AND mobile handoffs from completed desktop sessions sync live to Desktop UI!
      const isPlaceholderReplace = isFirstTurnOfEmptyConv && conv.source === "conversation_service";
      this.runViaDesktopConversationService(
        conv,
        turnId,
        params.text,
        model,
        params.references || [],
        isPlaceholderReplace,
        abort.signal
      ).catch((err) => {
        // Seamless fallback to `agy -p --output-format stream-json` if desktop LS rejects
        this.runViaAgyStreamJson(conv, turnId, params.text, model, effort, params.references || [], abort.signal).catch((err2) => {
          this.emitError(params.conversationId, turnId, `${err}; fallback: ${err2}`);
        });
      });
    } else {
      // Standalone CLI fallback when desktop Antigravity App is not running
      this.runViaAgyStreamJson(conv, turnId, params.text, model, effort, params.references || [], abort.signal).catch((err) => {
        this.emitError(params.conversationId, turnId, String(err));
      });
    }

    return { accepted: true, userMessageSequence: userEvt.sequence };
  }

  private async runViaDesktopConversationService(
    conv: Conversation,
    turnId: string,
    text: string,
    model: string,
    references: ContextReference[],
    replaceEmptyPlaceholder: boolean,
    signal: AbortSignal
  ): Promise<void> {
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS!;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN!;

    const refPrefix = references.length > 0
      ? `参考上下文：\n${references.map((r) => `- ${r.displayLabel} (${r.value})`).join("\n")}\n\n`
      : "";

    let promptBody = `${refPrefix}${text}`;
    let desktopTitle = conv.title === "新对话" ? text.slice(0, 34) : conv.title;
    const tags = ["mobile"];

    if (replaceEmptyPlaceholder) {
      // Replace the empty placeholder conversation created earlier with an active executing desktop conversation
      await fetch(`http://${lsAddr}/product.v1.ConversationService/DeleteConversation`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrf
        },
        body: JSON.stringify({ conversationId: conv.id })
      }).catch(() => {});
    } else {
      // Mobile Handoff from an existing desktop conversation: preserve the original desktop conversation intact
      // and launch a live-synced continuation inside the SAME desktop project with full recent history context!
      const historyContext = this.buildRecentHistoryFallbackContext(conv.id);
      const cleanBaseTitle = conv.title.replace(/^↳\s*/, "").trim();
      desktopTitle = `↳ ${cleanBaseTitle.slice(0, 32)}`;
      tags.push("mobile-handoff");
      if (historyContext) {
        promptBody =
          `[移动端接力自桌面会话 ${conv.id}（${cleanBaseTitle}）]\n` +
          `以下是此前已完成的对话关键上下文，请无缝承接并直接完成用户的新指令：\n\n` +
          `${historyContext}\n\n---\n用户最新指令：\n${refPrefix}${text}`;
      }
    }

    const reqBody: Record<string, unknown> = {
      title: desktopTitle,
      model: mapModelToConversationServiceTier(model),
      tags,
      prompt: [{ text: promptBody }]
    };
    if (conv.projectId && conv.projectId !== "outside-of-project" && !conv.projectId.startsWith("proj_")) {
      reqBody.projectId = conv.projectId;
    }

    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf
      },
      body: JSON.stringify(reqBody),
      signal: AbortSignal.timeout(8000)
    });

    if (!res.ok) {
      throw new Error(`ConversationService HTTP ${res.status}: ${await res.text()}`);
    }

    const data = (await res.json()) as { conversation?: { id: string } };
    const desktopConvId = data.conversation?.id;
    if (!desktopConvId) throw new Error("Missing desktop conversation id");
    this.cliSessionMap.set(conv.id, desktopConvId);

    this.store.appendEvent(conv.id, turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: replaceEmptyPlaceholder ? "已在桌面端同步执行..." : "已在桌面端发起实时接力..."
    });

    let lastStep = 0; // skip step 0 user_input already echoed
    let idleTicks = 0;
    const poller = setInterval(async () => {
      if (signal.aborted) {
        clearInterval(poller);
        this.activeDesktopPollers.delete(conv.id);
        return;
      }
      try {
        const transcriptPath = path.join(this.appDataDir, "brain", desktopConvId, ".system_generated", "logs", "transcript.jsonl");
        if (fs.existsSync(transcriptPath)) {
          const lines = fs.readFileSync(transcriptPath, "utf8").split("\n");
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
            if (stepIdx <= lastStep) continue;
            const type = String(obj.type || "");
            if (type === "PLANNER_RESPONSE") {
              const thinking = String(obj.thinking || "").trim();
              const content = String(obj.content || "").trim();
              const toolCalls = Array.isArray(obj.tool_calls) ? (obj.tool_calls as Array<{ name?: string; args?: Record<string, unknown> }>) : [];
              if (thinking) {
                this.store.appendEvent(conv.id, turnId, {
                  type: "thinkingDelta",
                  delta: thinking + "\n",
                  completed: Boolean(content)
                });
              }
              for (let ti = 0; ti < toolCalls.length; ti++) {
                const tc = toolCalls[ti];
                const tName = String(tc.name || "tool");
                const summary = summarizeToolArgs(tName, tc.args || {});
                this.store.appendEvent(conv.id, turnId, {
                  type: "runStateChanged",
                  state: "RUN_STATE_RUNNING",
                  focus: `桌面端执行 ${tName}: ${summary.slice(0, 42)}`
                });
                this.store.appendEvent(conv.id, turnId, {
                  type: "toolCall",
                  toolCall: {
                    callId: `desk_${stepIdx}_${ti}`,
                    toolName: tName,
                    category: inferToolCategory(tName),
                    summary,
                    argumentsJson: JSON.stringify(tc.args || {}).slice(0, 600),
                    outputPreview: "",
                    status: "succeeded",
                    durationMs: 0
                  }
                });
              }
              if (content) {
                this.store.appendEvent(conv.id, turnId, {
                  type: "textDelta",
                  delta: content,
                  completed: true
                });
              }
            }
            lastStep = stepIdx;
          }
        }

        const stateRes = await fetch(`http://${lsAddr}/product.v1.ConversationService/GetConversation`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf
          },
          body: JSON.stringify({ conversationId: desktopConvId }),
          signal: AbortSignal.timeout(2000)
        });
        if (stateRes.ok) {
          const st = (await stateRes.json()) as { state?: { runState?: string } };
          if (st.state?.runState === "RUN_STATE_IDLE") {
            idleTicks++;
          } else {
            idleTicks = 0;
          }
        }

        if (idleTicks >= 2) {
          clearInterval(poller);
          this.activeDesktopPollers.delete(conv.id);
          this.activeAbortControllers.delete(conv.id);
          this.store.appendEvent(conv.id, turnId, { type: "thinkingDelta", delta: "", completed: true });
          this.store.appendEvent(conv.id, turnId, { type: "textDelta", delta: "", completed: true });
          this.emitDiffSummary(conv.id, turnId, conv.projectId);
          this.store.appendEvent(conv.id, turnId, {
            type: "runStateChanged",
            state: "RUN_STATE_IDLE",
            focus: "已完成（已同步桌面端）"
          });
          this.onPushEvent?.(conv.id, "任务已完成", `${conv.title} 已完成并同步至桌面端`);
        }
      } catch {
        // continue polling
      }
    }, 350);

    this.activeDesktopPollers.set(conv.id, poller);
  }

  private watchDesktopConversationRun(conversationId: string): void {
    const existing = this.activeDesktopPollers.get(conversationId);
    if (existing) clearInterval(existing);
    const timer = setInterval(() => {
      this.syncTranscriptForConversation(conversationId);
    }, 500);
    this.activeDesktopPollers.set(conversationId, timer);
  }

  /**
   * Executes real Antigravity CLI (`agy -p --output-format stream-json`) with verified valid model names,
   * `--mode auto --dangerously-skip-permissions` so tools never fail with non-interactive permission denials,
   * true `--conversation` resumption for completed desktop sessions, and accurate `tool_info` parsing.
   */
  private async runViaAgyStreamJson(
    conv: Conversation,
    turnId: string,
    text: string,
    model: string,
    effort: string,
    references: ContextReference[],
    signal: AbortSignal
  ): Promise<void> {
    const project = this.store.getProject(conv.projectId);
    const cwd = project?.rootPath && fs.existsSync(project.rootPath) ? project.rootPath : process.cwd();
    const validModel = resolveValidAgyCliModel(model, effort);

    const refPrefix = references.length > 0
      ? `Context references:\n${references.map((r) => `- [${r.displayLabel}] (${r.value})`).join("\n")}\n\n`
      : "";
    const fullPrompt = `${refPrefix}${text}`;

    // Determine target conversation ID to resume (supports seamless handoff from completed desktop UUID sessions)
    const isUuidConv = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conv.id);
    const resumeSessionId = this.cliSessionMap.get(conv.id) || (isUuidConv ? conv.id : undefined);

    this.activeCliRelayConvs.add(conv.id);
    try {
      const outcome = await this.executeAgyCliProcess({
        conv,
        turnId,
        prompt: fullPrompt,
        validModel,
        cwd,
        resumeSessionId,
        signal
      });

      // If resuming an older desktop session ID failed cleanly before streaming anything, retry with recent history context
      if (!signal.aborted && outcome.exitCode !== 0 && !outcome.streamedAnyText && resumeSessionId) {
        const contextSummary = this.buildRecentHistoryFallbackContext(conv.id);
        const fallbackPrompt = contextSummary
          ? `以下是该会话此前的对话上下文摘要，请基于这些上下文继续完成用户的新请求：\n\n${contextSummary}\n\n---\n用户最新指令：\n${fullPrompt}`
          : fullPrompt;

        this.store.appendEvent(conv.id, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_RUNNING",
          focus: "正在以接力上下文续接会话..."
        });

        const retryOutcome = await this.executeAgyCliProcess({
          conv,
          turnId,
          prompt: fallbackPrompt,
          validModel,
          cwd,
          resumeSessionId: undefined,
          signal
        });

        if (!signal.aborted) {
          this.finalizeCliTurn(conv, turnId, retryOutcome);
        }
        return;
      }

      if (!signal.aborted) {
        this.finalizeCliTurn(conv, turnId, outcome);
      }
    } finally {
      this.activeCliRelayConvs.delete(conv.id);
      this.advanceMirroredStepIndexToLatest(conv.id);
    }
  }

  private async executeAgyCliProcess(opts: {
    conv: Conversation;
    turnId: string;
    prompt: string;
    validModel: string;
    cwd: string;
    resumeSessionId?: string;
    signal: AbortSignal;
  }): Promise<{ exitCode: number | null; streamedAnyText: boolean; lastError: string | null }> {
    const { conv, turnId, prompt, validModel, cwd, resumeSessionId, signal } = opts;
    const args = [
      "-p", prompt,
      "--model", validModel,
      "--output-format", "stream-json",
      "--mode", "auto",
      "--dangerously-skip-permissions"
    ];

    if (resumeSessionId) {
      args.push("--conversation", resumeSessionId);
    }

    const proc = spawn("agy", args, {
      cwd,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.activeChildProcs.set(conv.id, proc);

    const onAbort = () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    let stdoutBuf = "";
    let stderrText = "";
    let streamedAnyText = false;
    let lastError: string | null = null;

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const eventType = String(evt.event || "");
      if (eventType === "init") {
        const cid = String(evt.conversation_id || "");
        if (cid) this.cliSessionMap.set(conv.id, cid);
        this.store.appendEvent(conv.id, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_RUNNING",
          focus: `${validModel} 推理中...`
        });
      } else if (eventType === "step_update") {
        const su = (evt.step_update || {}) as Record<string, unknown>;
        const stepType = String(su.step_type || "");
        const state = String(su.state || "");
        const thinkingDelta = String(su.thinking_delta || su.thought_delta || "");
        const textDelta = String(su.text_delta || "");

        if (thinkingDelta) {
          this.store.appendEvent(conv.id, turnId, {
            type: "thinkingDelta",
            delta: thinkingDelta,
            completed: state === "DONE"
          });
        }
        if (textDelta) {
          streamedAnyText = true;
          this.store.appendEvent(conv.id, turnId, {
            type: "textDelta",
            delta: textDelta,
            completed: false
          });
        }
        if (stepType && stepType !== "user_input" && stepType !== "agent_response" && stepType !== "system_message") {
          const toolInfo = (su.tool_info && typeof su.tool_info === "object")
            ? (su.tool_info as Record<string, unknown>)
            : {};
          const resolvedToolName = String(su.tool_name || toolInfo.name || stepType || "tool");
          const rawParams = (toolInfo.parameters && typeof toolInfo.parameters === "object")
            ? (toolInfo.parameters as Record<string, unknown>)
            : (su.args && typeof su.args === "object" ? (su.args as Record<string, unknown>) : {});
          const rawOutput = String(toolInfo.output || su.output || "");
          const rawErr = String(toolInfo.error || su.error || "");
          const summary =
            String(su.summary || su.title || "").trim() ||
            summarizeToolArgs(resolvedToolName, rawParams);
          const callId = `cli_step_${su.step_index ?? Date.now()}`;
          const status = state === "DONE" ? "succeeded" : state === "ERROR" ? "failed" : "running";
          const outputPreview = (rawErr ? `Error: ${rawErr}\n${rawOutput}` : rawOutput).trim().slice(0, 700);

          if (status === "running") {
            this.store.appendEvent(conv.id, turnId, {
              type: "runStateChanged",
              state: "RUN_STATE_RUNNING",
              focus: `执行 ${resolvedToolName}: ${summary.slice(0, 48)}`
            });
          } else if (status === "failed" && rawErr) {
            lastError = `${resolvedToolName}: ${rawErr}`;
          }

          this.store.appendEvent(conv.id, turnId, {
            type: "toolCall",
            toolCall: {
              callId,
              toolName: resolvedToolName,
              category: inferToolCategory(resolvedToolName),
              summary,
              argumentsJson: JSON.stringify(rawParams).slice(0, 600),
              outputPreview,
              status,
              durationMs: typeof su.duration_seconds === "number" ? Math.round(su.duration_seconds * 1000) : 0
            }
          });
        }
      } else if (eventType === "result") {
        const resObj = (evt.result || {}) as Record<string, unknown>;
        const cid = String(resObj.conversation_id || "");
        if (cid) this.cliSessionMap.set(conv.id, cid);
        if (String(resObj.status) === "ERROR") {
          lastError = String(resObj.error || "Antigravity 执行返回错误");
        } else {
          const finalText = String(resObj.response || "");
          if (!streamedAnyText && finalText) {
            streamedAnyText = true;
            this.store.appendEvent(conv.id, turnId, { type: "textDelta", delta: finalText, completed: true });
          } else if (streamedAnyText) {
            this.store.appendEvent(conv.id, turnId, { type: "textDelta", delta: "", completed: true });
          }
        }
      }
    };

    proc.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      while (stdoutBuf.includes("\n")) {
        const nl = stdoutBuf.indexOf("\n");
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleLine(line);
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      proc.on("close", (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        this.activeChildProcs.delete(conv.id);
        this.activeAbortControllers.delete(conv.id);
        resolve(code);
      });
    });

    signal.removeEventListener("abort", onAbort);
    const trimmedStderr = stderrText.trim();
    if (!lastError && exitCode !== 0 && trimmedStderr) {
      lastError = trimmedStderr;
    }
    return { exitCode, streamedAnyText, lastError };
  }

  private finalizeCliTurn(
    conv: Conversation,
    turnId: string,
    outcome: { exitCode: number | null; streamedAnyText: boolean; lastError: string | null }
  ): void {
    if ((outcome.exitCode !== 0 || outcome.lastError) && !outcome.streamedAnyText) {
      this.emitError(conv.id, turnId, outcome.lastError || `agy exited with code ${outcome.exitCode}`);
      return;
    }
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

  private buildRecentHistoryFallbackContext(conversationId: string): string {
    const events = this.store.getEventsAfter(conversationId, 0, 400);
    const snippets: string[] = [];
    let currentAssistant = "";
    const flushAssistant = () => {
      if (currentAssistant.trim()) {
        snippets.push(`Assistant: ${currentAssistant.trim().slice(0, 600)}`);
        currentAssistant = "";
      }
    };
    for (const evt of events) {
      if (evt.payload.type === "userMessage") {
        flushAssistant();
        snippets.push(`User: ${evt.payload.text.trim().slice(0, 400)}`);
      } else if (evt.payload.type === "textDelta") {
        currentAssistant += evt.payload.delta;
      }
    }
    flushAssistant();
    // Exclude the very last user message we are currently sending
    if (snippets.length > 0 && snippets[snippets.length - 1].startsWith("User:")) {
      snippets.pop();
    }
    return snippets.slice(-8).join("\n\n");
  }

  private advanceMirroredStepIndexToLatest(conversationId: string): void {
    const transcriptPath = path.join(this.appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(transcriptPath)) return;
    try {
      const lines = fs.readFileSync(transcriptPath, "utf8").split("\n");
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

function resolveValidAgyCliModel(model: string, effort: string): string {
  const m = model.toLowerCase();
  const effLower = (effort || "high").toLowerCase();
  const effCap =
    effLower === "xhigh" || effLower === "max" ? "XHigh" :
    effLower === "low" ? "Low" :
    effLower === "medium" ? "Medium" : "High";

  if (m.includes("neon")) return `Gemini 4 Neon (${effCap})`;
  if (m.includes("carbon")) {
    const validCarbonEff = effCap === "XHigh" ? "High" : effCap;
    return `Gemini 4 Carbon (${validCarbonEff})`;
  }
  if (m.includes("helium")) return `Gemini Helium (${effCap})`;
  if (m.includes("hydrogen")) {
    const validHydEff = effCap === "XHigh" ? "XHigh" : "High";
    return `Gemini 4 Hydrogen (${validHydEff})`;
  }
  // Default to Neon (High) which is valid across paid Pro/Ultra plans, or Hydrogen fallback
  return `Gemini 4 Neon (${effCap})`;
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
