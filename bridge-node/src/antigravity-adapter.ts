import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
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

interface RelayCommandItem {
  commandId: string;
  conversationId: string;
  text: string;
  attachments?: PersistedAttachment[];
  target?: "current" | "new";
  createdAtMs: number;
}

interface DesktopRelayEntry {
  relayId: string;
  conversationId: string;
  canSendMessage: boolean;
  connectedAtMs: number;
  lastSeenMs: number;
  relayedCount: number;
  waiter?: (cmd: RelayCommandItem | null) => void;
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
  onPushEvent?: (conversationId: string, title: string, body: string, riskLevel?: string, approvalId?: string) => void;
}

/**
 * Unified Real-Time Antigravity Sync & Execution Adapter (v2):
 *
 * Desktop -> Mobile (Sub-50ms Live Alignment):
 *   1. `fs.watch` on `~/.agy-go-bridge/hook-events.jsonl` receives 0ms lifecycle pushes
 *      (SessionStart, PreInvocation, PreToolUse, PostToolUse, PostInvocation, Stop) even under sandbox.
 *   2. `fs.watch` on `~/.gemini/antigravity` & active `transcript.jsonl` files streams full desktop
 *      chronology: thinking, tool calls paired with real GENERIC outputs/exitCodes/durations,
 *      `update_focus`, `update_steps` checklists, segmented Markdown, and `ERROR_MESSAGE`.
 *   3. Auto-watches ALL desktop-locked, running, and mobile-subscribed conversations so opening any
 *      session on iPhone is instant and live.
 *
 * Mobile -> Desktop (Zero-Config 4-Tier Delivery):
 *   Tier 1: Auto-mounted MCP App live relay (`app.sendMessage()` in-place or `target:"new"`).
 *   Tier 2: Official `PostInvocation`/`Stop` hook queue (`pending-mobile-prompts.json`) for mid-turn
 *           in-place injection into running desktop sessions even without an open aux_pane.
 *   Tier 3: Native `agy acp --app-data-dir antigravity --stdio` in-place resume for cold sessions.
 *   Tier 4: Graceful `syncNotice` + 1-tap `HandoffConversation` for legacy locked-idle windows.
 */
export class AntigravityAdapter {
  private readonly store: EventStore;
  private readonly workspace: WorkspaceEngine;
  private readonly demoMode: boolean;
  private readonly appDataDir: string;
  private readonly appDataDirName: string;
  private readonly bridgeDataDir: string;
  private readonly relayStateFilePath: string;
  private readonly hookEventsFilePath: string;
  private readonly pendingPromptsFilePath: string;
  private readonly pendingCancelsFilePath: string;
  private readonly lsEndpointFilePath: string;
  private readonly onPushEvent?: AntigravityAdapterOptions["onPushEvent"];

  private readonly pendingApprovals: Map<string, PendingApproval> = new Map();
  private readonly pendingQuestions: Map<string, PendingQuestion> = new Map();
  private readonly activeAbortControllers: Map<string, AbortController> = new Map();
  private readonly activeChildProcs: Map<string, ChildProcess> = new Map();
  private readonly activeAcpHandles: Map<string, { sessionId: string; cancel: () => void }> = new Map();
  private readonly cliSessionMap: Map<string, string> = new Map();

  // Real-time transcript & hook watchers
  private readonly transcriptFileCursors: Map<string, { size: number; mtimeMs: number; offset: number; remainder: string; lastStepIndex: number }> = new Map();
  private readonly seenTranscriptKeys: Map<string, Set<string>> = new Map();
  private readonly pendingToolsByConv: Map<string, Map<number, PendingTranscriptTool>> = new Map();
  private readonly cancellingConvs: Map<string, number> = new Map();
  private readonly transcriptWatchers: Map<string, fs.FSWatcher> = new Map();
  private readonly transcriptDebounceTimers: Map<string, NodeJS.Timeout> = new Map();
  private readonly liveStreamRefCount: Map<string, number> = new Map();
  private readonly liveStreamTimers: Map<string, NodeJS.Timeout> = new Map();
  private readonly focusTextByConv: Map<string, string> = new Map();
  private readonly lastHookActivityByConv: Map<string, number> = new Map();
  private readonly recentMobilePrompts: Map<string, Array<{ text: string; atMs: number }>> = new Map();
  private readonly recentHookUserMsgs: Map<string, Array<{ text: string; atMs: number }>> = new Map();
  private readonly activeCliRelayConvs: Set<string> = new Set();

  // Desktop MCP App Relays
  private readonly desktopRelays: Map<string, DesktopRelayEntry> = new Map();
  private readonly pendingRelayQueues: Map<string, RelayCommandItem[]> = new Map();
  private readonly pendingNewConvQueue: RelayCommandItem[] = [];
  private readonly pendingRelayAcks: Map<string, {
    resolve: (res: { ok: boolean; error?: string; createdConversationId?: string }) => void;
    timer: NodeJS.Timeout;
  }> = new Map();

  // Global watchers & timers
  private mirrorTimer: NodeJS.Timeout | null = null;
  private hookEventsOffset = 0;
  private hookEventsRemainder = "";
  private hookEventsWatcher: fs.FSWatcher | null = null;
  private hookEventsPollTimer: NodeJS.Timeout | null = null;
  private appDataWatcher: fs.FSWatcher | null = null;
  private appDataDebounce: NodeJS.Timeout | null = null;
  private cachedLockedConvs: Array<{ conversationId: string; title: string; projectId: string; updatedAtMs: number }> = [];
  private cachedLockedAtMs = 0;
  private cachedDesktopHubRunning = false;
  private cachedDesktopHubCheckedAtMs = 0;
  private resolvedAgyBin: string | null = null;
  private lsEndpointHealthy = false;
  private lsEndpointFailureCount = 0;
  private cachedQuota: AccountQuotaSummary | null = null;
  private quotaLastAttemptAtMs = 0;
  private quotaBackoffUntilMs = 0;
  private quotaInFlight: Promise<AccountQuotaSummary | null> | null = null;

  constructor(store: EventStore, workspace: WorkspaceEngine, opts: AntigravityAdapterOptions = {}) {
    this.store = store;
    this.workspace = workspace;
    this.demoMode = Boolean(opts.demoMode);
    this.appDataDir = opts.appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity");
    this.appDataDirName = path.basename(this.appDataDir) || "antigravity";
    this.bridgeDataDir = opts.dataDir || process.env.AGY_BRIDGE_DATA_DIR || path.join(os.homedir(), ".agy-go-bridge");
    this.relayStateFilePath = path.join(this.bridgeDataDir, "relay-state.json");
    this.hookEventsFilePath = path.join(this.bridgeDataDir, "hook-events.jsonl");
    this.pendingPromptsFilePath = path.join(this.bridgeDataDir, "pending-mobile-prompts.json");
    this.pendingCancelsFilePath = path.join(this.bridgeDataDir, "pending-cancels.json");
    this.lsEndpointFilePath = path.join(this.bridgeDataDir, "ls-endpoint.json");
    this.onPushEvent = opts.onPushEvent;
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

  private getDesktopLsCredentials(): { address: string; csrfToken: string } | null {
    if (this.demoMode) return null;
    // Prefer dynamically refreshed disk credentials (`ls-endpoint.json`) so restarting Desktop Antigravity
    // updates credentials live even if Bridge inherited a stale shell env var.
    try {
      if (fs.existsSync(this.lsEndpointFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.lsEndpointFilePath, "utf8")) as {
          address?: string;
          csrfToken?: string;
          updatedAtMs?: number;
        };
        // Trust persisted credentials until invalidated by an actual 401/403 or repeated connection failure,
        // so 24/7 desktop machines never lose mobile sync after 12 idle hours.
        if (parsed.address && parsed.csrfToken && validateLoopbackOrigin(parsed.address)) {
          return { address: parsed.address, csrfToken: parsed.csrfToken };
        }
      }
    } catch {
      // ignore
    }
    if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
      return {
        address: process.env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN
      };
    }
    return null;
  }

  public hasDesktopLS(): boolean {
    return this.getDesktopLsCredentials() !== null;
  }

  /**
   * Authoritative check for whether Desktop Antigravity's main Hub Language Server is currently running.
   * Unlike `isLockedByDesktopLS(convId)` (which only sees open/locked individual tabs), this checks:
   *   1) Live verified Desktop ConversationService endpoint (`lsEndpointHealthy`)
   *   2) Live Desktop Hub daemon PID in `~/.gemini/antigravity/daemon/hub_*.json` (`process.kill(pid, 0)`)
   *   3) Any active Desktop MCP App relay or Desktop-locked conversation
   * Prevents split-brain writes from spawning standalone `agy acp` while Desktop is alive.
   */
  public isDesktopAntigravityRunning(forceRefresh = false): boolean {
    if (this.demoMode) return false;
    if (this.lsEndpointHealthy && Boolean(this.getDesktopLsCredentials())) return true;
    if (this.hasAnyActiveDesktopRelay()) return true;

    const now = Date.now();
    if (!forceRefresh && (now - this.cachedDesktopHubCheckedAtMs) < 1000) {
      if (this.cachedDesktopHubRunning) return true;
    } else {
      this.cachedDesktopHubCheckedAtMs = now;
      this.cachedDesktopHubRunning = this.hasLiveDesktopHubDaemon();
      if (this.cachedDesktopHubRunning) return true;
    }

    return this.listDesktopLockedConversations(forceRefresh).length > 0;
  }

  private hasLiveDesktopHubDaemon(): boolean {
    const daemonDir = path.join(this.appDataDir, "daemon");
    try {
      if (!fs.existsSync(daemonDir)) return false;
      const files = fs.readdirSync(daemonDir).filter((f) => f.startsWith("hub_") && f.endsWith(".json"));
      for (const file of files) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(daemonDir, file), "utf8")) as {
            pid?: unknown;
            subclientType?: unknown;
          };
          const pid = Number(parsed.pid);
          if (!Number.isInteger(pid) || pid <= 0) continue;
          if (parsed.subclientType && String(parsed.subclientType).toLowerCase() !== "hub") continue;
          process.kill(pid, 0);
          return true;
        } catch (err) {
          // EPERM means the PID exists under another user/context; ESRCH means dead.
          if (err && typeof err === "object" && (err as { code?: string }).code === "EPERM") {
            return true;
          }
        }
      }
    } catch {
      // ignore
    }
    return false;
  }

  private invalidateDesktopRelaysForConversation(conversationId: string): void {
    let removed = false;
    for (const [id, relay] of this.desktopRelays.entries()) {
      if (relay.conversationId === conversationId) {
        if (relay.waiter) {
          try { relay.waiter(null); } catch { /* ignore */ }
          relay.waiter = undefined;
        }
        this.desktopRelays.delete(id);
        removed = true;
      }
    }
    this.pendingRelayQueues.delete(conversationId);
    if (removed) {
      this.persistRelayStateSnapshot();
      this.store.notifyWorkspaceChanged();
    }
  }

  public getFocusText(conversationId: string): string {
    return this.focusTextByConv.get(conversationId) || "";
  }

  public getActiveDesktopConversationId(): string | null {
    const locked = this.listDesktopLockedConversations();
    if (locked.length === 0) return null;
    // Prefer a currently running locked conversation, else most recently updated
    const running = locked.find((c) => this.store.getConversation(c.conversationId)?.runState === "RUN_STATE_RUNNING");
    return (running || locked[0]).conversationId;
  }

  public decorateConversation(conv: Conversation): Conversation {
    const lockedIds = new Set(this.listDesktopLockedConversations().map((c) => c.conversationId));
    return {
      ...conv,
      desktopLocked: lockedIds.has(conv.id),
      desktopRelayActive: this.hasActiveDesktopRelay(conv.id),
      focusText: this.focusTextByConv.get(conv.id) || undefined
    };
  }

  public isDesktopLsEndpointReady(): boolean {
    return this.lsEndpointHealthy && Boolean(this.getDesktopLsCredentials());
  }

  /**
   * Fetches account quota (weekly & 5-hour windows per model group) with strict security hygiene:
   *  - Primary: loopback-only Desktop Language Server RPC (`RetrieveUserQuotaSummary` + minimized `GetUserStatus`) ~2-40ms.
   *  - Fallback: official `agy usage --json` via shell-free `execFile` with timeout & buffer caps.
   *  - Privacy: strips raw email, tokens, CSRF secrets, and unrelated user/model metadata; only emits allowlisted fields.
   *  - Resilience: singleflight deduplication, 45s TTL cache, 5s force-refresh cooldown, and stale-on-error fallback.
   */
  public async getAccountQuota(forceRefresh = false): Promise<AccountQuotaSummary | null> {
    if (this.demoMode) {
      return buildDemoAccountQuota();
    }

    const now = Date.now();
    const CACHE_TTL_MS = 45_000;
    const FORCE_COOLDOWN_MS = 5_000;
    if (this.cachedQuota) {
      const ageMs = now - this.cachedQuota.fetchedAtMs;
      if (!forceRefresh && ageMs < CACHE_TTL_MS) {
        return this.cachedQuota;
      }
      if (forceRefresh && now - this.quotaLastAttemptAtMs < FORCE_COOLDOWN_MS) {
        return this.cachedQuota;
      }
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
    const lsCreds = this.getDesktopLsCredentials();
    if (lsCreds) {
      const origin = validateLoopbackOrigin(lsCreds.address);
      if (origin) {
        try {
          const fromLs = await this.fetchQuotaFromDesktopLs(origin, lsCreds.csrfToken);
          if (fromLs) {
            this.lsEndpointHealthy = true;
            this.lsEndpointFailureCount = 0;
            return fromLs;
          }
        } catch (err) {
          if (err && typeof err === "object" && "status" in err) {
            const st = Number((err as { status?: unknown }).status);
            if (st === 401 || st === 403) {
              this.invalidateDesktopLsCredentials();
            }
          }
        }
      }
    }
    return await this.fetchQuotaFromAgyCli();
  }

  private async fetchQuotaFromDesktopLs(origin: string, csrfToken: string): Promise<AccountQuotaSummary | null> {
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
    if (quotaRes.status === 401 || quotaRes.status === 403) {
      const err = new Error("LS unauthorized") as Error & { status?: number };
      err.status = quotaRes.status;
      throw err;
    }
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
            name?: unknown;
            email?: unknown;
            planStatus?: { planInfo?: { planName?: unknown } };
          };
        };
        const u = rawUser.userStatus;
        if (typeof u?.planStatus?.planInfo?.planName === "string" && u.planStatus.planInfo.planName.trim()) {
          planName = u.planStatus.planInfo.planName.trim().slice(0, 32);
        }
        if (typeof u?.name === "string" && u.name.trim()) {
          accountName = u.name.trim().slice(0, 64);
        }
        if (typeof u?.email === "string" && u.email.includes("@")) {
          maskedEmail = maskEmailAddress(u.email);
        }
      } catch {
        // Non-fatal: quota rings still work without account display metadata
      }
    }

    const parsed = parseQuotaSummaryPayload(rawQuota, "desktop_ls", {
      planName,
      accountName,
      maskedEmail
    });
    return parsed && parsed.groups.length > 0 ? parsed : null;
  }

  private async fetchQuotaFromAgyCli(): Promise<AccountQuotaSummary | null> {
    const bin = this.resolveAgyBinary();
    return await new Promise((resolve) => {
      execFile(
        bin,
        ["usage", "--json"],
        {
          timeout: 12_000,
          maxBuffer: 256 * 1024,
          shell: false,
          env: { ...process.env }
        },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          try {
            const json = JSON.parse(stdout) as Record<string, unknown>;
            const parsed = parseQuotaSummaryPayload(json, "agy_cli", {
              planName: this.cachedQuota?.planName,
              accountName: this.cachedQuota?.accountName,
              maskedEmail: this.cachedQuota?.maskedEmail
            });
            resolve(parsed && parsed.groups.length > 0 ? parsed : null);
          } catch {
            resolve(null);
          }
        }
      );
    });
  }

  private invalidateDesktopLsCredentials(): void {
    this.lsEndpointHealthy = false;
    this.lsEndpointFailureCount = 0;
    try {
      if (fs.existsSync(this.lsEndpointFilePath)) {
        fs.unlinkSync(this.lsEndpointFilePath);
      }
    } catch {
      // ignore
    }
  }

  private persistRelayStateSnapshot(): void {
    if (this.demoMode) return;
    try {
      fs.mkdirSync(this.bridgeDataDir, { recursive: true, mode: 0o700 });
      const locked = this.listDesktopLockedConversations(true).map((c) => c.conversationId);
      const activeRelays = this.listActiveDesktopRelays().map((r) => r.conversationId);
      const tmp = `${this.relayStateFilePath}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({
          updatedAtMs: Date.now(),
          pid: process.pid,
          desktopLockedIds: locked,
          activeRelayConvIds: activeRelays,
          lsEndpointReady: this.isDesktopLsEndpointReady()
        }),
        { mode: 0o600 }
      );
      fs.renameSync(tmp, this.relayStateFilePath);
    } catch {
      // ignore
    }
  }

  /**
   * Detects which Desktop Antigravity conversations are currently loaded in Desktop's in-memory
   * Language Server by checking open file descriptors on `~/.gemini/antigravity/presence/*.lock`.
   */
  public listDesktopLockedConversations(forceRefresh = false): Array<{
    conversationId: string;
    title: string;
    projectId: string;
    updatedAtMs: number;
  }> {
    if (this.demoMode) return [];
    const now = Date.now();
    if (!forceRefresh && (now - this.cachedLockedAtMs) < 900) {
      return this.cachedLockedConvs;
    }
    if (process.platform !== "darwin" && process.platform !== "linux") return [];
    const presenceDir = path.join(this.appDataDir, "presence");
    if (!fs.existsSync(presenceDir)) {
      this.cachedLockedConvs = [];
      this.cachedLockedAtMs = now;
      return [];
    }
    let lockFiles: string[] = [];
    try {
      lockFiles = fs.readdirSync(presenceDir)
        .filter((f) => f.endsWith(".lock"))
        .map((f) => path.join(presenceDir, f));
    } catch {
      return this.cachedLockedConvs;
    }
    if (lockFiles.length === 0) {
      this.cachedLockedConvs = [];
      this.cachedLockedAtMs = now;
      return [];
    }

    let out = "";
    try {
      out = execFileSync("lsof", ["-F", "cn", "--", ...lockFiles], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"]
      });
    } catch (err) {
      if (err && typeof err === "object" && "stdout" in err) {
        out = String((err as { stdout?: unknown }).stdout || "");
      } else {
        return this.cachedLockedConvs;
      }
    }

    const lockedIds = new Set<string>();
    let currentCmd = "";
    for (const line of out.split("\n")) {
      if (line.startsWith("c")) {
        currentCmd = line.slice(1).toLowerCase();
      } else if (line.startsWith("n") && currentCmd.includes("language")) {
        const filePath = line.slice(1).trim();
        const base = path.basename(filePath);
        if (base.endsWith(".lock")) {
          lockedIds.add(base.slice(0, -5));
        }
      }
    }

    const result: Array<{ conversationId: string; title: string; projectId: string; updatedAtMs: number }> = [];
    for (const cid of lockedIds) {
      const conv = this.store.getConversation(cid);
      result.push({
        conversationId: cid,
        title: conv?.title || "桌面会话",
        projectId: conv?.projectId || "",
        updatedAtMs: conv?.updatedAtMs || 0
      });
    }
    result.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    this.cachedLockedConvs = result;
    this.cachedLockedAtMs = now;
    return result;
  }

  public isLockedByDesktopLS(conversationId: string): boolean {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)) {
      return false;
    }
    return this.listDesktopLockedConversations(true).some((c) => c.conversationId === conversationId);
  }

  public hasActiveDesktopRelay(conversationId: string): boolean {
    const now = Date.now();
    for (const relay of this.desktopRelays.values()) {
      if (relay.conversationId === conversationId && relay.canSendMessage && (now - relay.lastSeenMs) < 25_000) {
        return true;
      }
    }
    return false;
  }

  public hasAnyActiveDesktopRelay(): boolean {
    const now = Date.now();
    for (const relay of this.desktopRelays.values()) {
      if (relay.canSendMessage && (now - relay.lastSeenMs) < 25_000) {
        return true;
      }
    }
    return false;
  }

  public listActiveDesktopRelays(): Array<{
    relayId: string;
    conversationId: string;
    title: string;
    connectedAtMs: number;
    lastSeenMs: number;
    relayedCount: number;
  }> {
    const now = Date.now();
    const list: Array<{
      relayId: string;
      conversationId: string;
      title: string;
      connectedAtMs: number;
      lastSeenMs: number;
      relayedCount: number;
    }> = [];
    for (const [id, relay] of this.desktopRelays.entries()) {
      if (now - relay.lastSeenMs > 30_000) {
        this.desktopRelays.delete(id);
        continue;
      }
      const conv = this.store.getConversation(relay.conversationId);
      list.push({
        relayId: relay.relayId,
        conversationId: relay.conversationId,
        title: conv?.title || "桌面会话",
        connectedAtMs: relay.connectedAtMs,
        lastSeenMs: relay.lastSeenMs,
        relayedCount: relay.relayedCount
      });
    }
    return list;
  }

  public async pullDesktopRelayCommand(params: {
    relayId: string;
    conversationId: string;
    canSendMessage: boolean;
  }): Promise<RelayCommandItem | null> {
    const now = Date.now();
    const existing = this.desktopRelays.get(params.relayId);
    const prevConvId = existing?.conversationId;
    if (existing?.waiter) {
      existing.waiter(null);
      existing.waiter = undefined;
    }
    const relay: DesktopRelayEntry = {
      relayId: params.relayId,
      conversationId: params.conversationId,
      canSendMessage: params.canSendMessage,
      connectedAtMs: existing?.connectedAtMs || now,
      lastSeenMs: now,
      relayedCount: existing?.relayedCount || 0,
      waiter: undefined
    };
    this.desktopRelays.set(params.relayId, relay);
    if (!existing || prevConvId !== params.conversationId) {
      this.store.notifyWorkspaceChanged();
    }
    if (params.conversationId) {
      this.ensureTranscriptWatcher(params.conversationId);
    }
    this.persistRelayStateSnapshot();

    if (params.canSendMessage) {
      // Priority 1: in-place prompt queued specifically for this conversation
      if (params.conversationId) {
        const queue = this.pendingRelayQueues.get(params.conversationId);
        if (queue && queue.length > 0) {
          const next = queue.shift()!;
          relay.relayedCount++;
          return next;
        }
      }
      // Priority 2: new desktop conversation launch request (`target: "new"`)
      if (this.pendingNewConvQueue.length > 0) {
        const next = this.pendingNewConvQueue.shift()!;
        relay.relayedCount++;
        return next;
      }
    }

    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (relay.waiter) relay.waiter = undefined;
        resolve(null);
      }, 10_000);
      relay.waiter = (cmd) => {
        clearTimeout(timer);
        relay.waiter = undefined;
        if (cmd) relay.relayedCount++;
        resolve(cmd);
      };
    });
  }

  public ackDesktopRelayCommand(params: {
    commandId: string;
    ok: boolean;
    error?: string;
    createdConversationId?: string;
  }): boolean {
    const pending = this.pendingRelayAcks.get(params.commandId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingRelayAcks.delete(params.commandId);
    pending.resolve({
      ok: params.ok,
      error: params.error,
      createdConversationId: params.createdConversationId
    });
    return true;
  }

  private enqueueHookMobilePrompt(conversationId: string, commandId: string, text: string): void {
    try {
      fs.mkdirSync(this.bridgeDataDir, { recursive: true, mode: 0o700 });
      let data: Record<string, Array<{ commandId: string; text: string; createdAtMs: number }>> = {};
      if (fs.existsSync(this.pendingPromptsFilePath)) {
        try {
          data = JSON.parse(fs.readFileSync(this.pendingPromptsFilePath, "utf8")) || {};
        } catch {
          data = {};
        }
      }
      const list = Array.isArray(data[conversationId]) ? data[conversationId] : [];
      list.push({ commandId, text, createdAtMs: Date.now() });
      data[conversationId] = list;
      const tmp = `${this.pendingPromptsFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.pendingPromptsFilePath);
    } catch {
      // ignore
    }
  }

  private removeHookMobilePrompt(conversationId: string, commandId: string): void {
    try {
      if (!fs.existsSync(this.pendingPromptsFilePath)) return;
      const data = JSON.parse(fs.readFileSync(this.pendingPromptsFilePath, "utf8")) as Record<
        string,
        Array<{ commandId: string; text: string; createdAtMs: number }>
      >;
      const list = Array.isArray(data[conversationId]) ? data[conversationId] : [];
      const next = list.filter((x) => x.commandId !== commandId);
      if (next.length > 0) data[conversationId] = next;
      else delete data[conversationId];
      const tmp = `${this.pendingPromptsFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.pendingPromptsFilePath);
    } catch {
      // ignore
    }
  }

  private clearHookMobilePrompts(conversationId: string): void {
    try {
      if (!fs.existsSync(this.pendingPromptsFilePath)) return;
      const data = JSON.parse(fs.readFileSync(this.pendingPromptsFilePath, "utf8")) as Record<string, unknown>;
      if (!(conversationId in data)) return;
      delete data[conversationId];
      const tmp = `${this.pendingPromptsFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.pendingPromptsFilePath);
    } catch {
      // ignore
    }
  }

  private writeCancelRequest(conversationId: string, reason: string): void {
    const now = Date.now();
    this.cancellingConvs.set(conversationId, now);
    try {
      fs.mkdirSync(this.bridgeDataDir, { recursive: true, mode: 0o700 });
      let data: Record<string, { requestedAtMs: number; reason: string }> = {};
      if (fs.existsSync(this.pendingCancelsFilePath)) {
        try {
          data = JSON.parse(fs.readFileSync(this.pendingCancelsFilePath, "utf8")) || {};
        } catch {
          data = {};
        }
      }
      data[conversationId] = { requestedAtMs: now, reason };
      const tmp = `${this.pendingCancelsFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.pendingCancelsFilePath);
    } catch {
      // ignore
    }
  }

  private clearCancelRequest(conversationId: string): void {
    this.cancellingConvs.delete(conversationId);
    try {
      if (!fs.existsSync(this.pendingCancelsFilePath)) return;
      const data = JSON.parse(fs.readFileSync(this.pendingCancelsFilePath, "utf8")) as Record<string, unknown>;
      if (!(conversationId in data)) return;
      delete data[conversationId];
      const tmp = `${this.pendingCancelsFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.pendingCancelsFilePath);
    } catch {
      // ignore
    }
  }

  private isCancelSuppressionActive(conversationId: string): boolean {
    const at = this.cancellingConvs.get(conversationId);
    if (!at) return false;
    if (Date.now() - at > 90_000) {
      this.clearCancelRequest(conversationId);
      return false;
    }
    return true;
  }

  /**
   * Resolves every orphaned `running` tool call for a conversation so neither Desktop nor Mobile
   * ever shows stuck spinning indicators after Stop, Cancel, or turn completion.
   */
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
          // ignore write error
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

  private formatAttachmentPathsHint(attachments: PersistedAttachment[]): string {
    const paths = attachments.map((a) => a.path).filter((p): p is string => Boolean(p));
    if (paths.length === 0) return "";
    return `\n\n[用户从手机端上传了 ${paths.length} 张图片，可使用 read_file 查看原图：\n${paths.map((p) => `- ${p}`).join("\n")}\n]`;
  }

  private async dispatchNewConversationViaAnyRelay(
    text: string,
    attachments: PersistedAttachment[] = []
  ): Promise<string | null> {
    if (!this.hasAnyActiveDesktopRelay()) return null;
    const commandId = `newconv_${crypto.randomBytes(6).toString("hex")}`;
    const cmd: RelayCommandItem = {
      commandId,
      conversationId: "",
      text,
      attachments: attachments.length > 0 ? attachments : undefined,
      target: "new",
      createdAtMs: Date.now()
    };

    const ackPromise = new Promise<{ ok: boolean; error?: string; createdConversationId?: string }>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRelayAcks.delete(commandId);
        resolve({ ok: false, error: "timeout" });
      }, 9_000);
      this.pendingRelayAcks.set(commandId, { resolve, timer });
    });

    let delivered = false;
    const now = Date.now();
    for (const relay of this.desktopRelays.values()) {
      if (relay.canSendMessage && (now - relay.lastSeenMs) < 25_000 && relay.waiter) {
        relay.waiter(cmd);
        delivered = true;
        break;
      }
    }
    if (!delivered) {
      this.pendingNewConvQueue.push(cmd);
    }

    const ack = await ackPromise;
    if (ack.ok && ack.createdConversationId) {
      return ack.createdConversationId;
    }
    return null;
  }

  private async dispatchViaDesktopMcpRelay(
    conv: Conversation,
    turnId: string,
    text: string,
    references: ContextReference[],
    attachments: PersistedAttachment[] = [],
    opts: { timeoutMs?: number; suppressFailureNotice?: boolean } = {}
  ): Promise<{ ok: boolean; error?: string }> {
    const refPrefix = references.length > 0
      ? `参考上下文：\n${references.map((r) => `- ${r.displayLabel} (${r.value})`).join("\n")}\n\n`
      : "";
    const fullText = `${refPrefix}${text}`;
    const commandId = `rcmd_${crypto.randomBytes(6).toString("hex")}`;
    const cmd: RelayCommandItem = {
      commandId,
      conversationId: conv.id,
      text: fullText,
      attachments: attachments.length > 0 ? attachments : undefined,
      target: "current",
      createdAtMs: Date.now()
    };

    const timeoutMs = opts.timeoutMs ?? 9_000;
    const ackPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRelayAcks.delete(commandId);
        resolve({ ok: false, error: "桌面端同步通道响应超时，正在回退检测状态" });
      }, timeoutMs);
      this.pendingRelayAcks.set(commandId, { resolve, timer });
    });

    let deliveredImmediately = false;
    const now = Date.now();
    for (const relay of this.desktopRelays.values()) {
      if (relay.conversationId === conv.id && relay.canSendMessage && (now - relay.lastSeenMs) < 25_000 && relay.waiter) {
        relay.waiter(cmd);
        deliveredImmediately = true;
        break;
      }
    }
    if (!deliveredImmediately) {
      const queue = this.pendingRelayQueues.get(conv.id) || [];
      queue.push(cmd);
      this.pendingRelayQueues.set(conv.id, queue);
    }

    this.ensureTranscriptWatcher(conv.id);

    const ack = await ackPromise;
    this.activeAbortControllers.delete(conv.id);

    if (!ack.ok) {
      this.invalidateDesktopRelaysForConversation(conv.id);
      if (!opts.suppressFailureNotice) {
        this.store.appendEvent(conv.id, turnId, {
          type: "syncNotice",
          kind: "desktop_locked_needs_handoff",
          title: "桌面接力通道暂未响应",
          message: ack.error || "可一键创建同项目接力会话继续执行，或在桌面端该窗口继续对话。",
          pendingPrompt: text,
          conversationId: conv.id
        });
        this.store.appendEvent(conv.id, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_IDLE",
          focus: "等待同步恢复"
        });
      }
      return ack;
    }

    this.focusTextByConv.set(conv.id, "桌面端 Antigravity 实时执行中...");
    this.store.appendEvent(conv.id, turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: "桌面端 Antigravity 实时执行中..."
    });
    return ack;
  }

  /**
   * Tier 2: Injects a mobile prompt into an actively RUNNING desktop conversation via official
   * `PostInvocation` / `Stop` hook queue (`pending-mobile-prompts.json`) — zero clicks, zero aux_pane required!
   */
  private async dispatchViaRunningHookQueue(
    conv: Conversation,
    turnId: string,
    text: string,
    references: ContextReference[],
    attachments: PersistedAttachment[] = [],
    model?: string,
    effort?: string
  ): Promise<void> {
    const refPrefix = references.length > 0
      ? `参考上下文：\n${references.map((r) => `- ${r.displayLabel} (${r.value})`).join("\n")}\n\n`
      : "";
    const fullText = `${refPrefix}${text}${this.formatAttachmentPathsHint(attachments)}`;
    const commandId = `hcmd_${crypto.randomBytes(6).toString("hex")}`;

    this.enqueueHookMobilePrompt(conv.id, commandId, fullText);
    this.ensureTranscriptWatcher(conv.id);

    this.focusTextByConv.set(conv.id, "已排入桌面当前轮，等待当前步骤结束自动接续...");
    this.store.appendEvent(conv.id, turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: "已排入桌面当前轮，正在接续执行..."
    });

    const ack = await new Promise<{ ok: boolean }>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRelayAcks.delete(commandId);
        resolve({ ok: false });
      }, 25_000);
      this.pendingRelayAcks.set(commandId, {
        resolve: (res) => resolve({ ok: res.ok }),
        timer
      });
    });

    this.activeAbortControllers.delete(conv.id);
    if (!ack.ok) {
      this.removeHookMobilePrompt(conv.id, commandId);
      // If a relay mounted in the meantime, hand off to Tier 1 immediately!
      if (this.hasActiveDesktopRelay(conv.id)) {
        const relayRes = await this.dispatchViaDesktopMcpRelay(conv, turnId, text, references, attachments, {
          timeoutMs: 4_000,
          suppressFailureNotice: true
        });
        if (relayRes.ok) return;
      }
      // If Desktop LS is available, automatically hand off to a native Desktop synced conversation
      if (this.isDesktopAntigravityRunning() && (this.getDesktopLsCredentials() || this.hasAnyActiveDesktopRelay())) {
        try {
          const handoff = await this.handoffLockedConversation({
            sourceConversationId: conv.id,
            pendingPrompt: text,
            model,
            effort,
            references,
            attachments
          });
          this.store.appendEvent(conv.id, turnId, {
            type: "syncNotice",
            kind: "info",
            title: "已自动同步至桌面端续聊",
            message: `原轮已结束，已自动携带上下文在桌面端新会话「${handoff.conversation.title}」继续执行。`,
            conversationId: handoff.conversation.id
          });
          this.store.appendEvent(conv.id, turnId, {
            type: "runStateChanged",
            state: "RUN_STATE_IDLE",
            focus: "已转桌面续聊"
          });
          return;
        } catch {
          // Fall through to notice below
        }
      }
      this.store.appendEvent(conv.id, turnId, {
        type: "syncNotice",
        kind: "desktop_locked_needs_handoff",
        title: "桌面会话暂未接续此消息",
        message: "你可以一键无缝接力到同项目同步新会话立即执行，或在桌面端继续对话。",
        pendingPrompt: text,
        conversationId: conv.id
      });
      this.store.appendEvent(conv.id, turnId, {
        type: "runStateChanged",
        state: "RUN_STATE_IDLE",
        focus: "等待接力"
      });
    }
  }

  /**
   * Builds a high-fidelity, coalesced turn summary from the source conversation's full history
   * (merging streaming `textDelta` chunks into complete turns and capturing touched files + transcript path)
   * so Desktop Antigravity resumes with full context and zero mental burden.
   */
  private buildHandoffPromptPayload(params: {
    sourceConv: Conversation | null;
    sourceConversationId: string;
    pendingPrompt: string;
    references?: ContextReference[];
  }): { fullPrompt: string; cleanDisplayPrompt: string; cleanSourceTitle: string } {
    this.syncTranscriptForConversation(params.sourceConversationId);
    const cleanSourceTitle = stripHandoffTitlePrefix(params.sourceConv?.title || params.sourceConversationId.slice(0, 8));
    const refs = params.references || [];
    const refPrefix = refs.length > 0
      ? `参考上下文：\n${refs.map((r) => `- ${r.displayLabel} (${r.value})`).join("\n")}\n\n`
      : "";
    const userInstruction = params.pendingPrompt.trim();
    const cleanDisplayPrompt = `${refPrefix}${userInstruction}`.trim();

    const allEvents = this.store.getEventsAfter(params.sourceConversationId, 0, 0);
    const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
    const touchedFiles = new Set<string>();

    for (const e of allEvents) {
      if (e.payload.type === "userMessage") {
        const t = extractDisplayUserPrompt(e.payload.text).trim();
        if (!t) continue;
        turns.push({ role: "user", text: t });
      } else if (e.payload.type === "textDelta") {
        const d = e.payload.delta;
        if (!d) continue;
        const last = turns[turns.length - 1];
        if (last && last.role === "assistant") {
          last.text += d;
        } else {
          turns.push({ role: "assistant", text: d });
        }
      } else if (e.payload.type === "toolCall") {
        const toolName = e.payload.toolCall.toolName;
        if (toolName === "edit_file" || toolName === "write_file" || toolName === "read_file") {
          const summary = e.payload.toolCall.summary.trim();
          if (summary && summary.length <= 120) {
            touchedFiles.add(summary);
          }
        }
      }
    }

    const recentTurns = turns.slice(-6).map((t, idx, arr) => {
      const isLastAssistant = t.role === "assistant" && idx === arr.length - 1;
      const limit = isLastAssistant ? 900 : (t.role === "user" ? 320 : 480);
      const compact = t.text.replace(/\s+\n/g, "\n").trim();
      const body = compact.length > limit ? `${compact.slice(0, limit)}…` : compact;
      return `${t.role === "user" ? "用户" : "助手"}：${body}`;
    });

    const transcriptPath = path.join(
      this.appDataDir,
      "brain",
      params.sourceConversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
    const hasTranscriptOnDisk = !this.demoMode && fs.existsSync(transcriptPath);

    const headerLines: string[] = [
      `[Agy Go 自动续聊上下文 · 接力自「${cleanSourceTitle}」(${params.sourceConversationId})]`
    ];
    if (touchedFiles.size > 0) {
      headerLines.push(`近期涉及文件：${Array.from(touchedFiles).slice(-8).join("、")}`);
    }
    if (hasTranscriptOnDisk) {
      headerLines.push(`完整历史记录路径（如需更多细节可直接 read_file）：${transcriptPath}`);
    }
    if (recentTurns.length > 0) {
      headerLines.push(`最近对话上下文：\n${recentTurns.join("\n\n")}`);
    }

    const fullPrompt = recentTurns.length > 0 || hasTranscriptOnDisk
      ? `${headerLines.join("\n")}\n\n[用户最新指令]\n${cleanDisplayPrompt || "请查看我上传的图片并继续处理。"}`
      : (cleanDisplayPrompt || "请查看我上传的图片并继续处理。");

    return { fullPrompt, cleanDisplayPrompt, cleanSourceTitle };
  }

  /**
   * Seamless Handoff to Native Desktop Sync:
   * creates a native desktop-synced conversation inside the running Desktop Language Server
   * in the exact same project folder carrying coalesced recent context, references, and image attachments,
   * so Desktop & Mobile stay 100% live-synchronized with ZERO split-brain and ZERO user friction.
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
    const src = this.store.getConversation(params.sourceConversationId);
    const projectId = src?.projectId || this.store.listProjects()[0]?.id || "outside-of-project";
    const model = params.model || src?.model || this.store.getHostSettings().defaultModel;
    const effort = params.effort || src?.effort || this.store.getHostSettings().defaultEffort;

    const { fullPrompt, cleanDisplayPrompt, cleanSourceTitle } = this.buildHandoffPromptPayload({
      sourceConv: src,
      sourceConversationId: params.sourceConversationId,
      pendingPrompt: params.pendingPrompt,
      references: params.references
    });

    const baseTitle = formatCleanHandoffTitle(src?.title, params.pendingPrompt);
    const created = await this.createDesktopSyncedConversation({
      projectId,
      title: baseTitle,
      model,
      effort,
      initialPrompt: fullPrompt,
      displayPrompt: cleanDisplayPrompt || params.pendingPrompt,
      clientMsgId: params.clientMsgId,
      references: params.references,
      attachments: params.attachments,
      handoffNotice: {
        sourceConversationId: params.sourceConversationId,
        sourceTitle: cleanSourceTitle
      },
      allowOfflineAcpFallback: false
    });
    return { conversation: created };
  }

  public registerLiveStream(conversationId: string): void {
    const nextCount = (this.liveStreamRefCount.get(conversationId) || 0) + 1;
    this.liveStreamRefCount.set(conversationId, nextCount);
    this.ensureTranscriptWatcher(conversationId);
    if (!this.liveStreamTimers.has(conversationId)) {
      // Safety fallback poll alongside fs.watch in case macOS FSEvents coalesces rapid writes
      const timer = setInterval(() => {
        if (this.activeCliRelayConvs.has(conversationId)) return;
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
      // Keep fs.watch active if Desktop still holds a lock on this conversation
      if (!this.isLockedByDesktopLS(conversationId)) {
        this.stopTranscriptWatcher(conversationId);
      }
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
        if (this.activeCliRelayConvs.has(conversationId)) return;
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
      // Directory may not exist yet; periodic mirror will retry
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

  private startHookEventsWatcher(): void {
    if (this.demoMode) return;
    try {
      fs.mkdirSync(this.bridgeDataDir, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(this.hookEventsFilePath)) {
        fs.writeFileSync(this.hookEventsFilePath, "", { mode: 0o600 });
      }
      // Start tailing from current EOF so stale pre-boot hook entries aren't replayed
      const stat = fs.statSync(this.hookEventsFilePath);
      this.hookEventsOffset = stat.size;

      this.hookEventsWatcher = fs.watch(this.bridgeDataDir, (_evt, filename) => {
        if (!filename || filename === path.basename(this.hookEventsFilePath)) {
          this.drainHookEventsFile();
        }
      });
      this.hookEventsWatcher.on("error", () => {
        // Fallback poll continues
      });
    } catch {
      // ignore
    }

    this.hookEventsPollTimer = setInterval(() => {
      this.drainHookEventsFile();
    }, 350);
  }

  private drainHookEventsFile(): void {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.hookEventsFilePath);
    } catch {
      return;
    }
    if (stat.size < this.hookEventsOffset) {
      this.hookEventsOffset = 0;
      this.hookEventsRemainder = "";
    }
    if (stat.size === this.hookEventsOffset) return;

    const delta = stat.size - this.hookEventsOffset;
    if (delta <= 0) return;

    let chunk = "";
    try {
      const fd = fs.openSync(this.hookEventsFilePath, "r");
      try {
        const buf = Buffer.allocUnsafe(delta);
        const bytesRead = fs.readSync(fd, buf, 0, delta, this.hookEventsOffset);
        this.hookEventsOffset += bytesRead;
        chunk = this.hookEventsRemainder + buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }

    const endsWithNl = chunk.endsWith("\n");
    const lines = chunk.split("\n");
    this.hookEventsRemainder = endsWithNl ? "" : (lines.pop() || "");

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const evt = JSON.parse(trimmed) as Record<string, unknown>;
        this.processHookEvent(evt);
      } catch {
        // ignore malformed line
      }
    }
  }

  private processHookEvent(evt: Record<string, unknown>): void {
    const eventType = String(evt.event || "");
    const convId = String(evt.conversationId || "").trim();
    if (!convId) return;

    const now = Date.now();
    this.lastHookActivityByConv.set(convId, now);
    this.ensureTranscriptWatcher(convId);

    // Make sure conversation exists in store immediately
    if (!this.store.getConversation(convId)) {
      this.syncDesktopState().catch(() => {});
    }

    if (eventType === "SessionStart") {
      this.syncDesktopState().catch(() => {});
      this.store.notifyWorkspaceChanged();
      return;
    }

    if (eventType === "cancel_enforced") {
      this.settleRunningTools(convId, "rejected", "已从手机端终止");
      this.focusTextByConv.set(convId, "已中止");
      return;
    }

    if (eventType === "PreInvocation") {
      const invNum = Number(evt.invocationNum || 0);
      const rawUserInput = extractUserRequestText(String(evt.lastUserInput || ""));
      const userInput = extractDisplayUserPrompt(rawUserInput);
      if (this.isCancelSuppressionActive(convId)) {
        const cancelAt = this.cancellingConvs.get(convId) || 0;
        // Brand-new desktop turn started after prior cancel -> clear stale suppression and resume normally
        if (invNum === 0 && userInput && (now - cancelAt) > 1200) {
          this.clearCancelRequest(convId);
        } else {
          return;
        }
      }
      if (invNum === 0 && (userInput || rawUserInput)) {
        const matchedMobile =
          (rawUserInput && this.consumeRecentMobilePrompt(convId, rawUserInput)) ||
          (userInput && this.consumeRecentMobilePrompt(convId, userInput));
        if (!matchedMobile && userInput && !this.hasRecentHookUserMsg(convId, userInput)) {
          this.recordRecentHookUserMsg(convId, userInput);
          this.store.appendEvent(convId, `hook_user_${now}`, {
            type: "userMessage",
            clientMsgId: `desktop_hook_${convId}_${now}`,
            text: userInput,
            references: []
          });
        }
        const focus = "桌面端正在思考...";
        this.focusTextByConv.set(convId, focus);
        this.store.appendEvent(convId, `hook_inv_${now}`, {
          type: "runStateChanged",
          state: "RUN_STATE_RUNNING",
          focus
        });
      }
      this.syncTranscriptForConversation(convId);
      return;
    }

    if (eventType === "PreToolUse") {
      if (this.isCancelSuppressionActive(convId)) {
        return;
      }
      const tc = evt.toolCall as { id?: string; name?: string; args?: Record<string, unknown> } | undefined;
      const stepIdx = typeof evt.stepIdx === "number" ? evt.stepIdx : -1;
      if (!tc || !tc.name) return;
      const toolName = String(tc.name);
      const args = tc.args || {};

      if (toolName === "update_focus") {
        const focus = cleanArgString(args.focus);
        if (focus) {
          this.focusTextByConv.set(convId, focus);
          this.store.appendEvent(convId, `focus_${stepIdx}_${now}`, {
            type: "runStateChanged",
            state: "RUN_STATE_RUNNING",
            focus
          });
        }
        return;
      }

      if (toolName === "update_steps") {
        const parsedSteps = parseUpdateStepsArgs(args);
        if (parsedSteps.length > 0) {
          this.store.appendEvent(convId, `steps_${stepIdx >= 0 ? stepIdx : now}`, {
            type: "stepsUpdated",
            steps: parsedSteps
          });
        }
        return;
      }

      if (isInternalHiddenTool(toolName, args)) return;

      const summary = summarizeToolArgs(toolName, args);
      const focus = `执行 ${toolName}: ${summary.slice(0, 48)}`;
      this.focusTextByConv.set(convId, focus);
      this.store.appendEvent(convId, `hook_focus_${stepIdx}_${now}`, {
        type: "runStateChanged",
        state: "RUN_STATE_RUNNING",
        focus
      });
      if (stepIdx >= 0) {
        this.store.appendEvent(convId, `step_${Math.max(0, stepIdx - 1)}`, {
          type: "toolCall",
          toolCall: {
            callId: `step_tool_${stepIdx}`,
            toolName,
            category: inferToolCategory(toolName),
            summary,
            argumentsJson: sanitizeToolArgsJson(args),
            outputPreview: "",
            status: "running",
            durationMs: 0,
            stepIndex: stepIdx
          }
        });
      }
      return;
    }

    if (eventType === "PostToolUse") {
      // Immediately pull transcript to populate full tool output, exit code & duration
      setTimeout(() => {
        if (!this.activeCliRelayConvs.has(convId)) {
          this.syncTranscriptForConversation(convId);
        }
      }, 40);
      return;
    }

    if (eventType === "PostInvocation") {
      setTimeout(() => {
        if (!this.activeCliRelayConvs.has(convId)) {
          this.syncTranscriptForConversation(convId);
        }
      }, 40);
      return;
    }

    if (eventType === "mobile_prompt_injected") {
      if (this.isCancelSuppressionActive(convId)) {
        return;
      }
      const commandId = String(evt.commandId || "");
      if (commandId) {
        this.ackDesktopRelayCommand({ commandId, ok: true });
      }
      this.focusTextByConv.set(convId, "桌面端已接续处理手机消息...");
      this.store.appendEvent(convId, `hook_inject_${now}`, {
        type: "runStateChanged",
        state: "RUN_STATE_RUNNING",
        focus: "桌面端已接续处理手机消息..."
      });
      return;
    }

    if (eventType === "Stop") {
      const errMsg = String(evt.error || "").trim();
      const termReason = String(evt.terminationReason || "");
      const wasCanceled =
        termReason === "USER_CANCELED" ||
        termReason === "TERMINAL_CUSTOM_HOOK" ||
        this.isCancelSuppressionActive(convId);
      setTimeout(() => {
        if (!this.activeCliRelayConvs.has(convId)) {
          this.syncTranscriptForConversation(convId);
        }
        this.settleRunningTools(
          convId,
          wasCanceled ? "rejected" : "succeeded",
          wasCanceled ? "任务已中止" : undefined
        );
        this.clearCancelRequest(convId);
        const nextState: RunState = termReason === "ERROR" && errMsg ? "RUN_STATE_ERROR" : "RUN_STATE_IDLE";
        const focus = nextState === "RUN_STATE_ERROR" ? "执行出错" : (wasCanceled ? "已中止" : "就绪");
        this.focusTextByConv.set(convId, focus);
        this.store.appendEvent(convId, `hook_stop_${Date.now()}`, {
          type: "runStateChanged",
          state: nextState,
          focus,
          errorMessage: nextState === "RUN_STATE_ERROR" ? errMsg : undefined
        });
      }, 120);
    }
  }

  private startAppDataWatcher(): void {
    if (this.demoMode || !fs.existsSync(this.appDataDir)) return;
    try {
      this.appDataWatcher = fs.watch(this.appDataDir, (_event, filename) => {
        if (filename && !filename.startsWith("conversation_summaries") && filename !== "presence") return;
        if (this.appDataDebounce) return;
        this.appDataDebounce = setTimeout(() => {
          this.appDataDebounce = null;
          this.syncDesktopState().catch(() => {});
        }, 180);
      });
      this.appDataWatcher.on("error", () => {
        // Periodic timer still runs
      });
    } catch {
      // ignore
    }
  }

  public startDesktopMirror(): void {
    this.startHookEventsWatcher();
    this.startAppDataWatcher();
    this.syncDesktopState().catch(() => {});
    this.mirrorTimer = setInterval(() => {
      this.syncDesktopState().catch(() => {});
    }, 1500);
  }

  public stop(): void {
    if (this.mirrorTimer) clearInterval(this.mirrorTimer);
    if (this.hookEventsPollTimer) clearInterval(this.hookEventsPollTimer);
    if (this.appDataDebounce) clearTimeout(this.appDataDebounce);
    try { this.hookEventsWatcher?.close(); } catch { /* ignore */ }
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
    for (const handle of this.activeAcpHandles.values()) {
      try { handle.cancel(); } catch { /* ignore */ }
    }
    this.activeAcpHandles.clear();
    for (const abort of this.activeAbortControllers.values()) abort.abort();
    this.activeAbortControllers.clear();
    for (const proc of this.activeChildProcs.values()) {
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    this.activeChildProcs.clear();
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    for (const pending of this.pendingRelayAcks.values()) {
      clearTimeout(pending.timer);
      try { pending.resolve({ ok: false, error: "stopped" }); } catch { /* ignore */ }
    }
    this.pendingRelayAcks.clear();
  }

  public async syncDesktopState(): Promise<void> {
    if (this.demoMode) return;

    // 1. Sync all real desktop project folders + conversations from conversation_summaries.db
    const dbRows = this.workspace.syncDesktopProjectsFromDb();
    const activeWatchCandidates = new Set<string>();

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
      const cancelSuppressed = this.isCancelSuppressionActive(row.conversationId);
      const rawRunState: RunState = isLocallyStreaming ? (existing?.runState || "RUN_STATE_RUNNING") : dbRunState;
      const runState: RunState = cancelSuppressed && rawRunState !== "RUN_STATE_IDLE" ? "RUN_STATE_IDLE" : rawRunState;
      const prevState = existing?.runState;

      if (cancelSuppressed && rawRunState === "RUN_STATE_IDLE") {
        // Desktop fully stopped after cancel -> clear suppression cleanly
        this.clearCancelRequest(row.conversationId);
        this.syncTranscriptForConversation(row.conversationId);
        this.settleRunningTools(row.conversationId, "rejected", "任务已中止");
      }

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

      if (runState === "RUN_STATE_RUNNING") {
        activeWatchCandidates.add(row.conversationId);
      }

      if (!isLocallyStreaming && !cancelSuppressed && prevState && prevState !== runState &&
          (this.transcriptFileCursors.has(row.conversationId) || this.liveStreamRefCount.has(row.conversationId))) {
        this.syncTranscriptForConversation(row.conversationId);
        if (runState === "RUN_STATE_IDLE") {
          const aborted = prevState === "RUN_STATE_CANCELLING";
          this.settleRunningTools(row.conversationId, aborted ? "rejected" : "succeeded", aborted ? "任务已中止" : undefined);
        }
        const focus = runState === "RUN_STATE_RUNNING"
          ? (this.focusTextByConv.get(row.conversationId) || "桌面端正在执行...")
          : (prevState === "RUN_STATE_CANCELLING" ? "已中止" : "就绪");
        this.focusTextByConv.set(row.conversationId, focus);
        this.store.appendEvent(row.conversationId, `desktop_state_${Date.now()}`, {
          type: "runStateChanged",
          state: runState,
          focus
        });
      }
    }

    // 2. Overlay live state (title/pinned/starred/archived/runState) from running ConversationService if available
    const lsCreds = this.getDesktopLsCredentials();
    if (!lsCreds) {
      this.lsEndpointHealthy = false;
    } else {
      try {
        const res = await fetch(`http://${lsCreds.address}/product.v1.ConversationService/ListConversations`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": lsCreds.csrfToken
          },
          body: JSON.stringify({ pageSize: 100, includeArchived: true }),
          signal: AbortSignal.timeout(1800)
        });
        if (res.ok) {
          this.lsEndpointHealthy = true;
          this.lsEndpointFailureCount = 0;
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
            const lsProjId = item.metadata?.projectId || "";
            if (lsProjId === "default-cli-project" && !existing) {
              // Skip orphaned legacy CLI-only sessions not mapped to any desktop project folder
              continue;
            }
            const rawProjId =
              (lsProjId && lsProjId !== "default-cli-project")
                ? lsProjId
                : (existing?.projectId && existing.projectId !== "default-cli-project" ? existing.projectId : "");
            if (!rawProjId || rawProjId === "default-cli-project") {
              continue;
            }
            if (!this.store.getProject(rawProjId)) {
              this.workspace.registerWorkspace(
                "",
                rawProjId,
                rawProjId === "outside-of-project" ? "Scratchpad · 自由对话" : `Project ${rawProjId.slice(0, 6)}`
              );
            }
            const isLocallyStreaming = this.activeCliRelayConvs.has(item.id);
            const cancelSuppressed = this.isCancelSuppressionActive(item.id);
            const lsRunState = mapLsRunState(item.state?.runState);
            const rawNextState: RunState = isLocallyStreaming ? (existing?.runState || "RUN_STATE_RUNNING") : lsRunState;
            const nextState: RunState = cancelSuppressed && rawNextState !== "RUN_STATE_IDLE" ? "RUN_STATE_IDLE" : rawNextState;
            const prevState = existing?.runState;
            if (cancelSuppressed && rawNextState === "RUN_STATE_IDLE") {
              this.clearCancelRequest(item.id);
              this.syncTranscriptForConversation(item.id);
              this.settleRunningTools(item.id, "rejected", "任务已中止");
            }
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
            if (nextState === "RUN_STATE_RUNNING") {
              activeWatchCandidates.add(item.id);
            }
            if (!isLocallyStreaming && !cancelSuppressed && prevState && prevState !== nextState && this.transcriptFileCursors.has(item.id)) {
              this.syncTranscriptForConversation(item.id);
              if (nextState === "RUN_STATE_IDLE") {
                const aborted = prevState === "RUN_STATE_CANCELLING";
                this.settleRunningTools(item.id, aborted ? "rejected" : "succeeded", aborted ? "任务已中止" : undefined);
              }
              this.store.appendEvent(item.id, `ls_state_${Date.now()}`, {
                type: "runStateChanged",
                state: nextState,
                focus: nextState === "RUN_STATE_RUNNING" ? "桌面端正在运行..." : (prevState === "RUN_STATE_CANCELLING" ? "已中止" : "就绪")
              });
            }
          }
        } else if (res.status === 401 || res.status === 403) {
          // Antigravity Desktop restarted with a fresh CSRF token -> clear stale endpoint so hooks re-register it
          this.invalidateDesktopLsCredentials();
        }
      } catch {
        this.lsEndpointFailureCount++;
        if (this.lsEndpointFailureCount >= 3) {
          this.invalidateDesktopLsCredentials();
        } else {
          this.lsEndpointHealthy = false;
        }
      }
    }

    // 3. Proactively sync & fs.watch EVERY desktop-locked, running, or mobile-viewed conversation!
    //    (Fixes the critical bug where newly created desktop sessions had 0 events until manually opened.)
    const lockedConvs = this.listDesktopLockedConversations(true);
    for (const l of lockedConvs) {
      activeWatchCandidates.add(l.conversationId);
    }
    for (const cid of this.liveStreamRefCount.keys()) {
      activeWatchCandidates.add(cid);
    }
    for (const cid of this.transcriptFileCursors.keys()) {
      activeWatchCandidates.add(cid);
    }

    for (const convId of activeWatchCandidates) {
      if (this.activeCliRelayConvs.has(convId)) continue;
      this.ensureTranscriptWatcher(convId);
      this.syncTranscriptForConversation(convId);
    }

    // 4. Refresh local relay-state snapshot so Antigravity hooks check status in <2ms
    this.persistRelayStateSnapshot();
  }

  /**
   * High-fidelity v2 Desktop Transcript Synchronizer:
   * - Preserves chronological segments (`step_${stepIdx}` per PLANNER_RESPONSE).
   * - Pairs `PLANNER_RESPONSE.tool_calls` with following `GENERIC` steps for real output, duration & exitCode.
   * - Extracts `update_focus` -> live focus pulse, `update_steps` -> native Checklist, hides internal relay calls.
   * - Parses `ERROR_MESSAGE` into visible error notices.
   * - Auto-upgrades legacy v1 mirrored conversations cleanly to v2 on first load.
   */
  public syncTranscriptForConversation(conversationId: string): void {
    if (this.activeCliRelayConvs.has(conversationId)) return;
    const transcriptPath = path.join(this.appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
    let stat: fs.Stats;
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      return;
    }

    // Late-attach fs.watch once Desktop creates `.system_generated/logs/transcript.jsonl` for brand-new sessions
    if (!this.transcriptWatchers.has(conversationId) &&
        (this.liveStreamRefCount.has(conversationId) || this.store.getConversation(conversationId)?.runState === "RUN_STATE_RUNNING")) {
      this.ensureTranscriptWatcher(conversationId);
    }

    // Auto-upgrade legacy v1 mirrored events to v2 rich timeline once (only when real transcript exists)
    const persistedCursor = this.store.getTranscriptCursor(conversationId);
    const existingCount = this.store.getEventCount(conversationId);
    const convRecord = this.store.getConversation(conversationId);
    if (
      existingCount > 0 &&
      (!persistedCursor || persistedCursor.schemaVersion < TRANSCRIPT_SCHEMA_VERSION) &&
      (!convRecord || convRecord.source === "desktop_mirror" || convRecord.source === "conversation_service")
    ) {
      this.transcriptFileCursors.delete(conversationId);
      this.seenTranscriptKeys.delete(conversationId);
      this.pendingToolsByConv.delete(conversationId);
      this.store.resetConversationEvents(conversationId, "schema_upgrade_v2");
    }

    let memCursor = this.transcriptFileCursors.get(conversationId);
    if (!memCursor && persistedCursor && persistedCursor.schemaVersion === TRANSCRIPT_SCHEMA_VERSION) {
      // Restore cursor across bridge restarts without duplicating events!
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

    // O(1) fast-path when file unchanged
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
        // Include status in key so a GENERIC step transitioning RUNNING -> DONE is NOT dropped!
        const uniqueLineKey = `${stepIdx}:${type}:${statusRaw}:${createdAt}`;

        if (seenKeys.has(uniqueLineKey)) continue;
        seenKeys.add(uniqueLineKey);
        if (seenKeys.size > 6000) {
          // Prune oldest half to bound memory on ultra-long sessions
          const keep = Array.from(seenKeys).slice(-3000);
          seenKeys.clear();
          for (const k of keep) seenKeys.add(k);
        }

        if (type === "USER_INPUT") {
          if (isIncrementalTail) {
            this.settleRunningTools(conversationId, "succeeded");
            this.clearCancelRequest(conversationId);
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
            const matchedHook = Boolean(
              !matchedMobile &&
              ((rawUserText && this.consumeRecentHookUserMsg(conversationId, rawUserText)) ||
               (cleanText && this.consumeRecentHookUserMsg(conversationId, cleanText)))
            );
            // If this came from Desktop hook 100ms earlier without images, re-emit with `attachments`
            // so Mobile merges desktop-uploaded images into the same user bubble in-place.
            // If it came from Mobile (`matchedMobile`), Mobile already emitted text + attachments!
            const shouldEmit = !matchedMobile && (!matchedHook || mediaAttachments.length > 0);
            if (shouldEmit) {
              this.store.appendEvent(conversationId, `step_${stepIdx}`, {
                type: "userMessage",
                clientMsgId: `desktop_step_${conversationId}_${stepIdx}`,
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
          const cancelSuppressed = this.isCancelSuppressionActive(conversationId);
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
              : `desktop_${stepIdx}_${ti}`;

            if (toolName === "update_focus") {
              const focus = cleanArgString(args.focus);
              if (focus) {
                this.focusTextByConv.set(conversationId, focus);
                if (isIncrementalTail && !cancelSuppressed) {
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

            if (isIncrementalTail && !cancelSuppressed) {
              const focus = `执行 ${toolName}: ${summary.slice(0, 48)}`;
              this.focusTextByConv.set(conversationId, focus);
              this.store.appendEvent(conversationId, turnId, {
                type: "runStateChanged",
                state: "RUN_STATE_RUNNING",
                focus
              });
            }

            if (!cancelSuppressed || !isIncrementalTail) {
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
          }

          lastStepIndex = Math.max(lastStepIndex, stepIdx);
          continue;
        }

        if (type === "GENERIC") {
          // Exact O(1) lookup by step_index — never FIFO-shift so background RUNNING tasks NEVER shift/poison later tools!
          let matched = stepIdx >= 0 ? pendingTools.get(stepIdx) : undefined;
          // Cross-restart resilience: recover toolCall metadata from SQLite via deterministic `step_tool_${stepIdx}`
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
            const cancelSuppressed = this.isCancelSuppressionActive(conversationId);
            const isBackgroundHandOff =
              statusRaw === "RUNNING" &&
              (rawContent.includes("running as a background task") || rawContent.includes("Tool is running in the background"));
            const mappedStatus: "running" | "succeeded" | "failed" | "rejected" =
              cancelSuppressed && statusRaw === "RUNNING" ? "rejected" :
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
          const errText = String(obj.error || obj.content || "桌面端模型请求异常").trim();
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

  /**
  /**
   * Creates a real Antigravity conversation inside `~/.gemini/antigravity` so Desktop & Mobile
   * always share one single UUID:
   *   1) Official `ConversationService.CreateConversation` (if LS credentials available; retried once on transient error)
   *   2) Active MCP App Relay `target: "new"` (if initialPrompt provided & a desktop relay is alive!)
   *   3) Native `agy acp --app-data-dir antigravity` `session/new` ONLY when Desktop Antigravity is NOT running
   *      (prevents split-brain writes when Desktop's main Language Server is alive).
   */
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
    handoffNotice?: { sourceConversationId: string; sourceTitle: string };
    allowOfflineAcpFallback?: boolean;
  }): Promise<Conversation> {
    const lsCreds = this.getDesktopLsCredentials();
    const now = Date.now();
    const project = this.store.getProject(params.projectId);
    const cwd = project?.rootPath && fs.existsSync(project.rootPath) ? project.rootPath : process.cwd();
    const incomingAttachments = params.attachments || [];
    const cleanInitialPrompt = (params.initialPrompt || "").trim();
    const cleanDisplayPrompt = (params.displayPrompt !== undefined ? params.displayPrompt : cleanInitialPrompt).trim();
    const hasInitialContent = Boolean(cleanInitialPrompt.length > 0 || incomingAttachments.length > 0);
    const clientMsgId = params.clientMsgId || `init_${crypto.randomBytes(6).toString("hex")}`;
    const refs = params.references || [];

    if (!this.demoMode && lsCreds) {
      const origin = validateLoopbackOrigin(lsCreds.address);
      if (origin) {
        const preSaved = incomingAttachments.length > 0
          ? this.persistMobileAttachments(`new_${now}`, incomingAttachments)
          : [];
        const promptForLs = cleanInitialPrompt + this.formatAttachmentPathsHint(preSaved);
        const body: Record<string, unknown> = {
          title: params.title || "新对话",
          model: mapModelToConversationServiceTier(params.model)
        };
        if (params.projectId && params.projectId !== "outside-of-project" && !params.projectId.startsWith("proj_")) {
          body.projectId = params.projectId;
        }
        if (hasInitialContent) {
          body.prompt = [{ text: promptForLs || "请查看我上传的图片。" }];
        }

        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await fetch(`${origin}/product.v1.ConversationService/CreateConversation`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Connect-Protocol-Version": "1",
                "x-antigravity-csrf-token": lsCreds.csrfToken
              },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(4500)
            });

            if (res.ok) {
              this.lsEndpointHealthy = true;
              this.lsEndpointFailureCount = 0;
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
                  summary: (cleanDisplayPrompt || (preSaved.length > 0 ? `[图片 ×${preSaved.length}]` : "")).slice(0, 80),
                  runState: hasInitialContent ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE",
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
                this.ensureTranscriptWatcher(createdId);
                if (hasInitialContent) {
                  const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
                  if (promptForLs) this.recordRecentMobilePrompt(createdId, promptForLs);
                  if (cleanInitialPrompt) this.recordRecentMobilePrompt(createdId, cleanInitialPrompt);
                  if (cleanDisplayPrompt) this.recordRecentMobilePrompt(createdId, cleanDisplayPrompt);
                  if (params.handoffNotice) {
                    this.store.appendEvent(createdId, `handoff_info_${now}`, {
                      type: "syncNotice",
                      kind: "info",
                      title: "已实时同步至桌面端续聊",
                      message: `已自动携带「${params.handoffNotice.sourceTitle}」的上下文，并在桌面端同步执行。`,
                      conversationId: params.handoffNotice.sourceConversationId
                    });
                  }
                  const userEvt = this.store.appendEvent(
                    createdId,
                    turnId,
                    {
                      type: "userMessage",
                      clientMsgId,
                      text: cleanDisplayPrompt,
                      references: refs,
                      attachments: preSaved.length > 0
                        ? preSaved.map(({ id, fileName, mimeType, path: p }) => ({ id, fileName, mimeType, path: p }))
                        : undefined
                    },
                    params.clientMsgId
                  );
                  if (params.clientMsgId) {
                    this.store.recordIdempotency(params.clientMsgId, createdId, userEvt.sequence);
                  }
                  const focus = params.handoffNotice ? "已同步至桌面端继续执行..." : "桌面端已创建并开始执行...";
                  this.focusTextByConv.set(createdId, focus);
                  this.store.appendEvent(createdId, turnId, {
                    type: "runStateChanged",
                    state: "RUN_STATE_RUNNING",
                    focus
                  });
                }
                this.store.notifyWorkspaceChanged();
                return this.store.getConversation(createdId) || conv;
              }
            } else if (res.status === 401 || res.status === 403) {
              this.invalidateDesktopLsCredentials();
              break;
            }
          } catch {
            // Retry once on transient loopback timeout before falling back
          }
        }
      }
    }

    // Tier 2 for new conversation with initialPrompt: ask any active Desktop MCP App Relay to spawn a native desktop session (`target: "new"`)
    if (!this.demoMode && hasInitialContent && this.hasAnyActiveDesktopRelay()) {
      const preSaved = incomingAttachments.length > 0
        ? this.persistMobileAttachments(`relay_${now}`, incomingAttachments)
        : [];
      const relayCreatedId = await this.dispatchNewConversationViaAnyRelay(cleanInitialPrompt, preSaved).catch(() => null);
      if (relayCreatedId) {
        const conv: Conversation = {
          id: relayCreatedId,
          projectId: params.projectId,
          title: params.title || (cleanDisplayPrompt || "图片对话").slice(0, 34),
          summary: cleanDisplayPrompt.slice(0, 80),
          runState: "RUN_STATE_RUNNING",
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
          source: "desktop_mirror"
        };
        this.store.upsertConversation(conv);
        this.ensureTranscriptWatcher(relayCreatedId);
        const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
        if (cleanInitialPrompt) this.recordRecentMobilePrompt(relayCreatedId, cleanInitialPrompt);
        if (cleanDisplayPrompt) this.recordRecentMobilePrompt(relayCreatedId, cleanDisplayPrompt);
        if (params.handoffNotice) {
          this.store.appendEvent(relayCreatedId, `handoff_info_${now}`, {
            type: "syncNotice",
            kind: "info",
            title: "已实时同步至桌面端续聊",
            message: `已自动携带「${params.handoffNotice.sourceTitle}」的上下文，并在桌面端同步执行。`,
            conversationId: params.handoffNotice.sourceConversationId
          });
        }
        const userEvt = this.store.appendEvent(
          relayCreatedId,
          turnId,
          {
            type: "userMessage",
            clientMsgId,
            text: cleanDisplayPrompt,
            references: refs,
            attachments: preSaved.length > 0
              ? preSaved.map(({ id, fileName, mimeType, path: p }) => ({ id, fileName, mimeType, path: p }))
              : undefined
          },
          params.clientMsgId
        );
        if (params.clientMsgId) {
          this.store.recordIdempotency(params.clientMsgId, relayCreatedId, userEvt.sequence);
        }
        const focus = params.handoffNotice ? "已同步至桌面端继续执行..." : "桌面端已启动同步对话...";
        this.focusTextByConv.set(relayCreatedId, focus);
        this.store.appendEvent(relayCreatedId, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_RUNNING",
          focus
        });
        this.store.notifyWorkspaceChanged();
        return this.store.getConversation(relayCreatedId) || conv;
      }
    }

    // Strict Split-Brain Guard: NEVER spawn standalone `agy acp` while Desktop Antigravity is running!
    const desktopRunning = this.isDesktopAntigravityRunning();
    const allowOfflineAcp = params.allowOfflineAcpFallback ?? !desktopRunning;
    if (!this.demoMode && !allowOfflineAcp) {
      throw new Error("桌面端 Antigravity 正在运行，但本地同步通道暂未就绪（请确认桌面端 Agy Go 插件已启用，或发送任意一句触发自动注册）。");
    }

    // Tier 3 (Offline Mode ONLY — Desktop Antigravity is closed): Mint a real Antigravity UUID via ACP
    if (!this.demoMode && allowOfflineAcp) {
      const acpSessionId = await this.mintAcpDesktopSession(cwd).catch(() => null);
      if (acpSessionId) {
        const conv: Conversation = {
          id: acpSessionId,
          projectId: params.projectId,
          title: params.title || "新对话",
          summary: cleanDisplayPrompt.slice(0, 80),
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
        if (hasInitialContent) {
          await this.sendPrompt({
            conversationId: acpSessionId,
            clientMsgId,
            text: cleanInitialPrompt,
            model: params.model,
            effort: params.effort,
            references: refs,
            attachments: incomingAttachments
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
  }): Promise<{ accepted: boolean; userMessageSequence: number; redirectedConversationId?: string; autoHandedOff?: boolean }> {
    const existingIdem = this.store.checkIdempotencyRecord(params.clientMsgId);
    if (existingIdem !== null) {
      return {
        accepted: true,
        userMessageSequence: existingIdem.sequence,
        redirectedConversationId: existingIdem.conversationId !== params.conversationId ? existingIdem.conversationId : undefined
      };
    }

    const conv = this.store.getConversation(params.conversationId);
    if (!conv) throw new Error("Conversation not found");

    // Starting a new user message always clears any prior cancel suppression for this conversation
    this.clearCancelRequest(params.conversationId);

    const model = params.model || conv.model || "Gemini 4 Neon";
    const effort = params.effort || conv.effort || "high";
    const refs = params.references || [];
    const rawAttachments = params.attachments || [];

    // Upgrade empty 0-event placeholder conversations directly into native Desktop synced sessions
    // so they appear & stream live inside the exact target Desktop project folder!
    if (
      !this.demoMode &&
      conv.latestSequence === 0 &&
      !this.hasActiveDesktopRelay(params.conversationId) &&
      (this.getDesktopLsCredentials() || this.hasAnyActiveDesktopRelay())
    ) {
      const refPrefix = refs.length > 0
        ? `参考上下文：\n${refs.map((r) => `- ${r.displayLabel} (${r.value})`).join("\n")}\n\n`
        : "";
      const fullPrompt = `${refPrefix}${params.text}`;
      const autoTitle = (conv.title === "新对话" || conv.title === "New Conversation")
        ? (params.text.replace(/\s+/g, " ").trim().slice(0, 34) || "图片对话")
        : conv.title;
      try {
        const upgraded = await this.createDesktopSyncedConversation({
          projectId: conv.projectId,
          title: autoTitle,
          model,
          effort,
          initialPrompt: fullPrompt,
          displayPrompt: params.text,
          clientMsgId: params.clientMsgId,
          references: refs,
          attachments: rawAttachments,
          allowOfflineAcpFallback: false
        });
        if ((upgraded.source === "conversation_service" || upgraded.source === "desktop_mirror") && upgraded.id !== conv.id) {
          if (conv.source === "conversation_service") {
            this.deleteDesktopConversationInLS(conv.id).catch(() => {});
          }
          this.store.deleteConversation(conv.id);
          this.store.notifyWorkspaceChanged();
          return {
            accepted: true,
            userMessageSequence: upgraded.latestSequence,
            redirectedConversationId: upgraded.id
          };
        }
      } catch {
        // Fall through to routing below
      }
    }

    if (this.demoMode) {
      const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
      if (conv.title === "新对话" || conv.title === "New Conversation") {
        const autoTitle = params.text.replace(/\s+/g, " ").trim().slice(0, 34) || "图片对话";
        this.store.updateConversationFields(params.conversationId, { title: autoTitle, model, effort });
      } else if (params.model || params.effort) {
        this.store.updateConversationFields(params.conversationId, { model, effort });
      }
      const savedAttachments = this.persistMobileAttachments(params.conversationId, rawAttachments);
      const userEvt = this.store.appendEvent(
        params.conversationId,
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
      const abort = new AbortController();
      this.activeAbortControllers.set(params.conversationId, abort);
      const initialFocus = `正在派发至 ${model}...`;
      this.focusTextByConv.set(params.conversationId, initialFocus);
      this.store.appendEvent(params.conversationId, turnId, {
        type: "runStateChanged",
        state: "RUN_STATE_RUNNING",
        focus: initialFocus
      });
      this.runSimulatedTurn(params.conversationId, turnId, params.text, refs, abort.signal).catch((err) => {
        this.emitError(params.conversationId, turnId, String(err));
      });
      return { accepted: true, userMessageSequence: userEvt.sequence };
    }

    // Brief grace wait if Desktop holds an active lock on this tab and its MCP App iframe is mid-reconnect
    let hasRelay = this.hasActiveDesktopRelay(params.conversationId);
    if (!hasRelay && this.isLockedByDesktopLS(params.conversationId)) {
      await new Promise((r) => setTimeout(r, 350));
      hasRelay = this.hasActiveDesktopRelay(params.conversationId);
    }

    // Tier 1 (Optimal — In-Place): Live MCP App Relay attached to this exact desktop conversation!
    // Wait up to 3.5s for fast loopback ACK (~50-250ms in healthy state). If the iframe closed/stalled,
    // transparently auto-handoff to native Desktop instead of leaving orphan events or a dead-end card!
    if (hasRelay) {
      const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
      const savedAttachments = this.persistMobileAttachments(params.conversationId, rawAttachments);
      this.recordRecentMobilePrompt(params.conversationId, params.text);
      const ack = await this.dispatchViaDesktopMcpRelay(conv, turnId, params.text, refs, savedAttachments, {
        timeoutMs: 3_500,
        suppressFailureNotice: true
      });
      if (ack.ok) {
        if (conv.title === "新对话" || conv.title === "New Conversation") {
          const autoTitle = params.text.replace(/\s+/g, " ").trim().slice(0, 34) || "图片对话";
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
            references: refs,
            attachments: savedAttachments.length > 0
              ? savedAttachments.map(({ id, fileName, mimeType, path: p }) => ({ id, fileName, mimeType, path: p }))
              : undefined
          },
          params.clientMsgId
        );
        return { accepted: true, userMessageSequence: userEvt.sequence };
      }
      // Stale/unresponsive relay was invalidated inside dispatchViaDesktopMcpRelay -> fall through seamlessly!
    }

    // Tier 2 (Zero-Click Running Hook Injection): Desktop is actively executing this exact conversation!
    const recentlyActiveHook = (Date.now() - (this.lastHookActivityByConv.get(params.conversationId) || 0)) < 15_000;
    const isDesktopRunning = !this.activeCliRelayConvs.has(params.conversationId) &&
      (conv.runState === "RUN_STATE_RUNNING" || recentlyActiveHook);
    if (isDesktopRunning) {
      const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
      if (params.model || params.effort) {
        this.store.updateConversationFields(params.conversationId, { model, effort });
      }
      this.recordRecentMobilePrompt(params.conversationId, params.text);
      const savedAttachments = this.persistMobileAttachments(params.conversationId, rawAttachments);
      const userEvt = this.store.appendEvent(
        params.conversationId,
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
      const abort = new AbortController();
      this.activeAbortControllers.set(params.conversationId, abort);
      this.dispatchViaRunningHookQueue(conv, turnId, params.text, refs, savedAttachments, model, effort).catch((err) => {
        if (!abort.signal.aborted) {
          this.emitError(params.conversationId, turnId, err instanceof Error ? err.message : String(err));
        }
      });
      return { accepted: true, userMessageSequence: userEvt.sequence };
    }

    // CRITICAL SPLIT-BRAIN GUARD:
    // Whenever Desktop Antigravity's main Language Server is running, NEVER spawn standalone `agy acp`
    // to mutate `~/.gemini/antigravity/conversations/<uuid>.db` behind Desktop's back (Desktop will NOT
    // hot-reload external SQLite writes and will stay frozen on the previous turn!).
    // Instead, automatically and seamlessly hand off to a native Desktop synced conversation carrying full
    // recent context + attachments so Desktop & Mobile stay 100% real-time aligned with ZERO user friction!
    const desktopRunning = this.isDesktopAntigravityRunning(true);
    if (desktopRunning) {
      const canCreateNativeDesktop = Boolean(this.getDesktopLsCredentials()) || this.hasAnyActiveDesktopRelay();
      if (canCreateNativeDesktop) {
        try {
          const handoff = await this.handoffLockedConversation({
            sourceConversationId: params.conversationId,
            pendingPrompt: params.text,
            model,
            effort,
            references: refs,
            attachments: rawAttachments,
            clientMsgId: params.clientMsgId
          });
          return {
            accepted: true,
            userMessageSequence: handoff.conversation.latestSequence,
            redirectedConversationId: handoff.conversation.id,
            autoHandedOff: true
          };
        } catch (err) {
          const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
          const savedAttachments = this.persistMobileAttachments(params.conversationId, rawAttachments);
          const userEvt = this.store.appendEvent(
            params.conversationId,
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
          this.focusTextByConv.set(params.conversationId, "等待桌面同步就绪");
          this.store.appendEvent(params.conversationId, turnId, {
            type: "syncNotice",
            kind: "error",
            title: "桌面实时同步通道暂不可用",
            message: err instanceof Error
              ? err.message
              : "为防止与运行中的桌面端产生脑裂不同步，已暂停离线执行。请在桌面端任一会话发送一条消息以刷新本地同步凭证。",
            pendingPrompt: params.text,
            conversationId: params.conversationId
          });
          this.store.appendEvent(params.conversationId, turnId, {
            type: "runStateChanged",
            state: "RUN_STATE_IDLE",
            focus: "等待桌面同步就绪"
          });
          return { accepted: true, userMessageSequence: userEvt.sequence };
        }
      }

      // Desktop is alive, but neither LS credentials nor any relay is registered yet: refuse split-brain ACP!
      const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
      const savedAttachments = this.persistMobileAttachments(params.conversationId, rawAttachments);
      const userEvt = this.store.appendEvent(
        params.conversationId,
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
      this.focusTextByConv.set(params.conversationId, "等待桌面端注册通道");
      this.store.appendEvent(params.conversationId, turnId, {
        type: "syncNotice",
        kind: "error",
        title: "桌面端同步凭证尚未注册",
        message: "检测到桌面端 Antigravity 正在运行，为避免双端不同步已拦截离线执行。请在桌面端任意对话发送一句消息或打开侧边栏 Agy Go 插件，即可恢复全自动实时同步。",
        pendingPrompt: params.text,
        conversationId: params.conversationId
      });
      this.store.appendEvent(params.conversationId, turnId, {
        type: "runStateChanged",
        state: "RUN_STATE_IDLE",
        focus: "等待桌面端注册通道"
      });
      return { accepted: true, userMessageSequence: userEvt.sequence };
    }

    // Tier 3 (Offline Mode ONLY — Desktop Antigravity is closed): Resume directly in-place on the same UUID via ACP!
    const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
    if (conv.title === "新对话" || conv.title === "New Conversation") {
      const autoTitle = params.text.replace(/\s+/g, " ").trim().slice(0, 34) || "图片对话";
      this.store.updateConversationFields(params.conversationId, { title: autoTitle, model, effort });
    } else if (params.model || params.effort) {
      this.store.updateConversationFields(params.conversationId, { model, effort });
    }
    this.recordRecentMobilePrompt(params.conversationId, params.text);
    const savedAttachments = this.persistMobileAttachments(params.conversationId, rawAttachments);
    const userEvt = this.store.appendEvent(
      params.conversationId,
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
    const abort = new AbortController();
    this.activeAbortControllers.set(params.conversationId, abort);
    const initialFocus = `桌面端离线，正在后台派发至 ${model}...`;
    this.focusTextByConv.set(params.conversationId, initialFocus);
    this.store.appendEvent(params.conversationId, turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: initialFocus
    });

    this.runViaDesktopAcp(
      conv,
      turnId,
      params.text,
      model,
      effort,
      refs,
      rawAttachments,
      abort.signal
    ).catch((err) => {
      if (!abort.signal.aborted) {
        this.emitError(params.conversationId, turnId, err instanceof Error ? err.message : String(err));
      }
    });

    return { accepted: true, userMessageSequence: userEvt.sequence };
  }

  private terminateActiveAcpForConversation(conversationId: string): void {
    const prevHandle = this.activeAcpHandles.get(conversationId);
    if (prevHandle) {
      try { prevHandle.cancel(); } catch { /* ignore */ }
      this.activeAcpHandles.delete(conversationId);
    }
    const prevProc = this.activeChildProcs.get(conversationId);
    if (prevProc) {
      this.activeChildProcs.delete(conversationId);
      try { prevProc.stdin?.end(); } catch { /* ignore */ }
      try { prevProc.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => {
        try {
          if (prevProc.exitCode === null && !prevProc.killed) {
            prevProc.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
      }, 900);
    }
    for (const [approvalId, pending] of Array.from(this.pendingApprovals.entries())) {
      if (pending.conversationId === conversationId) {
        this.pendingApprovals.delete(approvalId);
        pending.resolve("APPROVAL_DECISION_DENY", "superseded");
      }
    }
    for (const [questionId, pending] of Array.from(this.pendingQuestions.entries())) {
      if (pending.conversationId === conversationId) {
        this.pendingQuestions.delete(questionId);
        pending.resolve([], "");
      }
    }
  }

  private async mintAcpDesktopSession(cwd: string): Promise<string | null> {
    return await new Promise<string | null>((resolve) => {
      const proc = spawn(this.resolveAgyBinary(), ["acp", "--app-data-dir", this.appDataDirName, "--stdio"], {
        cwd,
        env: { ...process.env, AGY_GO_ACP_SUBPROCESS: "1" },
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
        params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "agy-bridge", version: "2.0.0" } }
      });
    });
  }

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

    // Prevent zombie ACP subprocess leaks when a previous turn on the same conversation was stalled/superseded
    this.terminateActiveAcpForConversation(conv.id);
    this.activeCliRelayConvs.add(conv.id);
    let activeSessionId = targetResumeId || "";
    const toolCallState = new Map<string, { toolName: string; summary: string; argsJson: string; startedAtMs: number }>();

    try {
      const proc = spawn(this.resolveAgyBinary(), acpArgs, {
        cwd,
        env: { ...process.env, AGY_GO_ACP_SUBPROCESS: "1" },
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
        this.focusTextByConv.set(conv.id, `等待审批: ${toolName}`);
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

          if (toolName === "update_focus") {
            const focus = cleanArgString(rawArgs.focus);
            if (focus) {
              this.focusTextByConv.set(conv.id, focus);
              this.store.appendEvent(conv.id, turnId, {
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
              this.store.appendEvent(conv.id, turnId, { type: "stepsUpdated", steps });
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
            this.store.appendEvent(conv.id, turnId, {
              type: "runStateChanged",
              state: "RUN_STATE_RUNNING",
              focus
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
        await callRpc("initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "agy-bridge", version: "2.0.0" }
        }, 12_000);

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
        this.activeAcpHandles.set(conv.id, { sessionId: activeSessionId, cancel: onAbort });

        const modelsObj = (sessionResp.models || {}) as {
          currentModelId?: string;
          availableModels?: Array<{ modelId: string; name?: string }>;
        };
        const targetModelId = resolveAcpModelId(model, effort, modelsObj.availableModels || []);
        if (targetModelId && targetModelId !== modelsObj.currentModelId) {
          await callRpc("session/set_model", { sessionId: activeSessionId, modelId: targetModelId }, 8_000).catch(() => {});
        }

        const targetModeId = hostSettings.toolExecutionPolicy === "strict" ? "default" : "auto";
        await callRpc("session/set_mode", { sessionId: activeSessionId, modeId: targetModeId }, 6_000).catch(() => {});

        const thinkingFocus = `${model} 思考中...`;
        this.focusTextByConv.set(conv.id, thinkingFocus);
        this.store.appendEvent(conv.id, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_RUNNING",
          focus: thinkingFocus
        });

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

        await callRpc("session/prompt", {
          sessionId: activeSessionId,
          prompt: promptBlocks
        });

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
        this.focusTextByConv.set(conv.id, "已完成");
        this.store.appendEvent(conv.id, turnId, {
          type: "runStateChanged",
          state: "RUN_STATE_IDLE",
          focus: "已完成"
        });
        this.onPushEvent?.(conv.id, "任务已完成", `${conv.title} 已完成回复`);
      }
    } finally {
      this.advanceMirroredCursorToLatest(conv.id);
      this.activeCliRelayConvs.delete(conv.id);
      setTimeout(() => {
        if (!this.activeCliRelayConvs.has(conv.id)) {
          this.advanceMirroredCursorToLatest(conv.id);
        }
      }, 650);
    }
  }

  private recordRecentMobilePrompt(conversationId: string, text: string): void {
    const now = Date.now();
    const list = (this.recentMobilePrompts.get(conversationId) || []).filter((x) => now - x.atMs < 30_000);
    list.push({ text: text.trim(), atMs: now });
    this.recentMobilePrompts.set(conversationId, list);
  }

  private consumeRecentMobilePrompt(conversationId: string, text: string): boolean {
    const now = Date.now();
    const list = (this.recentMobilePrompts.get(conversationId) || []).filter((x) => now - x.atMs < 30_000);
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

  private recordRecentHookUserMsg(conversationId: string, text: string): void {
    const now = Date.now();
    const list = (this.recentHookUserMsgs.get(conversationId) || []).filter((x) => now - x.atMs < 30_000);
    list.push({ text: text.trim(), atMs: now });
    this.recentHookUserMsgs.set(conversationId, list);
  }

  private hasRecentHookUserMsg(conversationId: string, text: string): boolean {
    const now = Date.now();
    const list = (this.recentHookUserMsgs.get(conversationId) || []).filter((x) => now - x.atMs < 30_000);
    this.recentHookUserMsgs.set(conversationId, list);
    const trimmed = text.trim();
    return list.some((x) => x.text === trimmed);
  }

  private consumeRecentHookUserMsg(conversationId: string, text: string): boolean {
    const now = Date.now();
    const list = (this.recentHookUserMsgs.get(conversationId) || []).filter((x) => now - x.atMs < 30_000);
    const trimmed = text.trim();
    const idx = list.findIndex((x) => x.text === trimmed);
    if (idx === -1) {
      this.recentHookUserMsgs.set(conversationId, list);
      return false;
    }
    list.splice(idx, 1);
    this.recentHookUserMsgs.set(conversationId, list);
    return true;
  }

  private advanceMirroredCursorToLatest(conversationId: string): void {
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

  public async syncAnnotationsToDesktopLS(
    conversationId: string,
    annotations: { title?: string; pinned?: boolean; starred?: boolean; archived?: boolean }
  ): Promise<void> {
    const lsCreds = this.getDesktopLsCredentials();
    if (!lsCreds) return;
    const clean: Record<string, unknown> = {};
    if (annotations.title !== undefined) clean.title = annotations.title;
    if (annotations.pinned !== undefined) clean.pinned = annotations.pinned;
    if (annotations.starred !== undefined) clean.starred = annotations.starred;
    if (annotations.archived !== undefined) clean.archived = annotations.archived;
    if (Object.keys(clean).length === 0) return;

    await fetch(`http://${lsCreds.address}/product.v1.ConversationService/UpdateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": lsCreds.csrfToken
      },
      body: JSON.stringify({ conversationId, annotations: clean }),
      signal: AbortSignal.timeout(2500)
    });
  }

  public async deleteInDesktopLS(conversationId: string): Promise<void> {
    const lsCreds = this.getDesktopLsCredentials();
    if (!lsCreds) return;
    await fetch(`http://${lsCreds.address}/product.v1.ConversationService/DeleteConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": lsCreds.csrfToken
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(2500)
    });
  }

  private async syncTitleToDesktopLS(conversationId: string, title: string): Promise<void> {
    await this.syncAnnotationsToDesktopLS(conversationId, { title });
  }

  public cancelRun(conversationId: string): boolean {
    // 1. Terminate any Bridge-managed ACP / CLI subprocesses and abort controllers
    const handle = this.activeAcpHandles.get(conversationId);
    if (handle) {
      try { handle.cancel(); } catch { /* ignore */ }
      this.activeAcpHandles.delete(conversationId);
    }
    const abort = this.activeAbortControllers.get(conversationId);
    if (abort) {
      abort.abort();
      this.activeAbortControllers.delete(conversationId);
    }
    const proc = this.activeChildProcs.get(conversationId);
    if (proc) {
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
      this.activeChildProcs.delete(conversationId);
    }
    this.activeCliRelayConvs.delete(conversationId);

    // 2. Clear any queued mobile prompts & relay commands so cancel never gets immediately re-triggered
    this.pendingRelayQueues.delete(conversationId);
    this.clearHookMobilePrompts(conversationId);

    // 3. Reject any pending approvals or questions tied to this conversation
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

    // 4. Persist official hook cancellation token (enforced at PreToolUse/PostInvocation/PreInvocation/Stop)
    //    and enable cancel-suppression window so stale desktop polls cannot bounce UI back to RUNNING
    this.writeCancelRequest(conversationId, "已从手机端 Agy Go 终止当前任务。");

    // 5. Immediately settle all orphaned `running` tools so spinners stop at 0ms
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
        "- **双端自动实时同步**：全生命周期 Hook + `fs.watch` 增量解析 + 全局工作区流实时推送。\n",
        "- **桌面级时间线对齐**：工具输出、耗时、退出码、任务步骤清单与分段正文完整一致。\n"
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
    this.focusTextByConv.set(conversationId, "执行出错");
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

  // Fallback: extract uploaded image file paths referenced in <ADDITIONAL_METADATA>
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

function mapModelToConversationServiceTier(model: string): "pro" | "flash" | "flash_lite" {
  const m = model.toLowerCase();
  if (m.includes("neon") || m.includes("carbon") || m.includes("pro")) return "pro";
  if (m.includes("lite")) return "flash_lite";
  return "flash";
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

  // Strip leading Created At / Completed At header lines for clean user-facing preview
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
    return `↳ ${cleanSrc}`.slice(0, 38);
  }
  const cleanPrompt = String(fallbackPrompt || "").replace(/\s+/g, " ").trim();
  return (cleanPrompt || "续聊对话").slice(0, 34);
}

/**
 * Strips internal Agy Go auto-handoff context envelopes and mobile attachment path hints
 * so mirrored Desktop transcripts always render only the user's clean original message.
 */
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
    // Proto3 JSON omits default zero values: if remainingFraction is absent alongside a resetTime
    // or depletion phrasing, treat the bucket as exhausted (0) rather than falsely showing 100%.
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
