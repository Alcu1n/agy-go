import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

export type RunState =
  | "RUN_STATE_IDLE"
  | "RUN_STATE_RUNNING"
  | "RUN_STATE_WAITING_APPROVAL"
  | "RUN_STATE_WAITING_ANSWER"
  | "RUN_STATE_CANCELLING"
  | "RUN_STATE_ERROR";

export interface ProjectItem {
  id: string;
  name: string;
  rootPath: string;
  gitBranch: string;
  dirtyFileCount: number;
  lastActiveMs: number;
}

export interface ConversationItem {
  id: string;
  projectId: string;
  title: string;
  summary: string;
  runState: RunState;
  model: string;
  effort: string;
  pinned: boolean;
  starred: boolean;
  archived: boolean;
  tags: string[];
  latestSequence: number;
  createdAtMs: number;
  updatedAtMs: number;
  source: string;
  focusText?: string;
}

export interface MessageAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  path?: string;
  dataBase64?: string;
}

export interface ToolCallItem {
  callId: string;
  toolName: string;
  category: "read" | "edit" | "command" | "search" | "mcp" | "agent";
  summary: string;
  argumentsJson: string;
  outputPreview: string;
  status: "running" | "succeeded" | "failed" | "rejected";
  durationMs: number;
  exitCode?: number;
}

export interface StepItem {
  title: string;
  status: "pending" | "in_progress" | "done" | "skipped" | "failed";
}

export interface ApprovalItem {
  approvalId: string;
  toolName: string;
  title: string;
  commandOrTarget: string;
  rationale: string;
  riskLevel: "RISK_LEVEL_LOW" | "RISK_LEVEL_MEDIUM" | "RISK_LEVEL_HIGH";
  requireBiometric: boolean;
}

export type EventPayload =
  | { type: "userMessage"; clientMsgId: string; text: string; attachments?: MessageAttachment[] }
  | { type: "thinkingDelta"; delta: string; completed: boolean }
  | { type: "textDelta"; delta: string; completed: boolean }
  | { type: "toolCall"; toolCall: ToolCallItem }
  | { type: "stepsUpdated"; steps: StepItem[] }
  | { type: "syncNotice"; kind: string; title: string; message: string; pendingPrompt?: string; conversationId?: string }
  | { type: "approvalRequest"; approval: ApprovalItem }
  | { type: "approvalResolved"; approvalId: string; decision: string; reason: string }
  | { type: "diffSummary"; projectId: string; filesChanged: number; insertions: number; deletions: number }
  | { type: "runStateChanged"; state: RunState; focus: string; errorMessage?: string };

export interface EventEnvelope {
  sequence: number;
  timestampMs: number;
  conversationId: string;
  turnId: string;
  payload: EventPayload;
}

export interface QuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  resetTime?: string;
  description?: string;
}

export interface QuotaGroup {
  id: string;
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface QuotaSummary {
  planName?: string;
  accountName?: string;
  maskedEmail?: string;
  source: string;
  fetchedAtMs: number;
  stale: boolean;
  groups: QuotaGroup[];
}

export interface PairedDevice {
  clientId: string;
  clientName: string;
  lastSeenMs: number;
}

export interface BridgeAdminStatus {
  ok: boolean;
  hostName?: string;
  lanIp?: string;
  httpPort?: number;
  tailscaleIp?: string | null;
  pairingCode?: string;
  pairingExpiresAtMs?: number;
  pairingDeepLink?: string;
  pairingQrJson?: string;
  projectCount?: number;
  conversationCount?: number;
  activeRunCount?: number;
  pairedDevices?: PairedDevice[];
  engineMode?: string;
  cliServerReady?: boolean;
  acpWorkerWarm?: boolean;
  agyVersion?: string;
  error?: string;
}

export interface WorkspaceSnapshot {
  ok: boolean;
  workspaceVersion?: number;
  status?: BridgeAdminStatus;
  projects?: ProjectItem[];
  conversations?: ConversationItem[];
  quota?: QuotaSummary | null;
  models?: string[];
  hostSettings?: { defaultModel?: string; defaultEffort?: string; toolExecutionPolicy?: string };
  requestedConversationId?: string;
  initialConversationId?: string;
  initialEvents?: EventEnvelope[];
  initialLatestSequence?: number;
  error?: string;
}

export interface WaitWorkspaceResult {
  ok: boolean;
  changed?: boolean;
  workspaceVersion?: number;
  status?: BridgeAdminStatus;
  projects?: ProjectItem[];
  conversations?: ConversationItem[];
  error?: string;
}

export interface EventsResult {
  ok: boolean;
  conversationId?: string;
  events?: EventEnvelope[];
  latestSequence?: number;
  conversation?: ConversationItem | null;
  error?: string;
}

export interface ContextReference {
  kind: "file" | "folder" | "conversation" | "terminal" | "rule" | "mcp";
  value: string;
  displayLabel: string;
}

export interface ContextSearchItem {
  kind: "file" | "folder" | "conversation" | "terminal" | "rule" | "mcp";
  value: string;
  title: string;
  subtitle: string;
}

export interface SlashCommandItem {
  command: string;
  title: string;
  description: string;
  category: string;
}

export interface BrowseHostDirectoriesResult {
  currentPath: string;
  parentPath: string | null;
  suggestedRoots: string[];
  directories: Array<{ name: string; path: string; isGitRepo: boolean; alreadyAdded: boolean }>;
}

export interface DiffFileSummary {
  path: string;
  filePath?: string;
  status: string;
  insertions: number;
  deletions: number;
}

export interface WorkspaceDiffResult {
  branch: string;
  files: DiffFileSummary[];
  totalInsertions: number;
  totalDeletions: number;
}

export interface ExportDesktopResult {
  ok: boolean;
  conversationId?: string;
  title?: string;
  terminalCommand?: string;
  transcriptPath?: string;
  exportPrompt?: string;
  nativeCreated?: boolean;
  nativeConversationId?: string;
  note?: string;
  error?: string;
}

function extractStructured<T>(res: unknown): T {
  const r = res as { structuredContent?: T; content?: Array<{ type?: string; text?: string }> } | null;
  if (r?.structuredContent !== undefined) return r.structuredContent;
  const text = r?.content?.find((c) => c.type === "text" && c.text)?.text;
  if (text) {
    try {
      return JSON.parse(text) as T;
    } catch {
      // fall through
    }
  }
  return ({ ok: false, error: "Empty tool response" } as unknown) as T;
}

export interface WorkbenchTransportHooks {
  onInitialPayload?: (payload: WorkspaceSnapshot) => void;
  onThemeChange?: (theme: "light" | "dark") => void;
}

/**
 * Dual-mode transport:
 * 1. Inside Antigravity Desktop MCP App iframe -> uses SEP-1865 `App.callServerTool()` (strict CSP safe, zero tokens in client).
 * 2. Direct loopback preview (`http://127.0.0.1:47831/v1/admin/workbench`) -> falls back cleanly to same-origin `/v1/admin/workbench/*` HTTP.
 */
export class WorkbenchTransport {
  private readonly app: App;
  private mode: "mcp" | "http" = "mcp";
  public canSendNativeMessage = false;

  constructor() {
    this.app = new App({ name: "Agy Go Workbench", version: "3.0.0" }, {});
  }

  public getMode(): "mcp" | "http" {
    return this.mode;
  }

  public async connect(hooks: WorkbenchTransportHooks = {}): Promise<void> {
    // Allow explicit theme preview query param in standalone loopback mode
    const queryTheme = new URLSearchParams(window.location.search).get("theme");
    if (queryTheme === "light" || queryTheme === "dark") {
      document.documentElement.dataset.theme = queryTheme;
      hooks.onThemeChange?.(queryTheme);
    }

    this.app.ontoolresult = (result) => {
      const sc = extractStructured<WorkspaceSnapshot>(result);
      if (sc && sc.ok) {
        hooks.onInitialPayload?.(sc);
      }
    };

    this.app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.dataset.theme = ctx.theme;
        hooks.onThemeChange?.(ctx.theme === "light" ? "light" : "dark");
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    };

    const inIframe = window.parent !== window;
    if (!inIframe) {
      this.mode = "http";
      if (!queryTheme) {
        const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
        document.documentElement.dataset.theme = prefersDark ? "dark" : "light";
      }
      return;
    }

    try {
      await Promise.race([
        this.app.connect(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("mcp-connect-timeout")), 1400)),
      ]);
      this.mode = "mcp";
      const ctx = this.app.getHostContext();
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.dataset.theme = ctx.theme;
        hooks.onThemeChange?.(ctx.theme === "light" ? "light" : "dark");
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      const caps = this.app.getHostCapabilities();
      this.canSendNativeMessage = Boolean(caps?.message);
    } catch {
      this.mode = "http";
      if (!queryTheme) {
        const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
        document.documentElement.dataset.theme = prefersDark ? "dark" : "light";
      }
    }
  }

  private async httpJson<T>(endpoint: string, body?: Record<string, unknown>): Promise<T> {
    const res = await fetch(endpoint, {
      method: body !== undefined ? "POST" : "GET",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as T;
    return data;
  }

  public async getSnapshot(opts: { includeArchived?: boolean; forceQuota?: boolean } = {}): Promise<WorkspaceSnapshot> {
    if (this.mode === "mcp") {
      const res = await this.app.callServerTool({
        name: "agy_go_workspace_snapshot",
        arguments: opts,
      });
      return extractStructured<WorkspaceSnapshot>(res);
    }
    const qs = new URLSearchParams();
    if (opts.includeArchived) qs.set("includeArchived", "1");
    if (opts.forceQuota) qs.set("forceQuota", "1");
    const q = qs.toString();
    return await this.httpJson<WorkspaceSnapshot>(`/v1/admin/workbench/snapshot${q ? `?${q}` : ""}`);
  }

  public async waitWorkspace(params: {
    sinceVersion: number;
    includeArchived?: boolean;
    waitMs?: number;
  }): Promise<WaitWorkspaceResult> {
    if (this.mode === "mcp") {
      const res = await this.app.callServerTool({
        name: "agy_go_wait_workspace",
        arguments: params,
      });
      return extractStructured<WaitWorkspaceResult>(res);
    }
    return await this.httpJson<WaitWorkspaceResult>("/v1/admin/workbench/wait-workspace", params);
  }

  public async getEvents(params: {
    conversationId: string;
    afterSequence: number;
    waitMs?: number;
  }): Promise<EventsResult> {
    if (this.mode === "mcp") {
      const res = await this.app.callServerTool({
        name: "agy_go_get_events",
        arguments: params,
      });
      return extractStructured<EventsResult>(res);
    }
    return await this.httpJson<EventsResult>("/v1/admin/workbench/events", params);
  }

  public async rpc<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<{ ok: boolean; result?: T; error?: string }> {
    if (this.mode === "mcp") {
      const res = await this.app.callServerTool({
        name: "agy_go_rpc",
        arguments: { method, params },
      });
      return extractStructured<{ ok: boolean; result?: T; error?: string }>(res);
    }
    return await this.httpJson<{ ok: boolean; result?: T; error?: string }>("/v1/admin/workbench/rpc", {
      method,
      params,
    });
  }

  public async readImage(params: {
    path: string;
    projectId?: string;
    conversationId?: string;
  }): Promise<{ ok: boolean; dataUri?: string; mimeType?: string; fileName?: string; error?: string }> {
    if (this.mode === "mcp") {
      const res = await this.app.callServerTool({
        name: "agy_go_read_image",
        arguments: params,
      });
      return extractStructured(res);
    }
    return await this.httpJson("/v1/admin/workbench/image", params);
  }

  public async exportToDesktop(conversationId: string, createNativeDesktop = true): Promise<ExportDesktopResult> {
    if (this.mode === "mcp") {
      const res = await this.app.callServerTool({
        name: "agy_go_export_to_desktop",
        arguments: { conversationId, createNativeDesktop },
      });
      const parsed = extractStructured<ExportDesktopResult>(res);
      if (parsed.ok && !parsed.nativeCreated && this.canSendNativeMessage && parsed.exportPrompt) {
        try {
          const sent = await this.app.sendMessage({
            role: "user",
            content: [{ type: "text", text: parsed.exportPrompt }],
            _meta: { "com.google.antigravity/message": { target: "new" } },
          } as Parameters<typeof this.app.sendMessage>[0]);
          const meta = (sent as { _meta?: Record<string, { conversationId?: string }> } | undefined)?._meta;
          const nativeId = meta?.["com.google.antigravity/message"]?.conversationId;
          return { ...parsed, nativeCreated: true, nativeConversationId: nativeId || "" };
        } catch {
          return parsed;
        }
      }
      return parsed;
    }
    return await this.httpJson<ExportDesktopResult>("/v1/admin/workbench/export-payload", { conversationId });
  }

  public async openInTerminal(
    conversationId: string,
    cwd: string
  ): Promise<{ ok: boolean; command?: string; error?: string }> {
    if (this.mode === "mcp") {
      const res = await this.app.callServerTool({
        name: "agy_go_open_terminal",
        arguments: { conversationId, cwd },
      });
      return extractStructured(res);
    }
    const safeCwd = cwd ? `cd '${cwd.replace(/'/g, "'\\''")}' && ` : "";
    return { ok: true, command: `${safeCwd}agy --server -r ${conversationId}` };
  }

  public async pickFolder(
    promptText = "选择项目文件夹",
    defaultPath = ""
  ): Promise<{ ok: boolean; cancelled?: boolean; path?: string; error?: string }> {
    if (this.mode === "mcp") {
      const res = await this.app.callServerTool({
        name: "agy_go_pick_folder",
        arguments: { prompt: promptText, defaultPath },
      });
      return extractStructured(res);
    }
    return { ok: false, error: "当前在浏览器独立预览模式，请在下方浏览本地文件夹或输入路径。" };
  }

  public async rotatePairing(): Promise<BridgeAdminStatus> {
    if (this.mode === "mcp") {
      const res = await this.app.callServerTool({
        name: "agy_go_rotate_pairing",
        arguments: {},
      });
      return extractStructured<BridgeAdminStatus>(res);
    }
    return await this.httpJson<BridgeAdminStatus>("/v1/admin/rotate-pairing", {});
  }
}
