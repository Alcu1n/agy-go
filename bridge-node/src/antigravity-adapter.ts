import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AccountQuotaSummary,
  ApprovalDecision,
  ContextReference,
  Conversation,
  MessageAttachmentPayload,
  QuotaBucket,
  QuotaGroup,
  RunState,
  StepChecklistItem
} from "./types.ts";
import type { EventStore } from "./event-store.ts";
import { classifyRisk } from "./security.ts";
import type { WorkspaceEngine } from "./workspace-engine.ts";
import {
  PersistentAcpPool,
  type AcpPermissionOption,
  type AcpSpawnConfig
} from "./persistent-acp-pool.ts";

const TRANSCRIPT_SCHEMA_VERSION = 2;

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

interface MobileAttachmentInput {
  id: string;
  fileName: string;
  mimeType: string;
  dataBase64?: string;
}

interface PersistedAttachment extends MessageAttachmentPayload {
  dataBase64?: string;
}

interface PendingTranscriptTool {
  callId: string;
  turnId: string;
  toolName: string;
  summary: string;
  argumentsJson: string;
  category: "read" | "edit" | "command" | "search" | "mcp" | "agent";
  hidden: boolean;
  startedAtMs: number;
}

export interface AntigravityAdapterOptions {
  demoMode?: boolean;
  appDataDir?: string;
  dataDir?: string;
  acpSpawnConfig?: () => AcpSpawnConfig;
  autoStartCliServer?: boolean;
  onPushEvent?: (conversationId: string, title: string, body: string, riskLevel?: string, approvalId?: string) => void;
}

/**
 * Pure Antigravity CLI Single-Engine Adapter (Architecture v3):
 *
 * - Single authoritative data store: `~/.gemini/antigravity-cli` (zero Desktop Electron split-brain).
 * - Execution engine: Persistent singleton-worker `PersistentAcpPool` (`agy acp --stdio`), supporting
 *   concurrent multi-project turns, native multi-turn lossless continuity on ONE UUID, exact `--model`
 *   & reasoning `effort`, native multimodal image blocks, live tool/thinking/checklist streaming,
 *   interactive mobile approvals (`session/request_permission`), and instant `session/cancel`.
 * - Releases session handle (`session/close`) after each turn while keeping the ACP worker warm,
 *   so users can seamlessly inspect or continue any conversation in Mac terminal (`agy -r <id>` /
 *   `agy --server -r <id>`) or local Web UI (`agy --hub`) with zero lock conflicts.
 * - Integrates with shared `agy server` (`~/.gemini/antigravity-cli/daemon/cli-server.json`) for
 *   fast quota rings, account status, metadata annotations, deletion, and external turn mirroring
 *   via `conversation_summaries.db` + `brain/<id>/.system_generated/logs/transcript.jsonl`.
 */
export class AntigravityAdapter {
  private readonly store: EventStore;
  private readonly workspace: WorkspaceEngine;
  private readonly demoMode: boolean;
  private readonly appDataDir: string;
  private readonly appDataDirName: string;
  private readonly bridgeDataDir: string;
  private readonly autoStartCliServer: boolean;
  private readonly onPushEvent?: AntigravityAdapterOptions["onPushEvent"];

  private readonly acpPool: PersistentAcpPool;
  private readonly pendingApprovals: Map<string, PendingApproval> = new Map();
  private readonly pendingQuestions: Map<string, PendingQuestion> = new Map();
  private readonly activeAbortControllers: Map<string, AbortController> = new Map();
  private readonly activeAcpSessionIds: Map<string, string> = new Map();
  private readonly cliSessionMap: Map<string, string> = new Map();
  private readonly activeAcpRuns: Set<string> = new Set();
  private readonly conversationTurnChains: Map<string, Promise<void>> = new Map();

  // Real-time transcript & DB watchers (mirrors turns initiated from Mac terminal / `agy --hub`)
  private readonly transcriptFileCursors: Map<string, { size: number; mtimeMs: number; offset: number; remainder: string; lastStepIndex: number }> = new Map();
  private readonly seenTranscriptKeys: Map<string, Set<string>> = new Map();
  private readonly pendingToolsByConv: Map<string, Map<number, PendingTranscriptTool>> = new Map();
  private readonly transcriptWatchers: Map<string, fs.FSWatcher> = new Map();
  private readonly transcriptDebounceTimers: Map<string, NodeJS.Timeout> = new Map();
  private readonly liveStreamRefCount: Map<string, number> = new Map();
  private readonly liveStreamTimers: Map<string, NodeJS.Timeout> = new Map();
  private readonly focusTextByConv: Map<string, string> = new Map();
  private readonly recentMobilePrompts: Map<string, Array<{ text: string; atMs: number }>> = new Map();

  // Global watchers & CLI server health
  private stopped = false;
  private mirrorTimer: NodeJS.Timeout | null = null;
  private appDataWatcher: fs.FSWatcher | null = null;
  private appDataDebounce: NodeJS.Timeout | null = null;
  private readonly deferredCursorTimers: Set<NodeJS.Timeout> = new Set();
  private resolvedAgyBin: string | null = null;
  private cliServerHealthy = false;
  private lastCliServerBootstrapAttemptMs = 0;

  // Quota cache
  private cachedQuota: AccountQuotaSummary | null = null;
  private quotaLastAttemptAtMs = 0;
  private quotaBackoffUntilMs = 0;
  private quotaInFlight: Promise<AccountQuotaSummary | null> | null = null;

  constructor(store: EventStore, workspace: WorkspaceEngine, opts: AntigravityAdapterOptions = {}) {
    this.store = store;
    this.workspace = workspace;
    this.demoMode = Boolean(opts.demoMode);
    this.appDataDir = opts.appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity-cli");
    this.appDataDirName = path.basename(this.appDataDir) || "antigravity-cli";
    this.bridgeDataDir = opts.dataDir || process.env.AGY_BRIDGE_DATA_DIR || path.join(os.homedir(), ".agy-go-bridge");
    this.autoStartCliServer = opts.autoStartCliServer ?? (!this.demoMode && !opts.acpSpawnConfig);
    this.onPushEvent = opts.onPushEvent;

    const spawnFactory = opts.acpSpawnConfig || (() => ({
      command: this.resolveAgyBinary(),
      args: ["acp", "--app-data-dir", this.appDataDirName, "--stdio"],
      cwd: process.cwd()
    }));
    this.acpPool = new PersistentAcpPool(spawnFactory);
  }

  private resolveAgyBinary(): string {
    if (this.resolvedAgyBin) return this.resolvedAgyBin;
    const candidates = [
      path.join(os.homedir(), ".local", "bin", "agy"),
      path.join(this.appDataDir, "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy"
    ];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) {
          this.resolvedAgyBin = c;
          return c;
        }
      } catch {
        // continue
      }
    }
    this.resolvedAgyBin = "agy";
    return "agy";
  }

  /**
   * Discovers the running shared `agy server` endpoint from `~/.gemini/antigravity-cli/daemon/cli-server.json`.
   * Strictly validates loopback address and live PID before trusting cached metadata.
   */
  public getCliServerCredentials(): { address: string; csrfToken: string; pid: number } | null {
    if (this.demoMode) return null;
    const serverFile = path.join(this.appDataDir, "daemon", "cli-server.json");
    try {
      if (!fs.existsSync(serverFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(serverFile, "utf8")) as {
        pid?: unknown;
        port?: unknown;
        csrfToken?: unknown;
      };
      const pid = Number(parsed.pid);
      const port = Number(parsed.port);
      const csrfToken = typeof parsed.csrfToken === "string" ? parsed.csrfToken.trim() : "";
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port < 1 || port > 65535 || !csrfToken) {
        return null;
      }
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (!err || typeof err !== "object" || (err as { code?: string }).code !== "EPERM") {
          return null;
        }
      }
      const address = `127.0.0.1:${port}`;
      if (!validateLoopbackOrigin(address)) return null;
      return { address, csrfToken, pid };
    } catch {
      return null;
    }
  }

  private ensureCliServerBootstrapped(): void {
    if (!this.autoStartCliServer || this.demoMode) return;
    if (this.getCliServerCredentials()) return;
    const now = Date.now();
    if (now - this.lastCliServerBootstrapAttemptMs < 60_000) return;
    this.lastCliServerBootstrapAttemptMs = now;
    try {
      execFile(
        this.resolveAgyBinary(),
        ["server", "start"],
        {
          timeout: 12_000,
          maxBuffer: 256 * 1024,
          env: process.env
        },
        () => {
          // Best-effort background bootstrap; next sync tick will discover cli-server.json
        }
      );
    } catch {
      // ignore
    }
  }

  public isCliServerReady(): boolean {
    return this.cliServerHealthy || Boolean(this.getCliServerCredentials());
  }

  public isAcpWorkerWarm(): boolean {
    return this.acpPool.isRunning();
  }

  public getEngineMode(): string {
    return this.demoMode ? "demo" : "cli_single_engine";
  }

  // ---- Backward-compatible facade methods (keeps older iOS / AdminStatus callers working cleanly) ----

  public resolveLogicalConversationId(conversationId: string): string {
    return conversationId;
  }

  public getFocusText(conversationId: string): string {
    return this.focusTextByConv.get(conversationId) || "";
  }

  public getActiveDesktopConversationId(): string | null {
    const running = this.store
      .listConversations(undefined, false)
      .find((c) => c.runState === "RUN_STATE_RUNNING");
    return running ? running.id : null;
  }

  public decorateConversation(conv: Conversation): Conversation {
    return {
      ...conv,
      desktopLocked: false,
      desktopRelayActive: false,
      focusText: this.focusTextByConv.get(conv.id) || undefined
    };
  }

  public isDesktopLsEndpointReady(): boolean {
    return this.isCliServerReady();
  }

  public isDesktopAntigravityRunning(_forceRefresh = false): boolean {
    return false;
  }

  public listDesktopLockedConversations(_forceRefresh = false): Array<{
    conversationId: string;
    title: string;
    projectId: string;
    updatedAtMs: number;
  }> {
    return [];
  }

  public listActiveDesktopRelays(): Array<{
    relayId: string;
    conversationId: string;
    title: string;
    connectedAtMs: number;
    lastSeenMs: number;
    relayedCount: number;
  }> {
    return [];
  }

  public hasActiveDesktopRelay(_conversationId: string): boolean {
    return false;
  }

  public isLockedByDesktopLS(_conversationId: string): boolean {
    return false;
  }

  // ---- Account Quota ----

  public async getAccountQuota(forceRefresh = false): Promise<AccountQuotaSummary | null> {
    if (this.demoMode) {
      return buildDemoAccountQuota();
    }

    const now = Date.now();
    const CACHE_TTL_MS = 45_000;
    const FORCE_COOLDOWN_MS = 5_000;
    if (this.cachedQuota) {
      const ageMs = now - this.cachedQuota.fetchedAtMs;
      if (!forceRefresh && ageMs < CACHE_TTL_MS) return this.cachedQuota;
      if (forceRefresh && now - this.quotaLastAttemptAtMs < FORCE_COOLDOWN_MS) return this.cachedQuota;
    }

    if (!forceRefresh && now < this.quotaBackoffUntilMs) {
      return this.cachedQuota ? { ...this.cachedQuota, stale: true } : null;
    }

    if (this.quotaInFlight) {
      return await this.quotaInFlight;
    }

    this.quotaLastAttemptAtMs = now;
    const task = this.fetchAccountQuotaFresh()
      .then((fresh) => {
        if (fresh) {
          this.cachedQuota = fresh;
          this.quotaBackoffUntilMs = 0;
          return fresh;
        }
        this.quotaBackoffUntilMs = Date.now() + 20_000;
        return this.cachedQuota ? { ...this.cachedQuota, stale: true } : null;
      })
      .catch(() => {
        this.quotaBackoffUntilMs = Date.now() + 20_000;
        return this.cachedQuota ? { ...this.cachedQuota, stale: true } : null;
      })
      .finally(() => {
        this.quotaInFlight = null;
      });

    this.quotaInFlight = task;
    return await task;
  }

  private async fetchAccountQuotaFresh(): Promise<AccountQuotaSummary | null> {
    const cliCreds = this.getCliServerCredentials();
    if (cliCreds) {
      const origin = validateLoopbackOrigin(cliCreds.address);
      if (origin) {
        try {
          const fromCliServer = await this.fetchQuotaFromCliServer(origin, cliCreds.csrfToken);
          if (fromCliServer) {
            this.cliServerHealthy = true;
            return fromCliServer;
          }
        } catch {
          // Fall through to CLI command fallback
        }
      }
    }
    return await this.fetchQuotaFromAgyCli();
  }

  private async fetchQuotaFromCliServer(origin: string, csrfToken: string): Promise<AccountQuotaSummary | null> {
    const headers = {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-codeium-csrf-token": csrfToken
    };

    const quotaReq = fetch(`${origin}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, {
      method: "POST",
      headers,
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(4_000)
    });

    const userStatusReq = fetch(`${origin}/exa.language_server_pb.LanguageServerService/GetUserStatus`, {
      method: "POST",
      headers,
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(2_500)
    }).catch(() => null);

    const quotaRes = await quotaReq;
    if (!quotaRes.ok) return null;

    const rawQuota = (await quotaRes.json()) as Record<string, unknown>;
    let planName: string | undefined;
    let accountName: string | undefined;
    let maskedEmail: string | undefined;

    const userRes = await userStatusReq;
    if (userRes && userRes.ok) {
      try {
        const rawUser = (await userRes.json()) as {
          userStatus?: {
            name?: string;
            email?: string;
            planStatus?: { planInfo?: { planName?: string } };
          };
        };
        const us = rawUser.userStatus;
        if (us?.planStatus?.planInfo?.planName) {
          planName = String(us.planStatus.planInfo.planName).trim().slice(0, 48);
        }
        if (us?.name) {
          accountName = String(us.name).trim().slice(0, 64);
        }
        if (us?.email) {
          maskedEmail = maskEmailAddress(String(us.email));
        }
      } catch {
        // User metadata optional
      }
    }

    return parseQuotaSummaryPayload(rawQuota, "agy_cli", { planName, accountName, maskedEmail });
  }

  private async fetchQuotaFromAgyCli(): Promise<AccountQuotaSummary | null> {
    const agyBin = this.resolveAgyBinary();
    return await new Promise<AccountQuotaSummary | null>((resolve) => {
      execFile(
        agyBin,
        ["usage", "--json"],
        {
          timeout: 12_000,
          maxBuffer: 512 * 1024,
          env: process.env
        },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(stdout) as Record<string, unknown>;
            resolve(parseQuotaSummaryPayload(parsed, "agy_cli"));
          } catch {
            resolve(null);
          }
        }
      );
    });
  }

  // ---- Attachments ----

  private persistMobileAttachments(
    conversationId: string,
    attachments: MobileAttachmentInput[] = []
  ): PersistedAttachment[] {
    if (!attachments || attachments.length === 0) return [];
    const safeConv = conversationId.replace(/[^a-zA-Z0-9._-]/g, "_") || "general";
    const dir = path.join(this.bridgeDataDir, "attachments", safeConv);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // ignore
    }

    const out: PersistedAttachment[] = [];
    for (const att of attachments) {
      const id = (att.id || crypto.randomBytes(6).toString("hex")).replace(/[^a-zA-Z0-9._-]/g, "_");
      const rawName = path.basename(att.fileName || "image.jpg").replace(/[^a-zA-Z0-9._-]/g, "_") || "image.jpg";
      const mimeType = att.mimeType || "image/jpeg";
      let savedPath: string | undefined;
      if (att.dataBase64) {
        try {
          const buf = Buffer.from(att.dataBase64, "base64");
          if (buf.length > 0 && buf.length <= 15 * 1024 * 1024) {
            const targetPath = path.join(dir, `${id}_${rawName}`);
            fs.writeFileSync(targetPath, buf, { mode: 0o600 });
            savedPath = targetPath;
          }
        } catch {
          // ignore
        }
      }
      out.push({
        id,
        fileName: rawName,
        mimeType,
        path: savedPath,
        dataBase64: att.dataBase64
      });
    }
    return out;
  }

  // ---- Lifecycle & Real-Time Mirroring from ~/.gemini/antigravity-cli ----

  public startCliSync(): void {
    this.ensureCliServerBootstrapped();
    this.startAppDataWatcher();
    this.syncCliState().catch(() => {});
    this.mirrorTimer = setInterval(() => {
      this.syncCliState().catch(() => {});
    }, 1500);
  }

  /** Backward-compatible alias for `startCliSync`. */
  public startDesktopMirror(): void {
    this.startCliSync();
  }

  public stop(): void {
    this.stopped = true;
    if (this.mirrorTimer) clearInterval(this.mirrorTimer);
    if (this.appDataDebounce) clearTimeout(this.appDataDebounce);
    for (const t of this.deferredCursorTimers) clearTimeout(t);
    this.deferredCursorTimers.clear();
    try { this.appDataWatcher?.close(); } catch { /* ignore */ }
    for (const w of this.transcriptWatchers.values()) {
      try { w.close(); } catch { /* ignore */ }
    }
    this.transcriptWatchers.clear();
    for (const t of this.transcriptDebounceTimers.values()) clearTimeout(t);
    this.transcriptDebounceTimers.clear();
    for (const timer of this.liveStreamTimers.values()) clearInterval(timer);
    this.liveStreamTimers.clear();
    this.liveStreamRefCount.clear();
    for (const abort of this.activeAbortControllers.values()) abort.abort();
    this.activeAbortControllers.clear();
    this.activeAcpSessionIds.clear();
    this.activeAcpRuns.clear();
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    this.acpPool.stop();
  }

  private startAppDataWatcher(): void {
    if (this.demoMode || this.appDataWatcher) return;
    if (!fs.existsSync(this.appDataDir)) return;
    try {
      this.appDataWatcher = fs.watch(this.appDataDir, (_event, filename) => {
        if (filename && !filename.startsWith("conversation_summaries") && filename !== "daemon") return;
        if (this.appDataDebounce) return;
        this.appDataDebounce = setTimeout(() => {
          this.appDataDebounce = null;
          this.syncCliState().catch(() => {});
        }, 180);
      });
      this.appDataWatcher.on("error", () => {
        // Periodic timer still runs
      });
    } catch {
      // ignore
    }
  }

  public async syncCliState(): Promise<void> {
    if (this.demoMode) return;

    // 1. Sync authoritative CLI project folders + conversations from `~/.gemini/antigravity-cli/conversation_summaries.db`
    const dbRows = this.workspace.syncCliProjectsFromDb();
    const activeWatchCandidates = new Set<string>();
    const dbConvById = new Map(dbRows.map((r) => [r.conversationId, r]));

    for (const row of dbRows) {
      const convId = row.conversationId;
      const existing = this.store.getConversation(convId);
      const isLocallyRunning = this.activeAcpRuns.has(convId);
      const upperStatus = row.status.toUpperCase();
      const dbRunState: RunState =
        (upperStatus.endsWith("_RUNNING") || upperStatus === "RUNNING")
          ? "RUN_STATE_RUNNING"
          : (upperStatus.endsWith("_CANCELLING") || upperStatus === "CANCELLING")
            ? "RUN_STATE_CANCELLING"
            : "RUN_STATE_IDLE";
      const runState: RunState = isLocallyRunning ? (existing?.runState || "RUN_STATE_RUNNING") : dbRunState;
      const prevState = existing?.runState;

      const conv: Conversation = {
        id: convId,
        projectId: row.projectId || existing?.projectId || "outside-of-project",
        title: existing?.title && existing.title !== "新对话" && existing.title !== "未命名对话"
          ? existing.title
          : (stripHandoffTitlePrefix(row.title) || existing?.title || "未命名对话"),
        summary: existing?.summary || row.preview || "",
        runState,
        model: existing?.model || this.store.getHostSettings().defaultModel,
        effort: existing?.effort || this.store.getHostSettings().defaultEffort,
        pinned: existing?.pinned || false,
        starred: existing?.starred || false,
        archived: existing?.archived || false,
        tags: existing?.tags || [],
        groupId: row.groupId || existing?.groupId || "",
        latestSequence: existing?.latestSequence || 0,
        createdAtMs: existing?.createdAtMs || row.lastModifiedMs || Date.now(),
        updatedAtMs: Math.max(existing?.updatedAtMs || 0, row.lastModifiedMs || existing?.updatedAtMs || Date.now()),
        source: "acp"
      };
      this.store.upsertConversation(conv);

      if (runState === "RUN_STATE_RUNNING" && !isLocallyRunning) {
        activeWatchCandidates.add(convId);
      }

      if (!isLocallyRunning && prevState && prevState !== runState &&
          (this.transcriptFileCursors.has(convId) || this.liveStreamRefCount.has(convId))) {
        this.syncTranscriptForConversation(convId);
        if (runState === "RUN_STATE_IDLE") {
          const aborted = prevState === "RUN_STATE_CANCELLING";
          this.settleRunningTools(convId, aborted ? "rejected" : "succeeded", aborted ? "任务已中止" : undefined);
        }
        const focus = runState === "RUN_STATE_RUNNING"
          ? (this.focusTextByConv.get(convId) || "CLI 正在执行...")
          : (prevState === "RUN_STATE_CANCELLING" ? "已中止" : "就绪");
        this.focusTextByConv.set(convId, focus);
        this.store.appendEvent(convId, `cli_state_${Date.now()}`, {
          type: "runStateChanged",
          state: runState,
          focus
        });
      }
    }

    // 2. Overlay live annotations (pinned/starred/archived/title/runState) from shared `agy server` if running
    const cliCreds = this.getCliServerCredentials();
    if (!cliCreds) {
      this.cliServerHealthy = false;
    } else {
      try {
        const res = await fetch(`http://${cliCreds.address}/product.v1.ConversationService/ListConversations`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": cliCreds.csrfToken
          },
          body: JSON.stringify({ pageSize: 120, includeArchived: true }),
          signal: AbortSignal.timeout(1800)
        });
        if (res.ok) {
          this.cliServerHealthy = true;
          const data = (await res.json()) as {
            conversations?: Array<{
              id: string;
              metadata?: { projectId?: string; createTime?: string; tags?: string[] };
              annotations?: { title?: string; pinned?: boolean; starred?: boolean; archived?: boolean; conversationGroupId?: string };
              state?: { summary?: string; runState?: string; updateTime?: string };
            }>;
          };
          for (const item of data.conversations || []) {
            const convId = item.id;
            const existing = this.store.getConversation(convId);
            const dbRow = dbConvById.get(convId);
            // Only overlay conversations we track (or whose workspace wasn't filtered as external noise)
            if (!existing && !dbRow) continue;

            const isLocallyRunning = this.activeAcpRuns.has(convId);
            const lsRunState = mapLsRunState(item.state?.runState);
            const nextState: RunState = isLocallyRunning ? (existing?.runState || "RUN_STATE_RUNNING") : lsRunState;
            const prevState = existing?.runState;
            const itemTitle = stripHandoffTitlePrefix(item.annotations?.title || "");

            const parsedCreate = item.metadata?.createTime ? Date.parse(item.metadata.createTime) : NaN;
            const parsedUpdate = item.state?.updateTime ? Date.parse(item.state.updateTime) : NaN;
            const fallbackTs = dbRow?.lastModifiedMs || existing?.updatedAtMs || Date.now();
            const safeCreateMs = existing?.createdAtMs || (!Number.isNaN(parsedCreate) && parsedCreate > 0 ? parsedCreate : fallbackTs);
            const safeUpdateMs = !Number.isNaN(parsedUpdate) && parsedUpdate > 0 ? parsedUpdate : fallbackTs;

            const conv: Conversation = {
              id: convId,
              projectId: existing?.projectId || dbRow?.projectId || "outside-of-project",
              title: itemTitle || existing?.title || dbRow?.title || "未命名对话",
              summary: item.state?.summary || existing?.summary || dbRow?.preview || "",
              runState: nextState,
              model: existing?.model || this.store.getHostSettings().defaultModel,
              effort: existing?.effort || this.store.getHostSettings().defaultEffort,
              pinned: item.annotations?.pinned ?? existing?.pinned ?? false,
              starred: item.annotations?.starred ?? existing?.starred ?? false,
              archived: item.annotations?.archived ?? existing?.archived ?? false,
              tags: item.metadata?.tags || existing?.tags || [],
              groupId: item.annotations?.conversationGroupId || existing?.groupId || "",
              latestSequence: existing?.latestSequence || 0,
              createdAtMs: safeCreateMs,
              updatedAtMs: Math.max(existing?.updatedAtMs || 0, safeUpdateMs),
              source: "acp"
            };
            this.store.upsertConversation(conv);

            if (nextState === "RUN_STATE_RUNNING" && !isLocallyRunning) {
              activeWatchCandidates.add(convId);
            }
            if (!isLocallyRunning && prevState && prevState !== nextState &&
                (this.transcriptFileCursors.has(convId) || this.liveStreamRefCount.has(convId))) {
              this.syncTranscriptForConversation(convId);
              if (nextState === "RUN_STATE_IDLE") {
                const aborted = prevState === "RUN_STATE_CANCELLING";
                this.settleRunningTools(convId, aborted ? "rejected" : "succeeded", aborted ? "任务已中止" : undefined);
              }
              this.store.appendEvent(convId, `ls_state_${Date.now()}`, {
                type: "runStateChanged",
                state: nextState,
                focus: nextState === "RUN_STATE_RUNNING" ? "CLI 正在运行..." : (prevState === "RUN_STATE_CANCELLING" ? "已中止" : "就绪")
              });
            }
          }
        } else {
          this.cliServerHealthy = false;
        }
      } catch {
        this.cliServerHealthy = false;
      }
    }

    // 3. Keep transcript watchers fresh for mobile-viewed and externally-active CLI sessions
    for (const convId of this.liveStreamRefCount.keys()) {
      activeWatchCandidates.add(convId);
    }
    for (const convId of this.transcriptFileCursors.keys()) {
      activeWatchCandidates.add(convId);
    }

    for (const convId of activeWatchCandidates) {
      if (this.activeAcpRuns.has(convId)) continue;
      this.ensureTranscriptWatcher(convId);
      this.syncTranscriptForConversation(convId);
    }
  }

  /** Backward-compatible alias for `syncCliState`. */
  public async syncDesktopState(): Promise<void> {
    await this.syncCliState();
  }

  // ---- Transcript Watcher & Parser (syncs external `agy -r <id>` / `agy --hub` turns into iPhone) ----

  public registerLiveStream(conversationId: string): void {
    const nextCount = (this.liveStreamRefCount.get(conversationId) || 0) + 1;
    this.liveStreamRefCount.set(conversationId, nextCount);
    this.ensureTranscriptWatcher(conversationId);
    if (!this.liveStreamTimers.has(conversationId)) {
      const timer = setInterval(() => {
        if (this.activeAcpRuns.has(conversationId)) return;
        this.ensureTranscriptWatcher(conversationId);
        this.syncTranscriptForConversation(conversationId);
      }, 500);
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
      this.stopTranscriptWatcher(conversationId);
    } else {
      this.liveStreamRefCount.set(conversationId, nextCount);
    }
  }

  private ensureTranscriptWatcher(conversationId: string): void {
    if (this.demoMode || this.transcriptWatchers.has(conversationId)) return;
    const logsDir = path.join(this.appDataDir, "brain", conversationId, ".system_generated", "logs");
    if (!fs.existsSync(logsDir)) return;
    try {
      const watcher = fs.watch(logsDir, (_eventType, filename) => {
        if (filename && filename !== "transcript.jsonl") return;
        if (this.activeAcpRuns.has(conversationId)) return;
        if (this.transcriptDebounceTimers.has(conversationId)) return;
        const t = setTimeout(() => {
          this.transcriptDebounceTimers.delete(conversationId);
          this.syncTranscriptForConversation(conversationId);
        }, 35);
        this.transcriptDebounceTimers.set(conversationId, t);
      });
      watcher.on("error", () => {
        this.stopTranscriptWatcher(conversationId);
      });
      this.transcriptWatchers.set(conversationId, watcher);
    } catch {
      // ignore
    }
  }

  private stopTranscriptWatcher(conversationId: string): void {
    const w = this.transcriptWatchers.get(conversationId);
    if (w) {
      try { w.close(); } catch { /* ignore */ }
      this.transcriptWatchers.delete(conversationId);
    }
    const t = this.transcriptDebounceTimers.get(conversationId);
    if (t) {
      clearTimeout(t);
      this.transcriptDebounceTimers.delete(conversationId);
    }
  }

  public syncTranscriptForConversation(conversationId: string): void {
    if (this.activeAcpRuns.has(conversationId)) return;
    const transcriptPath = path.join(this.appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
    let stat: fs.Stats;
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      return;
    }

    if (!this.transcriptWatchers.has(conversationId) &&
        (this.liveStreamRefCount.has(conversationId) || this.store.getConversation(conversationId)?.runState === "RUN_STATE_RUNNING")) {
      this.ensureTranscriptWatcher(conversationId);
    }

    const persistedCursor = this.store.getTranscriptCursor(conversationId);
    let memCursor = this.transcriptFileCursors.get(conversationId);
    if (!memCursor && persistedCursor && persistedCursor.schemaVersion === TRANSCRIPT_SCHEMA_VERSION) {
      if (stat.size >= persistedCursor.fileOffset) {
        memCursor = {
          size: persistedCursor.fileSize,
          mtimeMs: 0,
          offset: persistedCursor.fileOffset,
          remainder: "",
          lastStepIndex: persistedCursor.lastStepIndex
        };
        this.transcriptFileCursors.set(conversationId, memCursor);
      }
    }

    if (memCursor && memCursor.size === stat.size && memCursor.mtimeMs === stat.mtimeMs && memCursor.offset === stat.size) {
      return;
    }

    let seenKeys = this.seenTranscriptKeys.get(conversationId);
    if (!seenKeys) {
      seenKeys = new Set<string>();
      this.seenTranscriptKeys.set(conversationId, seenKeys);
    }

    let pendingTools = this.pendingToolsByConv.get(conversationId);
    if (!pendingTools) {
      pendingTools = new Map<number, PendingTranscriptTool>();
      this.pendingToolsByConv.set(conversationId, pendingTools);
    }

    try {
      const isIncrementalTail = Boolean(memCursor && stat.size >= memCursor.offset && memCursor.offset > 0);
      const readOffset = isIncrementalTail ? memCursor!.offset : 0;
      const prefix = isIncrementalTail ? memCursor!.remainder : "";
      let lastStepIndex = memCursor ? memCursor.lastStepIndex : -1;

      if (!isIncrementalTail) {
        pendingTools.clear();
      }

      let chunkText = "";
      if (readOffset > 0) {
        const deltaLen = stat.size - readOffset;
        if (deltaLen <= 0) {
          this.transcriptFileCursors.set(conversationId, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            offset: readOffset,
            remainder: prefix,
            lastStepIndex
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
      const nextRemainder = (!endsWithNewline && lines.length > 0) ? (lines.pop() || "") : "";
      let emittedAny = false;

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
        const createdAt = String(obj.created_at || "");
        const type = String(obj.type || "");
        const statusRaw = String(obj.status || "DONE").toUpperCase();
        const uniqueLineKey = `${stepIdx}:${type}:${statusRaw}:${createdAt}`;

        if (seenKeys.has(uniqueLineKey)) continue;
        seenKeys.add(uniqueLineKey);
        if (seenKeys.size > 6000) {
          const keep = Array.from(seenKeys).slice(-3000);
          seenKeys.clear();
          for (const k of keep) seenKeys.add(k);
        }

        if (type === "USER_INPUT") {
          if (isIncrementalTail) {
            this.settleRunningTools(conversationId, "succeeded");
          }
          pendingTools.clear();
          const rawContent = String(obj.content || "");
          const rawUserText = extractUserRequestText(rawContent);
          const cleanText = extractDisplayUserPrompt(rawUserText);
          const mediaAttachments = extractTranscriptMediaAttachments(obj.media, rawContent, stepIdx);
          if (cleanText || mediaAttachments.length > 0) {
            const matchedMobile = Boolean(
              (rawUserText && this.consumeRecentMobilePrompt(conversationId, rawUserText)) ||
              (cleanText && this.consumeRecentMobilePrompt(conversationId, cleanText))
            );
            if (!matchedMobile) {
              this.store.appendEvent(conversationId, `step_${stepIdx}`, {
                type: "userMessage",
                clientMsgId: `cli_step_${conversationId}_${stepIdx}`,
                text: cleanText,
                references: [],
                attachments: mediaAttachments.length > 0 ? mediaAttachments : undefined
              });
              emittedAny = true;
            }
          }
          lastStepIndex = Math.max(lastStepIndex, stepIdx);
          continue;
        }

        if (type === "PLANNER_RESPONSE") {
          const turnId = `step_${stepIdx}`;
          const thinking = String(obj.thinking || "").trim();
          const content = String(obj.content || "").trim();
          const toolCalls = Array.isArray(obj.tool_calls)
            ? (obj.tool_calls as Array<{ name?: string; args?: Record<string, unknown> }>)
            : [];

          if (thinking) {
            this.store.appendEvent(conversationId, turnId, {
              type: "thinkingDelta",
              delta: thinking,
              completed: statusRaw === "DONE" || Boolean(content) || toolCalls.length > 0
            });
            emittedAny = true;
          }

          if (content) {
            this.store.appendEvent(conversationId, turnId, {
              type: "textDelta",
              delta: content,
              completed: true
            });
            emittedAny = true;
          }

          for (let ti = 0; ti < toolCalls.length; ti++) {
            const tc = toolCalls[ti];
            const toolName = String(tc.name || "tool");
            const args = tc.args || {};
            const predictedGenericIdx = stepIdx >= 0 ? stepIdx + 1 + ti : -1;
            const callId = predictedGenericIdx >= 0
              ? `step_tool_${predictedGenericIdx}`
              : `cli_${conversationId.slice(0, 8)}_${stepIdx}_${ti}`;

            if (toolName === "update_focus") {
              const focus = cleanArgString(args.focus);
              if (focus) {
                this.focusTextByConv.set(conversationId, focus);
                if (isIncrementalTail) {
                  this.store.appendEvent(conversationId, turnId, {
                    type: "runStateChanged",
                    state: "RUN_STATE_RUNNING",
                    focus
                  });
                  emittedAny = true;
                }
              }
              if (predictedGenericIdx >= 0) {
                pendingTools.set(predictedGenericIdx, {
                  callId,
                  turnId,
                  toolName,
                  summary: focus || "focus",
                  argumentsJson: "{}",
                  category: "agent",
                  hidden: true,
                  startedAtMs: Date.parse(createdAt) || Date.now()
                });
              }
              continue;
            }

            if (toolName === "update_steps") {
              const steps = parseUpdateStepsArgs(args);
              if (steps.length > 0) {
                this.store.appendEvent(conversationId, turnId, {
                  type: "stepsUpdated",
                  steps
                });
                emittedAny = true;
              }
              if (predictedGenericIdx >= 0) {
                pendingTools.set(predictedGenericIdx, {
                  callId,
                  turnId,
                  toolName,
                  summary: "steps",
                  argumentsJson: "{}",
                  category: "agent",
                  hidden: true,
                  startedAtMs: Date.parse(createdAt) || Date.now()
                });
              }
              continue;
            }

            if (isInternalHiddenTool(toolName, args)) {
              if (predictedGenericIdx >= 0) {
                pendingTools.set(predictedGenericIdx, {
                  callId,
                  turnId,
                  toolName,
                  summary: toolName,
                  argumentsJson: "{}",
                  category: "mcp",
                  hidden: true,
                  startedAtMs: Date.parse(createdAt) || Date.now()
                });
              }
              continue;
            }

            const summary = summarizeToolArgs(toolName, args);
            const category = inferToolCategory(toolName);
            const argsJson = sanitizeToolArgsJson(args);
            const toolEntry: PendingTranscriptTool = {
              callId,
              turnId,
              toolName,
              summary,
              argumentsJson: argsJson,
              category,
              hidden: false,
              startedAtMs: Date.parse(createdAt) || Date.now()
            };
            if (predictedGenericIdx >= 0) {
              pendingTools.set(predictedGenericIdx, toolEntry);
            }

            if (isIncrementalTail) {
              const focus = `执行 ${toolName}: ${summary.slice(0, 48)}`;
              this.focusTextByConv.set(conversationId, focus);
              this.store.appendEvent(conversationId, turnId, {
                type: "runStateChanged",
                state: "RUN_STATE_RUNNING",
                focus
              });
            }

            this.store.appendEvent(conversationId, turnId, {
              type: "toolCall",
              toolCall: {
                callId,
                toolName,
                category,
                summary,
                argumentsJson: argsJson,
                outputPreview: "",
                status: isIncrementalTail ? "running" : "succeeded",
                durationMs: 0,
                stepIndex: predictedGenericIdx >= 0 ? predictedGenericIdx : undefined
              }
            });
            emittedAny = true;
          }

          lastStepIndex = Math.max(lastStepIndex, stepIdx);
          continue;
        }

        if (type === "GENERIC") {
          let matched = stepIdx >= 0 ? pendingTools.get(stepIdx) : undefined;
          if (!matched && stepIdx >= 0) {
            const recovered = this.store.findLatestToolCallById(conversationId, `step_tool_${stepIdx}`);
            if (recovered) {
              matched = {
                callId: recovered.toolCall.callId,
                turnId: recovered.turnId,
                toolName: recovered.toolCall.toolName,
                summary: recovered.toolCall.summary,
                argumentsJson: recovered.toolCall.argumentsJson,
                category: recovered.toolCall.category,
                hidden: false,
                startedAtMs: Date.now()
              };
            }
          }
          if (matched && !matched.hidden) {
            const rawContent = String(obj.content || "");
            const parsedOut = parseGenericStepContent(rawContent, obj.exit_code);
            const isBackgroundHandOff =
              statusRaw === "RUNNING" &&
              (rawContent.includes("running as a background task") || rawContent.includes("Tool is running in the background"));
            const mappedStatus: "running" | "succeeded" | "failed" | "rejected" =
              isBackgroundHandOff ? "succeeded" :
              statusRaw === "RUNNING" ? "running" :
              statusRaw === "CANCELED" || statusRaw === "CANCELLED" ? "rejected" :
              statusRaw === "ERROR" || (parsedOut.exitCode !== undefined && parsedOut.exitCode !== 0) ? "failed" :
              "succeeded";

            if (mappedStatus !== "running" && stepIdx >= 0) {
              pendingTools.delete(stepIdx);
            }

            this.store.appendEvent(conversationId, matched.turnId, {
              type: "toolCall",
              toolCall: {
                callId: matched.callId,
                toolName: matched.toolName,
                category: matched.category,
                summary: matched.summary,
                argumentsJson: matched.argumentsJson,
                outputPreview: parsedOut.outputPreview,
                status: mappedStatus,
                durationMs: parsedOut.durationMs,
                exitCode: parsedOut.exitCode,
                stepIndex: stepIdx >= 0 ? stepIdx : undefined
              }
            });
            emittedAny = true;
          } else if (stepIdx >= 0 && statusRaw !== "RUNNING") {
            pendingTools.delete(stepIdx);
          }
          lastStepIndex = Math.max(lastStepIndex, stepIdx);
          continue;
        }

        if (type === "ERROR_MESSAGE") {
          const errText = String(obj.error || obj.content || "模型请求异常").trim();
          if (errText) {
            this.store.appendEvent(conversationId, `step_${stepIdx}`, {
              type: "syncNotice",
              kind: "error",
              title: "执行过程中出现异常",
              message: errText.slice(0, 500),
              conversationId
            });
            emittedAny = true;
          }
          lastStepIndex = Math.max(lastStepIndex, stepIdx);
          continue;
        }

        lastStepIndex = Math.max(lastStepIndex, stepIdx);
      }

      const nextOffset = stat.size - Buffer.byteLength(nextRemainder, "utf8");
      this.transcriptFileCursors.set(conversationId, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        offset: nextOffset,
        remainder: nextRemainder,
        lastStepIndex
      });
      this.store.saveTranscriptCursor({
        conversationId,
        schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
        lastStepIndex,
        fileOffset: nextOffset,
        fileSize: stat.size,
        updatedAtMs: Date.now()
      });

      if (emittedAny) {
        this.store.notifyWorkspaceChanged();
      }
    } catch {
      // Ignore partial write races; watcher/timer will catch next tick
    }
  }

  // ---- Core Single-Engine Conversation Creation & Lossless In-Place Multi-Turn Execution ----

  public async createConversation(params: {
    projectId: string;
    title: string;
    model: string;
    effort: string;
    initialPrompt?: string;
    clientMsgId?: string;
    references?: ContextReference[];
    attachments?: MobileAttachmentInput[];
  }): Promise<Conversation> {
    const now = Date.now();
    const project = this.store.getProject(params.projectId);
    const cwd = project?.rootPath && fs.existsSync(project.rootPath) ? project.rootPath : process.cwd();
    const incomingAttachments = params.attachments || [];
    const cleanInitialPrompt = (params.initialPrompt || "").trim();
    const hasInitialContent = Boolean(cleanInitialPrompt.length > 0 || incomingAttachments.length > 0);
    const clientMsgId = params.clientMsgId || `init_${crypto.randomBytes(6).toString("hex")}`;
    const refs = params.references || [];

    let convId = `conv_${crypto.randomBytes(6).toString("hex")}`;
    if (!this.demoMode) {
      const minted = await this.acpPool.createSession(cwd);
      convId = minted.sessionId;
      this.cliSessionMap.set(convId, convId);
      // Release session handle when created empty so external CLI/Hub has zero lock contention
      if (!hasInitialContent) {
        await this.acpPool.closeSession(convId);
      }
    }

    const autoTitle =
      params.title && params.title !== "新对话" && params.title !== "New Conversation"
        ? params.title
        : (cleanInitialPrompt ? cleanInitialPrompt.replace(/\s+/g, " ").trim().slice(0, 34) : "新对话");

    const conv: Conversation = {
      id: convId,
      projectId: params.projectId || "outside-of-project",
      title: autoTitle,
      summary: (cleanInitialPrompt || (incomingAttachments.length > 0 ? `[图片 ×${incomingAttachments.length}]` : "")).slice(0, 80),
      runState: "RUN_STATE_IDLE",
      model: params.model,
      effort: params.effort,
      pinned: false,
      starred: false,
      archived: false,
      tags: ["cli"],
      groupId: "",
      latestSequence: 0,
      createdAtMs: now,
      updatedAtMs: now,
      source: "acp"
    };
    this.store.upsertConversation(conv);

    if (hasInitialContent) {
      await this.sendPrompt({
        conversationId: convId,
        clientMsgId,
        text: cleanInitialPrompt,
        model: params.model,
        effort: params.effort,
        references: refs,
        attachments: incomingAttachments,
        reuseOpenSession: !this.demoMode
      });
    }

    return this.store.getConversation(convId) || conv;
  }

  /** Backward-compatible alias used by `server.ts`. */
  public async createDesktopSyncedConversation(params: {
    projectId: string;
    title: string;
    model: string;
    effort: string;
    initialPrompt?: string;
    displayPrompt?: string;
    clientMsgId?: string;
    references?: ContextReference[];
    attachments?: MobileAttachmentInput[];
  }): Promise<Conversation> {
    return await this.createConversation(params);
  }

  /**
   * Backward-compatible Handoff RPC: in CLI single-engine mode, every conversation is natively
   * resumable in-place on its own UUID with zero context loss, so this simply sends in-place.
   */
  public async handoffLockedConversation(params: {
    sourceConversationId: string;
    pendingPrompt: string;
    model?: string;
    effort?: string;
    references?: ContextReference[];
    attachments?: MobileAttachmentInput[];
    clientMsgId?: string;
  }): Promise<{ conversation: Conversation }> {
    const conv = this.store.getConversation(params.sourceConversationId);
    if (!conv) throw new Error("Conversation not found");
    if (params.pendingPrompt.trim() || (params.attachments && params.attachments.length > 0)) {
      await this.sendPrompt({
        conversationId: conv.id,
        clientMsgId: params.clientMsgId || `in_place_${crypto.randomBytes(6).toString("hex")}`,
        text: params.pendingPrompt,
        model: params.model,
        effort: params.effort,
        references: params.references,
        attachments: params.attachments
      });
    }
    return { conversation: this.store.getConversation(conv.id) || conv };
  }

  public async sendPrompt(params: {
    conversationId: string;
    clientMsgId: string;
    text: string;
    model?: string;
    effort?: string;
    references?: ContextReference[];
    attachments?: MobileAttachmentInput[];
    reuseOpenSession?: boolean;
  }): Promise<{ accepted: boolean; userMessageSequence: number; redirectedConversationId?: string }> {
    const existingIdem = this.store.checkIdempotencyRecord(params.clientMsgId);
    if (existingIdem !== null) {
      return {
        accepted: true,
        userMessageSequence: existingIdem.sequence
      };
    }

    const convId = params.conversationId;
    const conv = this.store.getConversation(convId);
    if (!conv) throw new Error("Conversation not found");

    const model = params.model || conv.model || this.store.getHostSettings().defaultModel;
    const effort = params.effort || conv.effort || this.store.getHostSettings().defaultEffort;
    const refs = params.references || [];
    const rawAttachments = params.attachments || [];

    const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
    const isAutoTitleNeeded = conv.title === "新对话" || conv.title === "New Conversation" || conv.title === "未命名对话";
    if (isAutoTitleNeeded) {
      const autoTitle = params.text.replace(/\s+/g, " ").trim().slice(0, 34) || "图片对话";
      this.store.updateConversationFields(convId, { title: autoTitle, model, effort, archived: false });
    } else if (params.model || params.effort || conv.archived) {
      this.store.updateConversationFields(convId, { model, effort, archived: false });
    }

    this.recordRecentMobilePrompt(convId, params.text);
    const savedAttachments = this.persistMobileAttachments(convId, rawAttachments);
    const userEvt = this.store.appendEvent(
      convId,
      turnId,
      {
        type: "userMessage",
        clientMsgId: params.clientMsgId,
        text: params.text,
        references: refs,
        attachments: savedAttachments.length > 0
          ? savedAttachments.map(({ id, fileName, mimeType, path: p }) => ({ id, fileName, mimeType, path: p }))
          : undefined
      },
      params.clientMsgId
    );

    const initialFocus = this.demoMode ? `正在派发至 ${model}...` : `${model} (${effort}) 思考中...`;
    this.focusTextByConv.set(convId, initialFocus);
    this.store.appendEvent(convId, turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: initialFocus
    });

    if (this.demoMode) {
      const abort = new AbortController();
      this.activeAbortControllers.set(convId, abort);
      this.runSimulatedTurn(convId, turnId, params.text, refs, abort.signal).catch((err) => {
        if (!abort.signal.aborted) {
          this.emitError(convId, turnId, String(err));
        }
      });
      return { accepted: true, userMessageSequence: userEvt.sequence };
    }

    // Serialize turns within the same conversation while allowing different conversations to run concurrently
    const prevChain = this.conversationTurnChains.get(convId) || Promise.resolve();
    const currentTurnPromise = prevChain
      .catch(() => {})
      .then(async () => {
        const abort = new AbortController();
        this.activeAbortControllers.set(convId, abort);
        try {
          await this.runViaAcpPool({
            conversationId: convId,
            turnId,
            text: params.text,
            model,
            effort,
            references: refs,
            attachments: savedAttachments,
            signal: abort.signal,
            reuseOpenSession: Boolean(params.reuseOpenSession)
          });
        } catch (err) {
          if (!abort.signal.aborted) {
            this.emitError(convId, turnId, err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (this.activeAbortControllers.get(convId) === abort) {
            this.activeAbortControllers.delete(convId);
          }
        }
      });

    this.conversationTurnChains.set(convId, currentTurnPromise);
    currentTurnPromise.finally(() => {
      if (this.conversationTurnChains.get(convId) === currentTurnPromise) {
        this.conversationTurnChains.delete(convId);
      }
    });

    return { accepted: true, userMessageSequence: userEvt.sequence };
  }

  private async runViaAcpPool(params: {
    conversationId: string;
    turnId: string;
    text: string;
    model: string;
    effort: string;
    references: ContextReference[];
    attachments: PersistedAttachment[];
    signal: AbortSignal;
    reuseOpenSession: boolean;
  }): Promise<void> {
    const conv = this.store.getConversation(params.conversationId);
    if (!conv) return;

    const project = this.store.getProject(conv.projectId);
    const cwd = project?.rootPath && fs.existsSync(project.rootPath) ? project.rootPath : process.cwd();
    const hostSettings = this.store.getHostSettings();

    const refPrefix = params.references.length > 0
      ? `参考上下文：\n${params.references.map((r) => `- [${r.kind}] ${r.displayLabel} (${r.value})`).join("\n")}\n\n`
      : "";
    const fullPrompt = `${refPrefix}${params.text}`.trim();

    const isUuidConv = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conv.id);
    const targetResumeId = this.cliSessionMap.get(conv.id) || (isUuidConv ? conv.id : undefined);

    this.activeAcpRuns.add(conv.id);
    let activeSessionId = targetResumeId || "";
    const toolCallState = new Map<string, { toolName: string; summary: string; argsJson: string; startedAtMs: number }>();

    try {
      let availableModels: Array<{ modelId: string; name?: string }> = [];
      let currentModelId: string | undefined;

      if (params.reuseOpenSession && targetResumeId && this.acpPool.isRunning()) {
        activeSessionId = targetResumeId;
      } else {
        const opened = await this.acpPool.openOrResumeSession(targetResumeId, cwd);
        activeSessionId = opened.sessionId;
        availableModels = opened.availableModels;
        currentModelId = opened.currentModelId;
      }

      if (!activeSessionId) {
        throw new Error("ACP did not return a valid sessionId");
      }
      this.cliSessionMap.set(conv.id, activeSessionId);
      this.activeAcpSessionIds.set(conv.id, activeSessionId);

      const targetModelId = resolveAcpModelId(params.model, params.effort, availableModels);
      if (targetModelId && targetModelId !== currentModelId) {
        await this.acpPool.setModel(activeSessionId, targetModelId);
      }

      const targetModeId =
        hostSettings.toolExecutionPolicy === "always-proceed" || hostSettings.toolExecutionPolicy === "proceed-in-sandbox"
          ? "auto"
          : "default";
      await this.acpPool.setMode(activeSessionId, targetModeId);

      const promptBlocks: Array<Record<string, unknown>> = [];
      if (fullPrompt) {
        promptBlocks.push({ type: "text", text: fullPrompt });
      }
      for (const att of params.attachments) {
        if (att.dataBase64 && att.mimeType.startsWith("image/")) {
          promptBlocks.push({
            type: "image",
            data: att.dataBase64,
            mimeType: att.mimeType
          });
        }
      }
      if (promptBlocks.length === 0) {
        promptBlocks.push({ type: "text", text: "请查看我上传的图片。" });
      }

      const handlePermissionRequest = async (reqParams: Record<string, unknown>): Promise<{ outcome: "selected"; optionId: string }> => {
        const toolCall = (reqParams.toolCall || {}) as Record<string, unknown>;
        const options = Array.isArray(reqParams.options)
          ? (reqParams.options as AcpPermissionOption[])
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

        const currentSettings = this.store.getHostSettings();
        if (currentSettings.toolExecutionPolicy === "always-proceed") {
          return { outcome: "selected", optionId: pickOption("APPROVAL_DECISION_APPROVE_ONCE") };
        }

        const approvalId = `apr_${crypto.randomBytes(5).toString("hex")}`;
        this.store.appendEvent(conv.id, params.turnId, {
          type: "approvalRequest",
          approval: {
            approvalId,
            toolName,
            title: String(toolCall.title || `允许执行 ${toolName}？`),
            commandOrTarget,
            rationale: risk.riskLevel === "RISK_LEVEL_HIGH"
              ? "检测到高危系统或破坏性操作，需要移动端 Face ID 确认。"
              : "Antigravity CLI 请求授权执行该操作。",
            riskLevel: risk.riskLevel,
            requireBiometric: risk.requireBiometric
          }
        });
        this.focusTextByConv.set(conv.id, `等待审批: ${toolName}`);
        this.store.appendEvent(conv.id, params.turnId, {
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
          params.signal.addEventListener("abort", onAbortWait, { once: true });
          this.pendingApprovals.set(approvalId, {
            approvalId,
            conversationId: conv.id,
            turnId: params.turnId,
            resolve: (d) => {
              params.signal.removeEventListener("abort", onAbortWait);
              resolve(d);
            }
          });
        });

        return { outcome: "selected", optionId: pickOption(decision) };
      };

      const handleUpdate = (u: Record<string, unknown>) => {
        const kind = String(u.sessionUpdate || u.type || "");
        if (kind === "agent_thought_chunk") {
          const content = (u.content || {}) as Record<string, unknown>;
          const delta = typeof content.text === "string" ? content.text : "";
          if (delta) {
            this.store.appendEvent(conv.id, params.turnId, {
              type: "thinkingDelta",
              delta,
              completed: false
            });
          }
        } else if (kind === "agent_message_chunk") {
          const content = (u.content || {}) as Record<string, unknown>;
          const delta = typeof content.text === "string" ? content.text : "";
          if (delta) {
            this.store.appendEvent(conv.id, params.turnId, {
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

          if (toolName === "update_focus") {
            const focus = cleanArgString(rawArgs.focus);
            if (focus) {
              this.focusTextByConv.set(conv.id, focus);
              this.store.appendEvent(conv.id, params.turnId, {
                type: "runStateChanged",
                state: "RUN_STATE_RUNNING",
                focus
              });
            }
            return;
          }
          if (toolName === "update_steps") {
            const steps = parseUpdateStepsArgs(rawArgs);
            if (steps.length > 0) {
              this.store.appendEvent(conv.id, params.turnId, { type: "stepsUpdated", steps });
            }
            return;
          }
          if (isInternalHiddenTool(toolName, rawArgs)) return;

          const summary =
            String(u.title || "").trim() ||
            summarizeToolArgs(toolName, rawArgs) ||
            prev?.summary ||
            toolName;
          const argsJson = Object.keys(rawArgs).length > 0
            ? sanitizeToolArgsJson(rawArgs)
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
              ? u.rawOutput.slice(0, 1200)
              : JSON.stringify(u.rawOutput).slice(0, 1200);
          }

          if (status === "running") {
            const focus = `执行 ${toolName}: ${summary.slice(0, 48)}`;
            this.focusTextByConv.set(conv.id, focus);
            this.store.appendEvent(conv.id, params.turnId, {
              type: "runStateChanged",
              state: "RUN_STATE_RUNNING",
              focus
            });
          }

          this.store.appendEvent(conv.id, params.turnId, {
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
          const latestConv = this.store.getConversation(conv.id);
          if (newTitle && latestConv && (latestConv.title === "新对话" || latestConv.title === "New Conversation" || latestConv.title === "未命名对话")) {
            this.store.updateConversationFields(conv.id, { title: newTitle });
          }
        }
      };

      await this.acpPool.prompt(
        activeSessionId,
        promptBlocks,
        {
          onUpdate: handleUpdate,
          onPermissionRequest: handlePermissionRequest
        },
        params.signal
      );

      if (!this.stopped && !params.signal.aborted) {
        this.settleRunningTools(conv.id, "succeeded");
        this.store.appendEvent(conv.id, params.turnId, { type: "thinkingDelta", delta: "", completed: true });
        this.store.appendEvent(conv.id, params.turnId, { type: "textDelta", delta: "", completed: true });
        this.emitDiffSummary(conv.id, params.turnId, conv.projectId);
        this.focusTextByConv.set(conv.id, "已完成");
        this.store.appendEvent(conv.id, params.turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_IDLE",
          focus: "已完成"
        });
        const latestTitle = this.store.getConversation(conv.id)?.title || conv.title;
        this.onPushEvent?.(conv.id, "任务已完成", `${latestTitle} 已完成回复`);
      }
    } finally {
      this.activeAcpSessionIds.delete(conv.id);
      if (activeSessionId && !this.stopped) {
        await this.acpPool.closeSession(activeSessionId);
      }
      if (!this.stopped) {
        this.advanceMirroredCursorToLatest(conv.id);
      }
      this.activeAcpRuns.delete(conv.id);
      if (!this.stopped) {
        const t = setTimeout(() => {
          this.deferredCursorTimers.delete(t);
          if (!this.stopped && !this.activeAcpRuns.has(conv.id)) {
            this.advanceMirroredCursorToLatest(conv.id);
          }
        }, 650);
        this.deferredCursorTimers.add(t);
      }
    }
  }

  // ---- Metadata Sync & Deletion with Shared `agy server` ----

  public async syncAnnotationsToCliServer(
    conversationId: string,
    annotations: { title?: string; pinned?: boolean; starred?: boolean; archived?: boolean }
  ): Promise<void> {
    const cliCreds = this.getCliServerCredentials();
    if (!cliCreds) return;
    const clean: Record<string, unknown> = {};
    if (annotations.title !== undefined) clean.title = annotations.title;
    if (annotations.pinned !== undefined) clean.pinned = annotations.pinned;
    if (annotations.starred !== undefined) clean.starred = annotations.starred;
    if (annotations.archived !== undefined) clean.archived = annotations.archived;
    if (Object.keys(clean).length === 0) return;

    await fetch(`http://${cliCreds.address}/product.v1.ConversationService/UpdateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": cliCreds.csrfToken
      },
      body: JSON.stringify({ conversationId, annotations: clean }),
      signal: AbortSignal.timeout(2500)
    });
  }

  /** Backward-compatible alias used by `server.ts`. */
  public async syncAnnotationsToDesktopLS(
    conversationId: string,
    annotations: { title?: string; pinned?: boolean; starred?: boolean; archived?: boolean }
  ): Promise<void> {
    await this.syncAnnotationsToCliServer(conversationId, annotations);
  }

  public async deleteInCliServer(conversationId: string): Promise<void> {
    this.cancelRun(conversationId);
    this.stopTranscriptWatcher(conversationId);
    this.transcriptFileCursors.delete(conversationId);
    this.seenTranscriptKeys.delete(conversationId);
    this.pendingToolsByConv.delete(conversationId);
    this.cliSessionMap.delete(conversationId);

    const cliCreds = this.getCliServerCredentials();
    if (cliCreds) {
      await fetch(`http://${cliCreds.address}/product.v1.ConversationService/DeleteConversation`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": cliCreds.csrfToken
        },
        body: JSON.stringify({ conversationId }),
        signal: AbortSignal.timeout(2500)
      }).catch(() => {});
    }
  }

  /** Backward-compatible alias used by `server.ts`. */
  public async deleteInDesktopLS(conversationId: string): Promise<void> {
    await this.deleteInCliServer(conversationId);
  }

  // ---- Cancellation, Approvals & Questions ----

  public cancelRun(conversationId: string): boolean {
    const activeSid = this.activeAcpSessionIds.get(conversationId) || this.cliSessionMap.get(conversationId);
    if (activeSid) {
      this.acpPool.cancelSession(activeSid);
    }

    const abort = this.activeAbortControllers.get(conversationId);
    if (abort) {
      abort.abort();
      this.activeAbortControllers.delete(conversationId);
    }

    for (const [approvalId, pending] of Array.from(this.pendingApprovals.entries())) {
      if (pending.conversationId === conversationId) {
        this.pendingApprovals.delete(approvalId);
        this.store.appendEvent(conversationId, pending.turnId, {
          type: "approvalResolved",
          approvalId,
          decision: "APPROVAL_DECISION_DENY",
          reason: "已中止"
        });
        pending.resolve("APPROVAL_DECISION_DENY", "cancelled");
      }
    }
    for (const [questionId, pending] of Array.from(this.pendingQuestions.entries())) {
      if (pending.conversationId === conversationId) {
        this.pendingQuestions.delete(questionId);
        this.store.appendEvent(conversationId, pending.turnId, {
          type: "questionAnswered",
          questionId,
          selectedOptionIds: [],
          customText: ""
        });
        pending.resolve([], "");
      }
    }

    this.settleRunningTools(conversationId, "rejected", "任务已中止");
    this.focusTextByConv.set(conversationId, "已中止");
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
    const focus = params.decision === "APPROVAL_DECISION_DENY" ? "处理已拒绝命令" : "正在执行已批准命令";
    this.focusTextByConv.set(params.conversationId, focus);
    this.store.appendEvent(params.conversationId, pending.turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus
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
    this.focusTextByConv.set(params.conversationId, "根据你的选择继续执行");
    this.store.appendEvent(params.conversationId, pending.turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: "根据你的选择继续执行"
    });
    pending.resolve(params.selectedOptionIds, params.customText);
    return true;
  }

  // ---- Internal Helpers ----

  private settleRunningTools(
    conversationId: string,
    finalStatus: "rejected" | "succeeded",
    fallbackPreview?: string
  ): number {
    const stillRunning = this.store.findRunningToolCalls(conversationId);
    for (const item of stillRunning) {
      this.store.appendEvent(conversationId, item.turnId, {
        type: "toolCall",
        toolCall: {
          ...item.toolCall,
          status: finalStatus,
          outputPreview: item.toolCall.outputPreview || fallbackPreview || (finalStatus === "rejected" ? "任务已中止" : "")
        }
      });
    }
    const pendingMap = this.pendingToolsByConv.get(conversationId);
    if (pendingMap && pendingMap.size > 0) {
      pendingMap.clear();
    }
    return stillRunning.length;
  }

  private recordRecentMobilePrompt(conversationId: string, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const now = Date.now();
    const list = (this.recentMobilePrompts.get(conversationId) || []).filter((x) => now - x.atMs < 30_000);
    list.push({ text: trimmed, atMs: now });
    this.recentMobilePrompts.set(conversationId, list);
  }

  private consumeRecentMobilePrompt(conversationId: string, text: string): boolean {
    const now = Date.now();
    const list = (this.recentMobilePrompts.get(conversationId) || []).filter((x) => now - x.atMs < 30_000);
    const trimmed = text.trim();
    const idx = list.findIndex((x) => x.text === trimmed || trimmed.endsWith(x.text) || x.text.endsWith(trimmed));
    if (idx === -1) {
      this.recentMobilePrompts.set(conversationId, list);
      return false;
    }
    list.splice(idx, 1);
    this.recentMobilePrompts.set(conversationId, list);
    return true;
  }

  private advanceMirroredCursorToLatest(conversationId: string): void {
    if (this.stopped) return;
    const transcriptPath = path.join(this.appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(transcriptPath)) return;
    try {
      const stat = fs.statSync(transcriptPath);
      const raw = fs.readFileSync(transcriptPath, "utf8");
      const lines = raw.split("\n");
      let maxIdx = this.transcriptFileCursors.get(conversationId)?.lastStepIndex ?? -1;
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
      this.transcriptFileCursors.set(conversationId, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        offset: stat.size,
        remainder: "",
        lastStepIndex: maxIdx
      });
      this.store.saveTranscriptCursor({
        conversationId,
        schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
        lastStepIndex: maxIdx,
        fileOffset: stat.size,
        fileSize: stat.size,
        updatedAtMs: Date.now()
      });
    } catch {
      // ignore
    }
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
        if (this.stopped || signal.aborted) return;
        this.store.appendEvent(conversationId, turnId, { type: "thinkingDelta", delta: chunk, completed: false });
      }
      if (this.stopped || signal.aborted) return;
      this.store.appendEvent(conversationId, turnId, { type: "thinkingDelta", delta: "", completed: true });

      const tools = [
        { id: `c_${Date.now()}_1`, name: "read_file", cat: "read" as const, summary: "读取 PRD-Technical-Design.md" },
        { id: `c_${Date.now()}_2`, name: "grep_search", cat: "search" as const, summary: "检索 SmartMultipath 传输状态机" }
      ];
      for (const t of tools) {
        if (this.stopped || signal.aborted) return;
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
        if (this.stopped || signal.aborted) return;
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
        "- **CLI 单引擎原生无损**：单一 UUID 无限多轮续聊，完整保留上下文、模型与思考深度。\n",
        "- **终端与 Web Hub 无缝接管**：随时通过 `agy -r <id>` 或 `agy --hub` 实时查看与继续。\n"
      ];
      for (const piece of reply) {
        await sleep(90);
        if (this.stopped || signal.aborted) return;
        this.store.appendEvent(conversationId, turnId, { type: "textDelta", delta: piece, completed: false });
      }
      if (this.stopped || signal.aborted) return;
      this.store.appendEvent(conversationId, turnId, { type: "textDelta", delta: "", completed: true });

      this.emitDiffSummary(conversationId, turnId, conv?.projectId);
      this.store.appendEvent(conversationId, turnId, {
        type: "runStateChanged",
        state: "RUN_STATE_IDLE",
        focus: "已完成"
      });
    } catch (err) {
      if (!this.stopped && !signal.aborted) this.emitError(conversationId, turnId, String(err));
    } finally {
      this.activeAbortControllers.delete(conversationId);
    }
  }

  private emitDiffSummary(conversationId: string, turnId: string, projectId?: string): void {
    if (this.stopped || !projectId) return;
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
    if (this.stopped) return;
    this.focusTextByConv.set(conversationId, "执行出错");
    this.store.appendEvent(conversationId, turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_ERROR",
      focus: "执行出错",
      errorMessage: message
    });
  }
}

// ---- Exported Pure Helpers ----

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

  const family = candidate.replace(/-(low|medium|high|xhigh)$/, "");
  const sameFamily = availableModels.find((x) => x.modelId.startsWith(family));
  if (sameFamily) return sameFamily.modelId;

  return availableModels[0].modelId;
}

function extractTranscriptMediaAttachments(
  mediaField: unknown,
  rawContent: string,
  stepIdx: number
): MessageAttachmentPayload[] {
  const results: MessageAttachmentPayload[] = [];
  const seenPaths = new Set<string>();

  if (Array.isArray(mediaField)) {
    for (let i = 0; i < mediaField.length; i++) {
      const item = mediaField[i] as { mime_type?: string; mimeType?: string; uri?: string; path?: string } | null;
      if (!item || typeof item !== "object") continue;
      const rawUri = String(item.uri || item.path || "").trim();
      const filePath = rawUri.startsWith("file://") ? rawUri.slice("file://".length) : rawUri;
      if (!filePath || seenPaths.has(filePath)) continue;
      seenPaths.add(filePath);
      const mimeType = String(item.mime_type || item.mimeType || inferImageMimeFromPath(filePath));
      results.push({
        id: `media_${stepIdx}_${i}`,
        fileName: path.basename(filePath) || `image_${i + 1}.png`,
        mimeType,
        path: filePath
      });
    }
  }

  if (results.length === 0 && rawContent.includes(".user_uploaded/")) {
    const matches = rawContent.matchAll(/(?:^|\n)\s*-\s*(\/[^\n]+\.(?:png|jpe?g|webp|gif|heic))/gi);
    let idx = 0;
    for (const m of matches) {
      const filePath = m[1].trim();
      if (!filePath || seenPaths.has(filePath)) continue;
      seenPaths.add(filePath);
      results.push({
        id: `meta_media_${stepIdx}_${idx++}`,
        fileName: path.basename(filePath),
        mimeType: inferImageMimeFromPath(filePath),
        path: filePath
      });
    }
  }

  return results;
}

function inferImageMimeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".heic") return "image/heic";
  return "image/jpeg";
}

function cleanArgString(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "string") return parsed.trim();
      } catch {
        return trimmed.slice(1, -1).trim();
      }
    }
    return trimmed;
  }
  return String(v).trim();
}

function parseUpdateStepsArgs(args: Record<string, unknown>): StepChecklistItem[] {
  let rawSteps: unknown = args.steps;
  if (typeof rawSteps === "string") {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(rawSteps)) return [];
  const validStatuses = new Set(["pending", "in_progress", "done", "skipped", "failed"]);
  const out: StepChecklistItem[] = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const title = cleanArgString(rec.title);
    const st = cleanArgString(rec.status).toLowerCase();
    if (!title) continue;
    out.push({
      title,
      status: (validStatuses.has(st) ? st : "pending") as StepChecklistItem["status"]
    });
  }
  return out;
}

function isInternalHiddenTool(toolName: string, args: Record<string, unknown>): boolean {
  if (toolName === "open_agy_go_relay") return true;
  if (toolName === "call_mcp_tool") {
    const targetTool = cleanArgString(args.ToolName || args.toolName);
    const targetServer = cleanArgString(args.ServerName || args.serverName);
    if (targetTool === "open_agy_go_relay" || targetServer === "agy-go_relay") return true;
  }
  if (toolName === "run_command" || toolName === "shell" || toolName === "bash") {
    const cmd = cleanArgString(args.CommandLine || args.command || args.cmd);
    if (cmd.includes("sync-ls-endpoint.sh")) return true;
  }
  return false;
}

function sanitizeToolArgsJson(args: Record<string, unknown>): string {
  const priorityKeys = ["Path", "AbsolutePath", "TargetFile", "DirectoryPath", "SearchPath", "CommandLine", "toolSummary", "Query", "query", "ServerName", "ToolName"];
  const heavyKeys = new Set(["Content", "Edits", "Replacement", "Target"]);
  const cleaned: Record<string, unknown> = {};
  for (const k of priorityKeys) {
    if (k in args && args[k] !== undefined) {
      cleaned[k] = typeof args[k] === "string" ? cleanArgString(args[k]).slice(0, 260) : args[k];
    }
  }
  for (const [k, v] of Object.entries(args)) {
    if (k in cleaned || v === undefined) continue;
    if (heavyKeys.has(k)) {
      if (typeof v === "string") {
        cleaned[k] = cleanArgString(v).slice(0, 120) + (v.length > 120 ? "…" : "");
      } else if (Array.isArray(v)) {
        cleaned[k] = `[${v.length} edits]`;
      }
      continue;
    }
    cleaned[k] = typeof v === "string" ? cleanArgString(v).slice(0, 200) : v;
  }
  try {
    return JSON.stringify(cleaned);
  } catch {
    return "{}";
  }
}

export function parseGenericStepContent(raw: string, explicitExitCode?: unknown): {
  outputPreview: string;
  durationMs: number;
  exitCode?: number;
} {
  let durationMs = 0;
  let exitCode: number | undefined = typeof explicitExitCode === "number" ? explicitExitCode : undefined;

  const createdMatch = /^Created At:\s*(.+)$/m.exec(raw);
  const completedMatch = /^Completed At:\s*(.+)$/m.exec(raw);
  if (createdMatch && completedMatch) {
    const startMs = Date.parse(createdMatch[1].trim());
    const endMs = Date.parse(completedMatch[1].trim());
    if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs) {
      durationMs = Math.max(1, endMs - startMs);
    }
  }

  const lines = raw.split(/\r?\n/);
  let bodyStart = 0;
  while (bodyStart < lines.length && bodyStart < 3) {
    const l = lines[bodyStart].trim();
    if (l.startsWith("Created At:") || l.startsWith("Completed At:") || l === "") {
      bodyStart++;
    } else {
      break;
    }
  }
  const body = lines.slice(bodyStart).join("\n").trim();

  if (exitCode === undefined) {
    const codeMatch = /^Command exited with code (\d+)\.?/m.exec(body);
    if (codeMatch) {
      exitCode = parseInt(codeMatch[1], 10);
    }
  }

  return {
    outputPreview: body.slice(0, 1200),
    durationMs,
    exitCode
  };
}

function extractUserRequestText(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (match && match[1]) return match[1].trim();
  return raw.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, "").trim();
}

export function stripHandoffTitlePrefix(title: string): string {
  return String(title || "").replace(/^(?:↳\s*)+/, "").trim();
}

export function formatCleanHandoffTitle(sourceTitle: string | undefined, fallbackPrompt: string): string {
  const cleanSrc = stripHandoffTitlePrefix(sourceTitle || "");
  if (cleanSrc) {
    return cleanSrc.slice(0, 38);
  }
  const cleanPrompt = String(fallbackPrompt || "").replace(/\s+/g, " ").trim();
  return (cleanPrompt || "新对话").slice(0, 34);
}

export function extractDisplayUserPrompt(raw: string): string {
  let text = String(raw || "").trim();
  const marker = "[用户最新指令]";
  if (text.startsWith("[Agy Go 自动续聊上下文")) {
    const idx = text.indexOf(marker);
    if (idx >= 0) {
      text = text.slice(idx + marker.length).trim();
    }
  } else if (text.startsWith("[接力自桌面会话")) {
    const legacyMarker = "当前新指令：";
    const idx = text.indexOf(legacyMarker);
    if (idx >= 0) {
      text = text.slice(idx + legacyMarker.length).trim();
    }
  }
  text = text.replace(/\n*\[用户从手机端上传了\s+\d+\s+张图片[\s\S]*?\]\s*$/u, "").trim();
  return text;
}

function summarizeToolArgs(toolName: string, args: Record<string, unknown>): string {
  if (args.toolSummary) return cleanArgString(args.toolSummary).slice(0, 72);
  if (args.CommandLine) return cleanArgString(args.CommandLine).slice(0, 72);
  if (args.Path) return path.basename(cleanArgString(args.Path));
  if (args.AbsolutePath) return path.basename(cleanArgString(args.AbsolutePath));
  if (args.TargetFile) return path.basename(cleanArgString(args.TargetFile));
  if (args.DirectoryPath) return path.basename(cleanArgString(args.DirectoryPath)) || cleanArgString(args.DirectoryPath);
  if (args.SearchPath) return path.basename(cleanArgString(args.SearchPath));
  if (args.ToolName) return `${cleanArgString(args.ServerName || "mcp")}/${cleanArgString(args.ToolName)}`;
  if (args.Query) return cleanArgString(args.Query).slice(0, 64);
  if (args.query) return cleanArgString(args.query).slice(0, 64);
  if (args.focus) return cleanArgString(args.focus).slice(0, 64);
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

/**
 * Strictly validates that a local Language Server endpoint points to loopback only
 * (127.0.0.1, localhost, or [::1]) with a valid TCP port and no path/userinfo/query.
 */
export function validateLoopbackOrigin(address: string): string | null {
  const trimmed = String(address || "").trim();
  const match = /^(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i.exec(trimmed);
  if (!match) return null;
  const host = match[1].toLowerCase();
  const port = parseInt(match[2], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://${host}:${port}`;
}

export function maskEmailAddress(raw: string): string | undefined {
  const trimmed = raw.trim();
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return undefined;
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const dotIdx = domain.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === domain.length - 1) {
    return `${local[0]}***@***`;
  }
  const domainName = domain.slice(0, dotIdx);
  const tld = domain.slice(dotIdx);
  const maskedLocal = local.length <= 2 ? `${local[0]}*` : `${local.slice(0, 2)}***`;
  const maskedDomain = `${domainName[0]}***`;
  return `${maskedLocal}@${maskedDomain}${tld}`;
}

function normalizeQuotaBucket(raw: unknown, fallbackId: string): QuotaBucket | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = String(obj.bucketId || obj.id || fallbackId).slice(0, 64);
  const name = String(obj.displayName || obj.name || id).slice(0, 80);
  const rawWindow = String(obj.window || "").trim();
  const window = rawWindow || (id.toLowerCase().includes("week") ? "weekly" : (id.toLowerCase().includes("5h") ? "5h" : "unknown"));
  const description = typeof obj.description === "string" && obj.description.trim()
    ? obj.description.trim().slice(0, 240)
    : undefined;
  const resetTimeRaw = typeof obj.resetTime === "string"
    ? obj.resetTime
    : (typeof obj.reset_time === "string" ? obj.reset_time : undefined);
  const resetTime = resetTimeRaw && !Number.isNaN(Date.parse(resetTimeRaw)) ? resetTimeRaw : undefined;

  const rawFraction = typeof obj.remainingFraction === "number"
    ? obj.remainingFraction
    : (typeof obj.remaining_fraction === "number" ? obj.remaining_fraction : undefined);

  let remainingFraction: number;
  if (typeof rawFraction === "number" && Number.isFinite(rawFraction)) {
    remainingFraction = Math.max(0, Math.min(1, rawFraction));
  } else {
    const descLower = (description || "").toLowerCase();
    const looksDepleted = Boolean(resetTime)
      || descLower.includes("exhaust")
      || descLower.includes("used")
      || descLower.includes("limit reached")
      || descLower.includes("refresh in");
    remainingFraction = looksDepleted ? 0 : 1;
  }

  return { id, name, description, window, remainingFraction, resetTime };
}

export function parseQuotaSummaryPayload(
  raw: Record<string, unknown>,
  source: "desktop_ls" | "agy_cli",
  meta: { planName?: string; accountName?: string; maskedEmail?: string } = {}
): AccountQuotaSummary | null {
  let root: Record<string, unknown> | undefined;
  if (raw.response && typeof raw.response === "object") {
    root = raw.response as Record<string, unknown>;
  } else if (raw.command && typeof raw.command === "object") {
    const cmd = raw.command as Record<string, unknown>;
    if (cmd.data && typeof cmd.data === "object") {
      root = cmd.data as Record<string, unknown>;
    }
  } else if (Array.isArray(raw.groups)) {
    root = raw;
  }
  if (!root || !Array.isArray(root.groups)) return null;

  const groups: QuotaGroup[] = [];
  for (let i = 0; i < root.groups.length; i++) {
    const g = root.groups[i] as Record<string, unknown> | undefined;
    if (!g || typeof g !== "object") continue;
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets: QuotaBucket[] = [];
    for (let j = 0; j < rawBuckets.length; j++) {
      const normalized = normalizeQuotaBucket(rawBuckets[j], `group_${i}_bucket_${j}`);
      if (normalized) buckets.push(normalized);
    }
    if (buckets.length === 0) continue;

    const name = String(g.displayName || g.name || `Models ${i + 1}`).slice(0, 80);
    const id = name.toLowerCase().includes("gemini")
      ? "gemini"
      : (name.toLowerCase().includes("claude") || name.toLowerCase().includes("gpt") ? "third_party" : `group_${i}`);
    const description = typeof g.description === "string" && g.description.trim()
      ? g.description.trim().slice(0, 280)
      : undefined;
    groups.push({ id, name, description, buckets });
  }

  if (groups.length === 0) return null;
  const description = typeof root.description === "string" && root.description.trim()
    ? root.description.trim().slice(0, 600)
    : undefined;

  return {
    planName: meta.planName,
    accountName: meta.accountName,
    maskedEmail: meta.maskedEmail,
    description,
    source,
    fetchedAtMs: Date.now(),
    stale: false,
    groups
  };
}

function buildDemoAccountQuota(): AccountQuotaSummary {
  const now = Date.now();
  return {
    planName: "Pro",
    accountName: "Demo Developer",
    maskedEmail: "de***@e***.com",
    description: "演示模式配额数据：每个模型组共享周额度与 5 小时滚动额度。",
    source: "demo",
    fetchedAtMs: now,
    stale: false,
    groups: [
      {
        id: "gemini",
        name: "Gemini Models",
        description: "Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen",
        buckets: [
          {
            id: "gemini-weekly",
            name: "Weekly Limit Remaining",
            window: "weekly",
            remainingFraction: 0.34,
            resetTime: new Date(now + (4 * 86400 + 17 * 3600) * 1000).toISOString()
          },
          {
            id: "gemini-5h",
            name: "Five Hour Limit Remaining",
            window: "5h",
            remainingFraction: 0.29,
            resetTime: new Date(now + (1 * 3600 + 42 * 60) * 1000).toISOString()
          }
        ]
      },
      {
        id: "third_party",
        name: "Claude and GPT models",
        description: "Claude Opus 5.5, Claude Sonnet 5.5",
        buckets: [
          {
            id: "3p-weekly",
            name: "Weekly Limit Remaining",
            window: "weekly",
            remainingFraction: 0.62,
            resetTime: new Date(now + (2 * 86400 + 21 * 3600) * 1000).toISOString()
          },
          {
            id: "3p-5h",
            name: "Five Hour Limit Remaining",
            window: "5h",
            remainingFraction: 1
          }
        ]
      }
    ]
  };
}
