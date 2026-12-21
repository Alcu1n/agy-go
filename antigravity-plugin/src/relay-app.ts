import qrcode from "qrcode-generator";
import {
  DESKTOP_PLUGIN_ICON_STYLES,
  Icons,
  normalizeDesktopPluginIconStyle,
  type DesktopPluginIconStyle,
} from "./icons.ts";
import { escapeHtml, renderMarkdown, renderUnifiedDiff } from "./markdown.ts";
import {
  WorkbenchTransport,
  type ApprovalItem,
  type BridgeAdminStatus,
  type BrowseHostDirectoriesResult,
  type ContextReference,
  type ContextSearchItem,
  type ConversationItem,
  type DiffFileSummary,
  type EventEnvelope,
  type HostSettingsPayload,
  type MessageAttachment,
  type ProjectItem,
  type QuotaSummary,
  type SlashCommandItem,
  type StepItem,
  type ToolCallItem,
  type WorkspaceSnapshot,
} from "./transport.ts";

interface TimelineEntry {
  kind: "user" | "assistant" | "notice" | "diffSummary";
  id: string;
  // user
  text?: string;
  attachments?: MessageAttachment[];
  // assistant
  thinking?: string;
  thinkingCompleted?: boolean;
  markdown?: string;
  tools?: ToolCallItem[];
  steps?: StepItem[];
  // notice
  noticeKind?: string;
  noticeTitle?: string;
  noticeMessage?: string;
  // diffSummary
  filesChanged?: number;
  insertions?: number;
  deletions?: number;
}

interface DraftAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  dataBase64: string;
  previewUrl: string;
}

const DEFAULT_MODELS = [
  "Gemini 4 Neon",
  "Gemini 4 Carbon",
  "Gemini 4 Hydrogen",
  "Gemini Helium",
  "Orchestrator (Neon)",
  "Orchestrator (Carbon)",
  "Claude Opus 5.5",
  "Claude Sonnet 5.5",
];

const EFFORTS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "XHigh" },
];

const transport = new WorkbenchTransport();

// ---- Application State ----
let bridgeStatus: BridgeAdminStatus | null = null;
let projects: ProjectItem[] = [];
let conversations: ConversationItem[] = [];
let quota: QuotaSummary | null = null;
let availableModels: string[] = [...DEFAULT_MODELS];
let workspaceVersion = 0;

let activeConvId = "";
let activeTab: "chat" | "diff" = "chat";
let searchQuery = "";
const COLLAPSED_STORAGE_KEY = "agy-go:collapsed-projects:v1";
function loadCollapsedProjects(): Set<string> {
  try {
    const raw = window.localStorage?.getItem(COLLAPSED_STORAGE_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr.map(String));
    }
  } catch {
    // ignore sandboxed storage errors
  }
  return new Set<string>();
}
function saveCollapsedProjects() {
  try {
    window.localStorage?.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(Array.from(collapsedProjects)));
  } catch {
    // ignore
  }
}

const ICON_STYLE_STORAGE_KEY = "agy-go:plugin-icon-style:v1";
function loadSavedIconStyle(): DesktopPluginIconStyle {
  try {
    return normalizeDesktopPluginIconStyle(window.localStorage?.getItem(ICON_STYLE_STORAGE_KEY));
  } catch {
    return "color";
  }
}
function saveIconStyleLocally(style: DesktopPluginIconStyle) {
  try {
    window.localStorage?.setItem(ICON_STYLE_STORAGE_KEY, style);
  } catch {
    // ignore
  }
}

let desktopPluginIconStyle: DesktopPluginIconStyle = loadSavedIconStyle();
let hostSettings: HostSettingsPayload = {
  toolExecutionPolicy: "request-review",
  terminalSandboxEnabled: true,
  keepAwakeOnActiveRun: true,
  desktopPluginIconStyle,
};
let settingsSaving = false;

const collapsedProjects = loadCollapsedProjects();
let initializedCollapse = collapsedProjects.size > 0;
let lastSidebarHtml = "";
let lastTimelineRenderKey = "";

let renamingConvId: string | null = null;
let confirmingDeleteId: string | null = null;
let drawerOpen = false;

// Active conversation streaming state
let eventsByConv = new Map<string, EventEnvelope[]>();
let latestSeqByConv = new Map<string, number>();
let streamGeneration = 0;
let loadingEventsConvId: string | null = null;

// Composer draft state
let selectedModel = "Gemini 4 Neon";
let selectedEffort = "high";
let isSubmitting = false;
const draftAttachments: DraftAttachment[] = [];
const draftReferences: ContextReference[] = [];

// @ Mention & / Slash Autocomplete state
type AutocompleteMode = "at" | "slash";
interface AutocompleteState {
  open: boolean;
  mode: AutocompleteMode;
  query: string;
  triggerStart: number;
  triggerEnd: number;
  category: string;
  activeIndex: number;
  loading: boolean;
  atItems: ContextSearchItem[];
  slashItems: SlashCommandItem[];
}
const acState: AutocompleteState = {
  open: false,
  mode: "at",
  query: "",
  triggerStart: 0,
  triggerEnd: 0,
  category: "all",
  activeIndex: 0,
  loading: false,
  atItems: [],
  slashItems: [],
};
let acDebounceTimer: number | null = null;
let acRequestSeq = 0;
const slashCacheByProject = new Map<string, { loadedAt: number; items: SlashCommandItem[] }>();

// Project Manager dialog state
let projDlgTab: "existing" | "create" = "existing";
let projDlgBusy = false;
let dirBrowserLoading = false;
let dirBrowserData: BrowseHostDirectoriesResult | null = null;
let dirFilterQuery = "";
let existingPathDraft = "";
let createNameDraft = "";
let createParentDraft = "";
let createInitGit = true;
let createOpenConv = true;

// Diff tab state
let diffLoading = false;
let diffBranch = "";
let diffFiles: DiffFileSummary[] = [];
let selectedDiffPath = "";
let selectedDiffText = "";
let diffFileLoading = false;

// Lazy-loaded image cache (path -> dataUri)
const imageCache = new Map<string, string>();
const imageLoading = new Set<string>();

// Scroll stickiness
let stickToBottom = true;
let toastTimer: number | null = null;

// ---- Persistent DOM References (mounted once so live streaming NEVER steals input focus) ----
let shellEl!: HTMLElement;
let sbBrandMarkEl!: HTMLElement;
let sbStateEl!: HTMLElement;
let sbTreeEl!: HTMLElement;
let sbFooterEl!: HTMLElement;
let searchInputEl!: HTMLInputElement;
let headerEl!: HTMLElement;
let chatPaneEl!: HTMLElement;
let timelineScrollEl!: HTMLElement;
let timelineInnerEl!: HTMLElement;
let scrollBottomBtn!: HTMLButtonElement;
let approvalZoneEl!: HTMLElement;
let composerZoneEl!: HTMLElement;
let composerShellEl!: HTMLElement;
let acPopoverEl!: HTMLElement;
let draftRefsEl!: HTMLElement;
let draftAttEl!: HTMLElement;
let composerInputEl!: HTMLTextAreaElement;
let modelSelectEl!: HTMLSelectElement;
let effortSelectEl!: HTMLSelectElement;
let sendBtnEl!: HTMLButtonElement;
let fileInputEl!: HTMLInputElement;
let diffPaneEl!: HTMLElement;
let diffFilesEl!: HTMLElement;
let diffContentEl!: HTMLElement;
let pairingDialogEl!: HTMLDialogElement;
let pairingBodyEl!: HTMLElement;
let settingsDialogEl!: HTMLDialogElement;
let settingsBodyEl!: HTMLElement;
let projectDialogEl!: HTMLDialogElement;
let projectBodyEl!: HTMLElement;
let lightboxDialogEl!: HTMLDialogElement;
let lightboxImgEl!: HTMLImageElement;
let toastEl!: HTMLElement;

// ---- Utilities ----

function showToast(msg: string) {
  toastEl.textContent = msg;
  toastEl.classList.add("is-show");
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove("is-show");
    toastTimer = null;
  }, 2600);
}

async function copyText(text: string, feedback = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(feedback);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(feedback);
      return true;
    } catch {
      showToast("复制失败，请手动复制");
      return false;
    }
  }
}

function relativeTime(ms: number): string {
  if (!ms) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)}d`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function dotClassForState(state: string): string {
  if (state === "RUN_STATE_RUNNING" || state === "RUN_STATE_CANCELLING") return "is-running";
  if (state === "RUN_STATE_WAITING_APPROVAL" || state === "RUN_STATE_WAITING_ANSWER") return "is-approval";
  if (state === "RUN_STATE_ERROR") return "is-error";
  return "";
}

function getActiveConv(): ConversationItem | null {
  return conversations.find((c) => c.id === activeConvId) || null;
}

function getProjectById(id: string): ProjectItem | null {
  return projects.find((p) => p.id === id) || null;
}

function makeQrSvg(payload: string): string {
  try {
    const qr = qrcode(0, "M");
    qr.addData(payload);
    qr.make();
    return qr.createSvgTag({ scalable: true, margin: 1 });
  } catch {
    return "";
  }
}

// ---- Timeline Coalescing ----

function buildTimeline(events: EventEnvelope[]): {
  entries: TimelineEntry[];
  pendingApproval: ApprovalItem | null;
} {
  const entries: TimelineEntry[] = [];
  const pendingApprovals = new Map<string, ApprovalItem>();

  const ensureAssistant = (turnId: string): TimelineEntry => {
    const last = entries[entries.length - 1];
    if (last && last.kind === "assistant") {
      return last;
    }
    const created: TimelineEntry = {
      kind: "assistant",
      id: `asst_${turnId}_${entries.length}`,
      thinking: "",
      thinkingCompleted: false,
      markdown: "",
      tools: [],
      steps: [],
    };
    entries.push(created);
    return created;
  };

  for (const env of events) {
    const p = env.payload;
    if (p.type === "userMessage") {
      entries.push({
        kind: "user",
        id: `usr_${env.sequence}`,
        text: p.text,
        attachments: p.attachments,
      });
    } else if (p.type === "thinkingDelta") {
      const a = ensureAssistant(env.turnId);
      if (p.delta) a.thinking = (a.thinking || "") + p.delta;
      if (p.completed) a.thinkingCompleted = true;
    } else if (p.type === "textDelta") {
      const a = ensureAssistant(env.turnId);
      if (p.delta) {
        if (a.markdown && p.completed && !a.markdown.endsWith("\n") && !p.delta.startsWith("\n") && a.tools && a.tools.length > 0) {
          a.markdown += "\n\n" + p.delta;
        } else {
          a.markdown = (a.markdown || "") + p.delta;
        }
      }
    } else if (p.type === "toolCall") {
      const a = ensureAssistant(env.turnId);
      const list = a.tools || [];
      const idx = list.findIndex((t) => t.callId === p.toolCall.callId);
      if (idx >= 0) {
        list[idx] = { ...list[idx], ...p.toolCall };
      } else {
        list.push(p.toolCall);
      }
      a.tools = list;
    } else if (p.type === "stepsUpdated") {
      const a = ensureAssistant(env.turnId);
      a.steps = p.steps;
    } else if (p.type === "approvalRequest") {
      pendingApprovals.set(p.approval.approvalId, p.approval);
    } else if (p.type === "approvalResolved") {
      pendingApprovals.delete(p.approvalId);
    } else if (p.type === "diffSummary") {
      if (p.filesChanged > 0 || p.insertions > 0 || p.deletions > 0) {
        entries.push({
          kind: "diffSummary",
          id: `diff_${env.sequence}`,
          filesChanged: p.filesChanged,
          insertions: p.insertions,
          deletions: p.deletions,
        });
      }
    } else if (p.type === "syncNotice") {
      entries.push({
        kind: "notice",
        id: `notice_${env.sequence}`,
        noticeKind: p.kind,
        noticeTitle: p.title,
        noticeMessage: p.message,
      });
    } else if (p.type === "runStateChanged" && p.state === "RUN_STATE_ERROR" && p.errorMessage) {
      entries.push({
        kind: "notice",
        id: `err_${env.sequence}`,
        noticeKind: "error",
        noticeTitle: "执行异常",
        noticeMessage: p.errorMessage,
      });
    }
  }

  let latestApproval: ApprovalItem | null = null;
  for (const apr of pendingApprovals.values()) latestApproval = apr;
  return { entries, pendingApproval: latestApproval };
}

// ---- Initial Static Shell Mount ----

function mountShell() {
  const root = document.getElementById("app")!;
  root.innerHTML = `
    <div class="wb-shell" id="wb-shell">
      <div class="wb-backdrop" id="wb-backdrop"></div>

      <aside class="wb-sidebar" aria-label="项目与会话导航">
        <div class="sb-top">
          <div class="sb-brand">
            <div class="sb-brand-mark" id="sb-brand-mark">${Icons.brand(desktopPluginIconStyle, 30, "sb_brand")}</div>
            <div class="sb-brand-text">
              <div class="sb-brand-name">Agy Go</div>
              <div class="sb-brand-state" id="sb-state">
                <span class="s-dot"></span><span>连接中…</span>
              </div>
            </div>
          </div>
          <div class="sb-top-actions">
            <button type="button" class="icon-btn" id="btn-new-global" title="新建对话">${Icons.plus(15)}</button>
            <button type="button" class="icon-btn" id="btn-pairing" title="手机配对与设备">${Icons.qr(15)}</button>
            <button type="button" class="icon-btn" id="btn-settings" title="插件与工作台设置">${Icons.settings(14)}</button>
            <button type="button" class="icon-btn" id="btn-refresh" title="刷新工作区">${Icons.refresh(14)}</button>
          </div>
        </div>

        <div class="sb-search-wrap">
          <label class="sb-search">
            ${Icons.search(13)}
            <input type="search" id="sb-search-input" placeholder="筛选项目或会话 (⌘K)" autocomplete="off" />
          </label>
          <div class="sb-section-bar">
            <span class="sb-section-label">工作区项目</span>
            <button type="button" class="sb-add-proj-btn" id="btn-add-project" title="打开已有文件夹或新建项目">
              ${Icons.folderPlus(13)}<span>添加项目</span>
            </button>
          </div>
        </div>

        <div class="sb-tree" id="sb-tree"></div>
        <div class="sb-footer" id="sb-footer"></div>
      </aside>

      <main class="wb-main">
        <header class="main-header" id="main-header"></header>

        <div class="main-body">
          <section class="main-body" id="chat-pane">
            <div class="timeline-scroll" id="timeline-scroll">
              <div class="timeline-inner" id="timeline-inner"></div>
            </div>
            <button type="button" class="scroll-bottom-btn" id="scroll-bottom-btn" hidden>
              ${Icons.arrowDown(13)}<span>回到底部</span>
            </button>
            <div class="approval-zone" id="approval-zone"></div>
            <div class="composer-zone" id="composer-zone">
              <div class="composer-shell" id="composer-shell">
                <div class="ac-popover" id="ac-popover" role="listbox" hidden></div>
                <div class="draft-refs" id="draft-refs"></div>
                <div class="draft-attachments" id="draft-attachments"></div>
                <textarea
                  id="composer-input"
                  class="composer-input"
                  rows="1"
                  placeholder="继续对话，输入 @ 提及文件/插件、/ 调用技能，或粘贴截图…"
                ></textarea>
                <div class="composer-bar">
                  <div class="composer-controls">
                    <select id="model-select" class="compact-select" aria-label="选择模型"></select>
                    <select id="effort-select" class="compact-select" aria-label="选择思考深度"></select>
                    <button type="button" class="icon-btn" id="btn-trigger-at" title="提及文件、目录、MCP/插件或规则 (@)">${Icons.at(14)}</button>
                    <button type="button" class="icon-btn" id="btn-trigger-slash" title="插入斜杠命令或技能 (/)">${Icons.slash(14)}</button>
                    <button type="button" class="icon-btn" id="btn-attach-img" title="添加图片附件">${Icons.image(15)}</button>
                    <input type="file" id="file-input" accept="image/*" multiple hidden />
                  </div>
                  <div class="composer-right">
                    <span class="composer-hint">Enter 发送 · Shift+Enter 换行</span>
                    <button type="button" class="send-btn" id="btn-send" title="发送消息">${Icons.send(15)}</button>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section class="diff-pane" id="diff-pane" hidden>
            <div class="diff-files" id="diff-files"></div>
            <div class="diff-content-wrap" id="diff-content"></div>
          </section>
        </div>
      </main>

      <dialog class="wb-dialog" id="pairing-dialog" aria-label="手机端配对与设备管理">
        <div class="dlg-head">
          <h2 class="dlg-title">手机端配对与连接状态</h2>
          <button type="button" class="icon-btn" id="btn-close-pairing" title="关闭">${Icons.x(15)}</button>
        </div>
        <div class="dlg-body" id="pairing-body"></div>
      </dialog>

      <dialog class="wb-dialog wb-settings-dialog" id="settings-dialog" aria-label="工作台与插件设置">
        <div class="dlg-head">
          <h2 class="dlg-title">工作台与插件设置</h2>
          <button type="button" class="icon-btn" id="btn-close-settings" title="关闭">${Icons.x(15)}</button>
        </div>
        <div class="dlg-body" id="settings-body"></div>
      </dialog>

      <dialog class="wb-dialog wb-project-dialog" id="project-dialog" aria-label="添加或新建项目">
        <div class="dlg-head">
          <h2 class="dlg-title">添加或新建项目</h2>
          <button type="button" class="icon-btn" id="btn-close-project" title="关闭">${Icons.x(15)}</button>
        </div>
        <div class="dlg-body" id="project-body"></div>
      </dialog>

      <dialog class="wb-dialog wb-lightbox" id="lightbox-dialog" aria-label="图片预览">
        <img id="lightbox-img" alt="附件大图预览" />
      </dialog>

      <div class="wb-toast" id="wb-toast" role="status" aria-live="polite"></div>
    </div>
  `;

  shellEl = document.getElementById("wb-shell")!;
  sbBrandMarkEl = document.getElementById("sb-brand-mark")!;
  sbStateEl = document.getElementById("sb-state")!;
  sbTreeEl = document.getElementById("sb-tree")!;
  sbFooterEl = document.getElementById("sb-footer")!;
  searchInputEl = document.getElementById("sb-search-input") as HTMLInputElement;
  headerEl = document.getElementById("main-header")!;
  chatPaneEl = document.getElementById("chat-pane")!;
  timelineScrollEl = document.getElementById("timeline-scroll")!;
  timelineInnerEl = document.getElementById("timeline-inner")!;
  scrollBottomBtn = document.getElementById("scroll-bottom-btn") as HTMLButtonElement;
  approvalZoneEl = document.getElementById("approval-zone")!;
  composerZoneEl = document.getElementById("composer-zone")!;
  composerShellEl = document.getElementById("composer-shell")!;
  acPopoverEl = document.getElementById("ac-popover")!;
  draftRefsEl = document.getElementById("draft-refs")!;
  draftAttEl = document.getElementById("draft-attachments")!;
  composerInputEl = document.getElementById("composer-input") as HTMLTextAreaElement;
  modelSelectEl = document.getElementById("model-select") as HTMLSelectElement;
  effortSelectEl = document.getElementById("effort-select") as HTMLSelectElement;
  sendBtnEl = document.getElementById("btn-send") as HTMLButtonElement;
  fileInputEl = document.getElementById("file-input") as HTMLInputElement;
  diffPaneEl = document.getElementById("diff-pane")!;
  diffFilesEl = document.getElementById("diff-files")!;
  diffContentEl = document.getElementById("diff-content")!;
  pairingDialogEl = document.getElementById("pairing-dialog") as HTMLDialogElement;
  pairingBodyEl = document.getElementById("pairing-body")!;
  settingsDialogEl = document.getElementById("settings-dialog") as HTMLDialogElement;
  settingsBodyEl = document.getElementById("settings-body")!;
  projectDialogEl = document.getElementById("project-dialog") as HTMLDialogElement;
  projectBodyEl = document.getElementById("project-body")!;
  lightboxDialogEl = document.getElementById("lightbox-dialog") as HTMLDialogElement;
  lightboxImgEl = document.getElementById("lightbox-img") as HTMLImageElement;
  toastEl = document.getElementById("wb-toast")!;

  bindStaticEvents();
  renderSelectors();
  renderSkeletonSidebar();
}

function bindStaticEvents() {
  document.getElementById("wb-backdrop")!.addEventListener("click", () => setDrawer(false));

  document.getElementById("btn-new-global")!.addEventListener("click", () => {
    const conv = getActiveConv();
    const targetProj = conv?.projectId || projects[0]?.id || "outside-of-project";
    void handleCreateConversation(targetProj);
  });

  document.getElementById("btn-add-project")!.addEventListener("click", () => {
    void openProjectDialog("existing");
  });

  document.getElementById("btn-pairing")!.addEventListener("click", () => openPairingDialog());
  document.getElementById("btn-close-pairing")!.addEventListener("click", () => pairingDialogEl.close());
  pairingDialogEl.addEventListener("click", (e) => {
    if (e.target === pairingDialogEl) pairingDialogEl.close();
  });

  document.getElementById("btn-settings")!.addEventListener("click", () => void openSettingsDialog());
  document.getElementById("btn-close-settings")!.addEventListener("click", () => settingsDialogEl.close());
  settingsDialogEl.addEventListener("click", (e) => {
    if (e.target === settingsDialogEl) settingsDialogEl.close();
  });

  document.getElementById("btn-close-project")!.addEventListener("click", () => projectDialogEl.close());
  projectDialogEl.addEventListener("click", (e) => {
    if (e.target === projectDialogEl) projectDialogEl.close();
  });

  lightboxDialogEl.addEventListener("click", () => lightboxDialogEl.close());

  document.getElementById("btn-refresh")!.addEventListener("click", () => {
    void refreshFullSnapshot(true);
    showToast("正在同步最新工作区与配额…");
  });

  searchInputEl.addEventListener("input", () => {
    searchQuery = searchInputEl.value.trim().toLowerCase();
    renderSidebarTree();
  });

  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (window.innerWidth <= 760) setDrawer(true);
      searchInputEl.focus();
      searchInputEl.select();
    } else if (e.key === "Escape") {
      if (acState.open) {
        closeAutocomplete();
        return;
      }
      if (drawerOpen) setDrawer(false);
      if (renamingConvId) {
        renamingConvId = null;
        renderHeader();
      }
    }
  });

  document.addEventListener("mousedown", (e) => {
    if (!acState.open) return;
    const target = e.target as Node | null;
    if (!target || !document.contains(target)) return;
    if (!composerShellEl.contains(target)) {
      closeAutocomplete();
    }
  });

  // Sticky bottom tracking
  timelineScrollEl.addEventListener("scroll", () => {
    const dist = timelineScrollEl.scrollHeight - timelineScrollEl.scrollTop - timelineScrollEl.clientHeight;
    stickToBottom = dist < 56;
    scrollBottomBtn.hidden = stickToBottom;
  });

  scrollBottomBtn.addEventListener("click", () => {
    stickToBottom = true;
    scrollBottomBtn.hidden = true;
    timelineScrollEl.scrollTo({ top: timelineScrollEl.scrollHeight, behavior: "smooth" });
  });

  // Composer auto-resize, @ / autocomplete detection & Enter submit
  composerInputEl.addEventListener("input", () => {
    composerInputEl.style.height = "auto";
    composerInputEl.style.height = `${Math.min(180, Math.max(40, composerInputEl.scrollHeight))}px`;
    updateSendButton();
    detectAutocompleteTrigger();
  });

  composerInputEl.addEventListener("click", () => detectAutocompleteTrigger());
  composerInputEl.addEventListener("keyup", (e) => {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
      detectAutocompleteTrigger();
    }
  });

  composerInputEl.addEventListener("keydown", (e) => {
    if (acState.open && !e.isComposing) {
      const count = getCurrentAutocompleteItemsCount();
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (count > 0) {
          acState.activeIndex = (acState.activeIndex + 1) % count;
          renderAutocompletePopover();
        }
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (count > 0) {
          acState.activeIndex = (acState.activeIndex - 1 + count) % count;
          renderAutocompletePopover();
        }
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (count > 0) {
          e.preventDefault();
          applyAutocompleteSelection(acState.activeIndex);
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          closeAutocomplete();
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeAutocomplete();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void handleComposerAction();
    }
  });

  document.getElementById("btn-trigger-at")!.addEventListener("click", () => insertComposerTrigger("@"));
  document.getElementById("btn-trigger-slash")!.addEventListener("click", () => insertComposerTrigger("/"));

  // Prevent textarea blur & outside-click close when clicking inside autocomplete popover
  acPopoverEl.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const target = e.target as HTMLElement;
    const catBtn = target.closest<HTMLButtonElement>("[data-ac-cat]");
    if (catBtn) {
      acState.category = catBtn.dataset.acCat || "all";
      acState.activeIndex = 0;
      if (acState.mode === "at") {
        void fetchAtSuggestions(acState.query, acState.category);
      } else {
        renderAutocompletePopover();
      }
      return;
    }
    const itemBtn = target.closest<HTMLButtonElement>("[data-ac-idx]");
    if (itemBtn) {
      const idx = Number(itemBtn.dataset.acIdx || 0);
      applyAutocompleteSelection(idx);
    }
  });

  // Sync hover highlight with activeIndex without re-rendering DOM so mouse + Enter stay unified
  acPopoverEl.addEventListener("mousemove", (e) => {
    if (!acState.open) return;
    const itemBtn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-ac-idx]");
    if (!itemBtn) return;
    const idx = Number(itemBtn.dataset.acIdx);
    if (Number.isNaN(idx) || idx === acState.activeIndex) return;
    acState.activeIndex = idx;
    acPopoverEl.querySelectorAll<HTMLButtonElement>(".ac-item").forEach((el) => {
      const isAct = Number(el.dataset.acIdx) === idx;
      el.classList.toggle("is-active", isAct);
      el.setAttribute("aria-selected", String(isAct));
    });
  });

  // Delegated sidebar tree interactions (bound once so incremental updates never churn listeners or hover state)
  sbTreeEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const retryBtn = target.closest<HTMLButtonElement>("#btn-retry-conn");
    if (retryBtn) {
      void refreshFullSnapshot(true);
      return;
    }

    const pinBtn = target.closest<HTMLButtonElement>("[data-pin-conv]");
    if (pinBtn) {
      e.stopPropagation();
      const cid = pinBtn.dataset.pinConv!;
      const conv = conversations.find((c) => c.id === cid);
      if (conv) void handleUpdateConv(cid, { pinned: !conv.pinned });
      return;
    }

    const renameBtn = target.closest<HTMLButtonElement>("[data-rename-conv]");
    if (renameBtn) {
      e.stopPropagation();
      const cid = renameBtn.dataset.renameConv!;
      void selectConversation(cid).then(() => {
        renamingConvId = cid;
        renderHeader();
      });
      return;
    }

    const delBtn = target.closest<HTMLButtonElement>("[data-del-conv]");
    if (delBtn) {
      e.stopPropagation();
      const cid = delBtn.dataset.delConv!;
      if (confirmingDeleteId !== cid) {
        confirmingDeleteId = cid;
        renderSidebarTree();
        showToast("再次点击确认删除该会话");
        window.setTimeout(() => {
          if (confirmingDeleteId === cid) {
            confirmingDeleteId = null;
            renderSidebarTree();
          }
        }, 4000);
        return;
      }
      confirmingDeleteId = null;
      void handleDeleteConv(cid);
      return;
    }

    const toggleProjBtn = target.closest<HTMLButtonElement>("[data-toggle-proj]");
    if (toggleProjBtn) {
      const pid = toggleProjBtn.dataset.toggleProj!;
      if (collapsedProjects.has(pid)) collapsedProjects.delete(pid);
      else collapsedProjects.add(pid);
      saveCollapsedProjects();
      renderSidebarTree();
      return;
    }

    const newInProjBtn = target.closest<HTMLButtonElement>("[data-new-in-proj]");
    if (newInProjBtn) {
      const pid = newInProjBtn.dataset.newInProj!;
      collapsedProjects.delete(pid);
      saveCollapsedProjects();
      void handleCreateConversation(pid);
      return;
    }

    const selectBtn = target.closest<HTMLButtonElement>("[data-select-conv]");
    if (selectBtn) {
      const cid = selectBtn.dataset.selectConv!;
      confirmingDeleteId = null;
      void selectConversation(cid);
      setDrawer(false);
    }
  });

  draftRefsEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-rm-ref]");
    if (!btn) return;
    const idx = Number(btn.dataset.rmRef);
    if (!Number.isNaN(idx) && idx >= 0 && idx < draftReferences.length) {
      draftReferences.splice(idx, 1);
      renderDraftReferences();
      updateSendButton();
    }
  });

  // Paste image into composer
  composerInputEl.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith("image/")) {
        const f = items[i].getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addImageFiles(files);
    }
  });

  // Drag & drop images onto composer
  composerShellEl.addEventListener("dragover", (e) => {
    e.preventDefault();
    composerShellEl.classList.add("is-dragover");
  });
  composerShellEl.addEventListener("dragleave", () => {
    composerShellEl.classList.remove("is-dragover");
  });
  composerShellEl.addEventListener("drop", (e) => {
    e.preventDefault();
    composerShellEl.classList.remove("is-dragover");
    const files = Array.from(e.dataTransfer?.files || []).filter((f) => f.type.startsWith("image/"));
    if (files.length > 0) void addImageFiles(files);
  });

  document.getElementById("btn-attach-img")!.addEventListener("click", () => fileInputEl.click());
  fileInputEl.addEventListener("change", () => {
    const files = Array.from(fileInputEl.files || []);
    fileInputEl.value = "";
    if (files.length > 0) void addImageFiles(files);
  });

  modelSelectEl.addEventListener("change", () => {
    selectedModel = modelSelectEl.value;
    const conv = getActiveConv();
    if (conv) {
      void transport.rpc("UpdateConversation", { conversationId: conv.id, model: selectedModel });
    }
  });

  effortSelectEl.addEventListener("change", () => {
    selectedEffort = effortSelectEl.value;
    const conv = getActiveConv();
    if (conv) {
      void transport.rpc("UpdateConversation", { conversationId: conv.id, effort: selectedEffort });
    }
  });

  sendBtnEl.addEventListener("click", () => void handleComposerAction());

  // Delegated timeline events (copy code block, image lightbox, jump to Diff tab)
  timelineInnerEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const copyBtn = target.closest<HTMLButtonElement>("[data-copy-code]");
    if (copyBtn) {
      const code = decodeURIComponent(copyBtn.dataset.copyCode || "");
      void copyText(code, "已复制代码块").then((ok) => {
        if (ok) {
          copyBtn.innerHTML = `${Icons.check(12)}<span>已复制</span>`;
          window.setTimeout(() => {
            copyBtn.innerHTML = `${Icons.copy(12)}<span>复制</span>`;
          }, 1500);
        }
      });
      return;
    }

    const imgBtn = target.closest<HTMLButtonElement>("[data-lightbox-src]");
    if (imgBtn) {
      const src = imgBtn.dataset.lightboxSrc || "";
      if (src) {
        lightboxImgEl.src = src;
        lightboxDialogEl.showModal();
      }
      return;
    }

    const openDiffBtn = target.closest<HTMLButtonElement>("[data-open-diff]");
    if (openDiffBtn) {
      void switchTab("diff");
      return;
    }
  });

  // Delegated draft attachment remove
  draftAttEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-rm-draft]");
    if (!btn) return;
    const idx = draftAttachments.findIndex((a) => a.id === btn.dataset.rmDraft);
    if (idx >= 0) {
      draftAttachments.splice(idx, 1);
      renderDraftAttachments();
      updateSendButton();
    }
  });
}

function setDrawer(open: boolean) {
  drawerOpen = open;
  shellEl.classList.toggle("is-drawer-open", open);
}

// ---- Renderers ----

function renderSkeletonSidebar() {
  sbTreeEl.innerHTML = Array.from({ length: 4 })
    .map(
      () => `
      <div style="padding:10px 8px;display:flex;flex-direction:column;gap:7px">
        <div class="skeleton-line" style="width:52%"></div>
        <div class="skeleton-line" style="width:86%;height:10px"></div>
        <div class="skeleton-line" style="width:72%;height:10px"></div>
      </div>`
    )
    .join("");
}

function renderSidebarStatus() {
  if (!bridgeStatus || !bridgeStatus.ok) {
    sbStateEl.innerHTML = `<span class="s-dot is-error"></span><span>Bridge 未连接</span>`;
    return;
  }
  const activeRuns = conversations.filter(
    (c) => c.runState === "RUN_STATE_RUNNING" || c.runState === "RUN_STATE_WAITING_APPROVAL"
  ).length;
  const label = activeRuns > 0
    ? `CLI 运行中 · ${activeRuns}`
    : `已同步 · ${conversations.length} 会话`;
  sbStateEl.innerHTML = `<span class="s-dot ${activeRuns > 0 ? "is-running" : "is-online"}"></span><span>${escapeHtml(label)}</span>`;
}

function renderSidebarTree() {
  renderSidebarStatus();

  if (!bridgeStatus?.ok && projects.length === 0) {
    const errHtml = `
      <div class="empty-state" style="padding:24px 12px">
        <p class="empty-desc">无法连接本地 Bridge (127.0.0.1:47831)，请确认 Agy Go Bridge 正在运行。</p>
        <button type="button" class="btn" id="btn-retry-conn">重试连接</button>
      </div>`;
    if (errHtml !== lastSidebarHtml) {
      lastSidebarHtml = errHtml;
      sbTreeEl.innerHTML = errHtml;
    }
    return;
  }

  // Group conversations by projectId
  const convByProj = new Map<string, ConversationItem[]>();
  for (const c of conversations) {
    if (c.archived) continue;
    const p = getProjectById(c.projectId);
    if (searchQuery) {
      const hay = `${c.title} ${c.summary} ${p?.name || ""} ${p?.rootPath || ""}`.toLowerCase();
      if (!hay.includes(searchQuery)) continue;
    }
    const list = convByProj.get(c.projectId) || [];
    list.push(c);
    convByProj.set(c.projectId, list);
  }

  // Default collapse older projects once on first load so sidebar stays tidy
  if (!initializedCollapse && projects.length > 0) {
    initializedCollapse = true;
    const activeConv = getActiveConv();
    projects.forEach((p, idx) => {
      const hasActive = activeConv?.projectId === p.id;
      const hasRunning = (convByProj.get(p.id) || []).some((c) => c.runState === "RUN_STATE_RUNNING");
      if (idx >= 3 && !hasActive && !hasRunning) {
        collapsedProjects.add(p.id);
      }
    });
    saveCollapsedProjects();
  }

  const orderedProjects = projects.filter((p) => {
    if (!searchQuery) return true;
    return (convByProj.get(p.id)?.length || 0) > 0 || p.name.toLowerCase().includes(searchQuery);
  });

  if (orderedProjects.length === 0) {
    const emptyHtml = `
      <div class="empty-state" style="padding:28px 12px">
        <p class="empty-desc">${searchQuery ? "没有匹配的项目或会话" : "暂无 CLI 会话，点击上方 + 发起新对话"}</p>
      </div>`;
    if (emptyHtml !== lastSidebarHtml) {
      lastSidebarHtml = emptyHtml;
      sbTreeEl.innerHTML = emptyHtml;
    }
    return;
  }

  const nextHtml = orderedProjects
    .map((proj) => {
      const list = convByProj.get(proj.id) || [];
      const isCollapsed = !searchQuery && collapsedProjects.has(proj.id);
      const dirtyHtml = proj.dirtyFileCount > 0
        ? `<span class="proj-dirty num" title="${proj.dirtyFileCount} 个未提交改动">${proj.dirtyFileCount}</span>`
        : "";
      const convRowsHtml = isCollapsed
        ? ""
        : `<div class="conv-list">${
            list.length === 0
              ? `<button type="button" class="conv-empty-add" data-new-in-proj="${escapeHtml(proj.id)}">${Icons.plus(12)}<span>暂无对话，点击发起</span></button>`
              : list
                  .map((c) => {
                    const isSel = c.id === activeConvId;
                    const isConfirm = c.id === confirmingDeleteId;
                    const dotCls = dotClassForState(c.runState);
                    const sub = c.runState === "RUN_STATE_RUNNING" && c.focusText
                      ? c.focusText
                      : (c.runState === "RUN_STATE_WAITING_APPROVAL" ? "等待确认审批…" : "");
                    return `
                      <div class="conv-row ${isSel ? "is-selected" : ""} ${isConfirm ? "is-confirming" : ""}" data-conv-id="${escapeHtml(c.id)}">
                        <button type="button" class="conv-main-btn" data-select-conv="${escapeHtml(c.id)}">
                          <span class="s-dot ${dotCls}"></span>
                          <span class="conv-copy">
                            <span class="conv-title-line">
                              ${c.pinned ? `<span style="color:var(--accent)">${Icons.pin(11)}</span>` : ""}
                              <span class="conv-title">${escapeHtml(c.title || "未命名对话")}</span>
                            </span>
                            ${sub ? `<div class="conv-sub">${escapeHtml(sub)}</div>` : ""}
                          </span>
                        </button>
                        <span class="conv-time num">${escapeHtml(relativeTime(c.updatedAtMs))}</span>
                        <span class="conv-actions">
                          <button type="button" class="conv-act-btn ${c.pinned ? "is-pinned" : ""}" data-pin-conv="${escapeHtml(c.id)}" title="${c.pinned ? "取消置顶" : "置顶"}">${Icons.pin(12)}</button>
                          <button type="button" class="conv-act-btn" data-rename-conv="${escapeHtml(c.id)}" title="重命名">${Icons.edit(12)}</button>
                          <button type="button" class="conv-act-btn ${isConfirm ? "is-confirm" : "is-danger"}" data-del-conv="${escapeHtml(c.id)}" title="${isConfirm ? "再次点击确认删除" : "删除会话"}">${isConfirm ? Icons.check(12) : Icons.trash(12)}</button>
                        </span>
                      </div>`;
                  })
                  .join("")
          }</div>`;

      return `
        <div class="proj-group">
          <div class="proj-row">
            <button type="button" class="proj-toggle" data-toggle-proj="${escapeHtml(proj.id)}" aria-expanded="${!isCollapsed}">
              ${isCollapsed ? Icons.chevronRight(12) : Icons.chevronDown(12)}
              ${Icons.folder(13)}
              <span class="proj-name" title="${escapeHtml(proj.rootPath || proj.name)}">${escapeHtml(proj.name)}</span>
              <span class="proj-meta num">${list.length}</span>
              ${dirtyHtml}
            </button>
            <button type="button" class="proj-add-btn" data-new-in-proj="${escapeHtml(proj.id)}" title="在 ${escapeHtml(proj.name)} 新建对话">${Icons.plus(13)}</button>
          </div>
          ${convRowsHtml}
        </div>`;
    })
    .join("");

  if (nextHtml === lastSidebarHtml) return;
  const prevScroll = sbTreeEl.scrollTop;
  lastSidebarHtml = nextHtml;
  sbTreeEl.innerHTML = nextHtml;
  sbTreeEl.scrollTop = prevScroll;
}

function renderQuotaFooter() {
  if (!quota || quota.groups.length === 0) {
    sbFooterEl.innerHTML = `
      <div class="quota-head" style="margin-bottom:0">
        <span class="quota-plan">${escapeHtml(bridgeStatus?.hostName || "Mac 主机")} · v${escapeHtml(bridgeStatus?.agyVersion || "1.6")}</span>
        <span style="font-size:11px;color:var(--fg-tertiary)">${(bridgeStatus?.pairedDevices || []).length} 台设备</span>
      </div>`;
    return;
  }

  const rows: string[] = [];
  for (const g of quota.groups.slice(0, 2)) {
    const shortGroup = g.id === "gemini" ? "Gemini" : g.name.split(" ")[0];
    const weekly = g.buckets.find((b) => b.window === "weekly") || g.buckets[0];
    const fiveH = g.buckets.find((b) => b.window === "5h");
    const pctW = Math.round((weekly?.remainingFraction ?? 0) * 100);
    const pct5 = fiveH ? Math.round(fiveH.remainingFraction * 100) : null;
    const fillCls = pctW <= 12 ? "is-crit" : pctW <= 30 ? "is-low" : "";
    rows.push(`
      <div class="quota-item">
        <div class="quota-meta">
          <span>${escapeHtml(shortGroup)}</span>
          <span class="num">周 ${pctW}%${pct5 !== null ? ` · 5h ${pct5}%` : ""}</span>
        </div>
        <div class="quota-track">
          <div class="quota-fill ${fillCls}" style="width:${pctW}%"></div>
        </div>
      </div>`);
  }

  sbFooterEl.innerHTML = `
    <div class="quota-head">
      <span class="quota-plan">${escapeHtml(quota.planName || "Antigravity")}${quota.maskedEmail ? ` · ${escapeHtml(quota.maskedEmail)}` : ""}</span>
      <span style="font-size:11px;color:var(--fg-tertiary)" class="num">${(bridgeStatus?.pairedDevices || []).length} 设备</span>
    </div>
    <div class="quota-list">${rows.join("")}</div>`;
}

function renderHeader() {
  const conv = getActiveConv();
  const proj = conv ? getProjectById(conv.projectId) : null;
  // Never clobber an active inline rename input during background workspace refreshes
  if (conv && renamingConvId === conv.id && headerEl.querySelector("#mh-rename-input")) {
    return;
  }

  if (!conv) {
    headerEl.innerHTML = `
      <div class="mh-left">
        <button type="button" class="icon-btn mh-drawer-btn" id="btn-open-drawer" title="打开会话列表">${Icons.menu(16)}</button>
        <div class="mh-title-wrap">
          <h1 class="mh-title">Agy Go 桌面工作台</h1>
          <div class="mh-sub"><span class="mh-sub-item">选择左侧任意手机端 CLI 会话，或点击 + 发起新对话</span></div>
        </div>
      </div>
      <div class="mh-right">
        <button type="button" class="action-chip" id="hdr-pairing">${Icons.qr(14)}<span class="chip-label">配对</span></button>
      </div>`;
    headerEl.querySelector("#btn-open-drawer")?.addEventListener("click", () => setDrawer(true));
    headerEl.querySelector("#hdr-pairing")?.addEventListener("click", () => openPairingDialog());
    return;
  }

  const isRenaming = renamingConvId === conv.id;
  const dirtyBadge = proj && proj.dirtyFileCount > 0
    ? `<span class="seg-badge num">${proj.dirtyFileCount}</span>`
    : "";

  headerEl.innerHTML = `
    <div class="mh-left">
      <button type="button" class="icon-btn mh-drawer-btn" id="btn-open-drawer" title="打开会话列表">${Icons.menu(16)}</button>
      <div class="mh-title-wrap">
        <div class="mh-title-row">
          ${
            isRenaming
              ? `<input type="text" class="mh-rename-input" id="mh-rename-input" value="${escapeHtml(conv.title)}" />`
              : `<h1 class="mh-title" title="${escapeHtml(conv.title)}">${escapeHtml(conv.title)}</h1>
                 <button type="button" class="icon-btn" id="btn-inline-rename" title="重命名会话" style="width:24px;height:24px">${Icons.edit(12)}</button>`
          }
        </div>
        <div class="mh-sub">
          <span class="mh-sub-item">${Icons.folder(12)}<span>${escapeHtml(proj?.name || "自由对话")}</span></span>
          ${proj?.gitBranch ? `<span class="mh-sub-item mh-sub-extra">${Icons.branch(11)}<span>${escapeHtml(proj.gitBranch)}</span></span>` : ""}
          <span class="mh-sub-item mh-sub-extra num" title="原生单会话 CLI UUID">${escapeHtml(conv.id.slice(0, 8))}</span>
        </div>
      </div>
    </div>

    <div class="mh-right">
      <div class="seg-tabs" role="tablist" aria-label="视图切换">
        <button type="button" role="tab" class="seg-tab ${activeTab === "chat" ? "is-active" : ""}" data-tab="chat" aria-selected="${activeTab === "chat"}">
          ${Icons.chat(13)}<span>对话</span>
        </button>
        <button type="button" role="tab" class="seg-tab ${activeTab === "diff" ? "is-active" : ""}" data-tab="diff" aria-selected="${activeTab === "diff"}">
          ${Icons.diff(13)}<span>Diff</span>${dirtyBadge}
        </button>
      </div>
      <button type="button" class="action-chip" id="btn-open-term" title="在 macOS 终端中运行 agy --server -r 接管">
        ${Icons.terminal(13)}<span class="chip-label">终端接管</span>
      </button>
      <button type="button" class="action-chip" id="btn-export-desktop" title="将完整上下文导出到 Antigravity 桌面原生列表">
        ${Icons.exportDesktop(13)}<span class="chip-label">导出桌面</span>
      </button>
    </div>`;

  headerEl.querySelector("#btn-open-drawer")?.addEventListener("click", () => setDrawer(true));

  if (isRenaming) {
    const inp = headerEl.querySelector<HTMLInputElement>("#mh-rename-input");
    if (inp) {
      inp.focus();
      inp.select();
      const commit = () => {
        const next = inp.value.trim();
        renamingConvId = null;
        if (next && next !== conv.title) {
          void handleUpdateConv(conv.id, { title: next });
        } else {
          renderHeader();
        }
      };
      inp.addEventListener("blur", commit);
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          renamingConvId = null;
          renderHeader();
        }
      });
    }
  } else {
    headerEl.querySelector("#btn-inline-rename")?.addEventListener("click", () => {
      renamingConvId = conv.id;
      renderHeader();
    });
  }

  headerEl.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.tab === "diff" ? "diff" : "chat";
      void switchTab(next);
    });
  });

  headerEl.querySelector("#btn-open-term")?.addEventListener("click", () => void handleOpenTerminal(conv));
  headerEl.querySelector("#btn-export-desktop")?.addEventListener("click", () => void handleExportToDesktop(conv));
}

function renderSelectors() {
  const uniqueModels = Array.from(new Set([...availableModels, selectedModel].filter(Boolean)));
  modelSelectEl.innerHTML = uniqueModels
    .map((m) => `<option value="${escapeHtml(m)}" ${m === selectedModel ? "selected" : ""}>${escapeHtml(m)}</option>`)
    .join("");

  effortSelectEl.innerHTML = EFFORTS.map(
    (e) => `<option value="${e.id}" ${e.id === selectedEffort ? "selected" : ""}>${e.label}</option>`
  ).join("");
}

function renderDraftReferences() {
  draftRefsEl.innerHTML = draftReferences
    .map((ref, idx) => {
      const ico =
        ref.kind === "folder" ? Icons.folder(12) :
        ref.kind === "mcp" ? Icons.plug(12) :
        ref.kind === "rule" ? Icons.book(12) :
        ref.kind === "conversation" ? Icons.chat(12) :
        ref.kind === "terminal" ? Icons.terminal(12) :
        Icons.file(12);
      return `
        <span class="draft-ref-chip" title="${escapeHtml(`${ref.kind}: ${ref.value}`)}">
          ${ico}
          <span class="draft-ref-label">${escapeHtml(ref.displayLabel)}</span>
          <button type="button" class="icon-btn" style="width:18px;height:18px;color:inherit" data-rm-ref="${idx}" title="移除引用">${Icons.x(11)}</button>
        </span>`;
    })
    .join("");
}

function renderDraftAttachments() {
  draftAttEl.innerHTML = draftAttachments
    .map(
      (a) => `
      <span class="draft-att">
        <img src="${a.previewUrl}" alt="${escapeHtml(a.fileName)}" />
        <span class="draft-att-name">${escapeHtml(a.fileName)}</span>
        <button type="button" class="icon-btn" style="width:18px;height:18px" data-rm-draft="${escapeHtml(a.id)}" title="移除">${Icons.x(11)}</button>
      </span>`
    )
    .join("");
}

function updateSendButton() {
  const conv = getActiveConv();
  const isRunning = conv?.runState === "RUN_STATE_RUNNING" || conv?.runState === "RUN_STATE_CANCELLING";
  if (isRunning) {
    sendBtnEl.classList.add("is-stop");
    sendBtnEl.innerHTML = Icons.stop(13);
    sendBtnEl.title = "中止当前任务";
    sendBtnEl.disabled = false;
  } else {
    sendBtnEl.classList.remove("is-stop");
    sendBtnEl.innerHTML = Icons.send(15);
    sendBtnEl.title = "发送消息 (Enter)";
    const hasContent = composerInputEl.value.trim().length > 0 || draftAttachments.length > 0;
    sendBtnEl.disabled = isSubmitting || !hasContent;
  }
}

function renderApprovalBar(approval: ApprovalItem | null) {
  if (!approval) {
    approvalZoneEl.innerHTML = "";
    return;
  }
  const isHigh = approval.riskLevel === "RISK_LEVEL_HIGH";
  approvalZoneEl.innerHTML = `
    <div class="approval-bar ${isHigh ? "is-high" : ""}">
      <div class="approval-head">
        <span class="approval-title">${Icons.shield(15)}<span>${escapeHtml(approval.title || `允许执行 ${approval.toolName}？`)}</span></span>
        <span class="risk-tag">${isHigh ? "高风险操作" : "等待审批"}</span>
      </div>
      <div class="approval-cmd">${escapeHtml(approval.commandOrTarget)}</div>
      <div class="approval-actions">
        <button type="button" class="btn btn-danger" data-apr-dec="APPROVAL_DECISION_DENY">拒绝</button>
        <button type="button" class="btn" data-apr-dec="APPROVAL_DECISION_APPROVE_ALWAYS">始终允许</button>
        <button type="button" class="btn btn-primary" data-apr-dec="APPROVAL_DECISION_APPROVE_ONCE">允许一次</button>
      </div>
    </div>`;

  approvalZoneEl.querySelectorAll<HTMLButtonElement>("[data-apr-dec]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dec = btn.dataset.aprDec!;
      void handleSubmitApproval(approval.approvalId, dec);
    });
  });
}

function renderTimeline() {
  const conv = getActiveConv();
  if (!conv) {
    lastTimelineRenderKey = "";
    approvalZoneEl.innerHTML = "";
    composerZoneEl.hidden = true;
    timelineInnerEl.innerHTML = `
      <div class="empty-state">
        <div class="sb-brand-mark" id="empty-brand-mark" style="width:48px;height:48px;border-radius:12px">${Icons.brand(desktopPluginIconStyle, 48, "empty_brand")}</div>
        <h2 class="empty-title">手机与桌面，共享同一原生会话</h2>
        <p class="empty-desc">所有对话均由本机 Antigravity CLI 单引擎驱动，单一 UUID 完整保留上下文与模型精度，与 iPhone 端实时流式同步。</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" id="empty-new-btn">${Icons.plus(14)}<span>新建对话</span></button>
          <button type="button" class="btn" id="empty-proj-btn">${Icons.folderPlus(14)}<span>添加/新建项目</span></button>
          <button type="button" class="btn" id="empty-pair-btn">${Icons.qr(14)}<span>手机扫码配对</span></button>
        </div>
      </div>`;
    timelineInnerEl.querySelector("#empty-new-btn")?.addEventListener("click", () => {
      void handleCreateConversation(projects[0]?.id || "outside-of-project");
    });
    timelineInnerEl.querySelector("#empty-proj-btn")?.addEventListener("click", () => void openProjectDialog("existing"));
    timelineInnerEl.querySelector("#empty-pair-btn")?.addEventListener("click", () => openPairingDialog());
    return;
  }

  composerZoneEl.hidden = false;
  const events = eventsByConv.get(conv.id) || [];

  if (loadingEventsConvId === conv.id && events.length === 0) {
    lastTimelineRenderKey = "";
    timelineInnerEl.innerHTML = `
      <div style="padding:24px 0;display:flex;flex-direction:column;gap:14px">
        <div class="skeleton-line" style="width:42%;height:14px;align-self:flex-end"></div>
        <div class="skeleton-line" style="width:76%;height:14px"></div>
        <div class="skeleton-line" style="width:64%;height:14px"></div>
      </div>`;
    renderApprovalBar(null);
    updateSendButton();
    return;
  }

  const { entries, pendingApproval } = buildTimeline(events);
  renderApprovalBar(pendingApproval);
  updateSendButton();

  // Preserve open <details> state across streaming refreshes
  const openDetailKeys = new Set<string>();
  timelineInnerEl.querySelectorAll<HTMLDetailsElement>("details[data-det-key][open]").forEach((d) => {
    if (d.dataset.detKey) openDetailKeys.add(d.dataset.detKey);
  });

  if (entries.length === 0) {
    lastTimelineRenderKey = "";
    const proj = getProjectById(conv.projectId);
    timelineInnerEl.innerHTML = `
      <div class="empty-state">
        <h2 class="empty-title">${escapeHtml(conv.title || "新对话")}</h2>
        <p class="empty-desc">工作区：${escapeHtml(proj?.rootPath || "自由对话")}。在下方输入任务指令，桌面与 iPhone 将毫秒级同步执行过程。</p>
      </div>`;
    return;
  }

  const htmlParts: string[] = [];

  for (const item of entries) {
    if (item.kind === "user") {
      const attHtml =
        item.attachments && item.attachments.length > 0
          ? `<div class="msg-attachments">${item.attachments
              .map((att) => {
                const cached = att.path ? imageCache.get(att.path) : undefined;
                if (cached) {
                  return `<button type="button" class="msg-att-thumb" data-lightbox-src="${escapeHtml(cached)}" title="点击查看大图"><img src="${escapeHtml(cached)}" alt="${escapeHtml(att.fileName)}" /></button>`;
                }
                if (att.path && !imageLoading.has(att.path)) {
                  void loadAttachmentImage(att.path, conv.projectId, conv.id);
                }
                return `<span class="msg-att-thumb"><span class="msg-att-placeholder">${Icons.image(13)}<span>${escapeHtml(att.fileName)}</span></span></span>`;
              })
              .join("")}</div>`
          : "";
      htmlParts.push(`
        <div class="msg-user-row">
          <div class="msg-user-bubble">${escapeHtml(item.text || "")}${attHtml}</div>
        </div>`);
      continue;
    }

    if (item.kind === "notice") {
      htmlParts.push(`
        <div class="notice-banner ${item.noticeKind === "error" ? "is-error" : ""}">
          <div class="notice-title">${escapeHtml(item.noticeTitle || "系统通知")}</div>
          <div class="notice-msg">${escapeHtml(item.noticeMessage || "")}</div>
        </div>`);
      continue;
    }

    if (item.kind === "diffSummary") {
      htmlParts.push(`
        <button type="button" class="diff-summary-chip" data-open-diff="1">
          ${Icons.diff(13)}
          <span>工作区变更 <strong class="num">${item.filesChanged}</strong> 个文件</span>
          <span class="c-ins num">+${item.insertions || 0}</span>
          <span class="c-del num">-${item.deletions || 0}</span>
        </button>`);
      continue;
    }

    // Assistant turn
    const subParts: string[] = [];

    if (item.thinking && item.thinking.trim()) {
      const detKey = `think_${item.id}`;
      const isOpen = openDetailKeys.has(detKey);
      subParts.push(`
        <details class="thinking-box" data-det-key="${escapeHtml(detKey)}" ${isOpen ? "open" : ""}>
          <summary>
            ${Icons.spark(13)}
            <span>${item.thinkingCompleted ? "思考过程" : "正在思考…"}</span>
            <span class="num" style="margin-left:auto;color:var(--fg-tertiary)">${item.thinking.length} 字</span>
          </summary>
          <div class="thinking-body">${escapeHtml(item.thinking.trim())}</div>
        </details>`);
    }

    if (item.steps && item.steps.length > 0) {
      const doneCount = item.steps.filter((s) => s.status === "done").length;
      subParts.push(`
        <div class="steps-box">
          <div class="steps-head num">执行步骤 · ${doneCount}/${item.steps.length}</div>
          ${item.steps
            .map((st: StepItem) => {
              const glyph =
                st.status === "done" ? Icons.check(10) :
                st.status === "failed" ? Icons.x(10) :
                st.status === "in_progress" ? "•" : "";
              return `<div class="step-item is-${escapeHtml(st.status)}"><span class="step-marker">${glyph}</span><span>${escapeHtml(st.title)}</span></div>`;
            })
            .join("")}
        </div>`);
    }

    if (item.tools && item.tools.length > 0) {
      subParts.push(`
        <div class="tool-group">
          ${item.tools
            .map((t) => {
              const detKey = `tool_${t.callId}`;
              const isOpen = openDetailKeys.has(detKey);
              const statusLabel =
                t.status === "running" ? "运行中" :
                t.status === "succeeded" ? "完成" :
                t.status === "failed" ? `失败${t.exitCode !== undefined ? ` (${t.exitCode})` : ""}` : "已中止";
              const dur = formatDuration(t.durationMs);
              return `
                <details class="tool-row" data-det-key="${escapeHtml(detKey)}" ${isOpen ? "open" : ""}>
                  <summary>
                    <span class="tool-ico">${Icons.toolCategory(t.category)}</span>
                    <span class="tool-name">${escapeHtml(t.toolName)}</span>
                    <span class="tool-summary">${escapeHtml(t.summary || "")}</span>
                    <span class="tool-meta">
                      ${dur ? `<span class="num">${dur}</span>` : ""}
                      <span class="tool-pill is-${escapeHtml(t.status)}">${statusLabel}</span>
                    </span>
                  </summary>
                  <div class="tool-detail">
                    ${t.argumentsJson && t.argumentsJson !== "{}" ? `<div><div class="tool-detail-label">参数</div><pre class="tool-pre">${escapeHtml(t.argumentsJson)}</pre></div>` : ""}
                    ${t.outputPreview ? `<div><div class="tool-detail-label">输出</div><pre class="tool-pre">${escapeHtml(t.outputPreview)}</pre></div>` : `<div style="font-size:11.5px;color:var(--fg-tertiary)">暂无输出内容</div>`}
                  </div>
                </details>`;
            })
            .join("")}
        </div>`);
    }

    if (item.markdown && item.markdown.trim()) {
      subParts.push(`<div class="md-prose">${renderMarkdown(item.markdown)}</div>`);
    }

    if (subParts.length > 0) {
      htmlParts.push(`<div class="msg-assistant-turn">${subParts.join("")}</div>`);
    }
  }

  if (conv.runState === "RUN_STATE_RUNNING") {
    htmlParts.push(`
      <div class="live-pulse-row">
        <span class="s-dot is-running"></span>
        <span>${escapeHtml(conv.focusText || `${conv.model} 正在执行…`)}</span>
      </div>`);
  }

  const nextHtml = htmlParts.join("");
  const renderKey = `${conv.id}::${nextHtml}`;
  if (renderKey === lastTimelineRenderKey) return;
  lastTimelineRenderKey = renderKey;
  timelineInnerEl.innerHTML = nextHtml;

  if (stickToBottom) {
    timelineScrollEl.scrollTop = timelineScrollEl.scrollHeight;
  }
}

async function loadAttachmentImage(filePath: string, projectId: string, conversationId: string) {
  imageLoading.add(filePath);
  try {
    const res = await transport.readImage({ path: filePath, projectId, conversationId });
    if (res.ok && res.dataUri) {
      imageCache.set(filePath, res.dataUri);
      if (activeConvId === conversationId && activeTab === "chat") {
        renderTimeline();
      }
    }
  } finally {
    imageLoading.delete(filePath);
  }
}

// ---- Diff View ----

async function switchTab(tab: "chat" | "diff") {
  activeTab = tab;
  chatPaneEl.hidden = tab !== "chat";
  diffPaneEl.hidden = tab !== "diff";
  renderHeader();
  if (tab === "diff") {
    await loadWorkspaceDiff();
  }
}

async function loadWorkspaceDiff() {
  const conv = getActiveConv();
  if (!conv) return;
  diffLoading = true;
  renderDiffPane();
  const resp = await transport.rpc<{
    branch: string;
    files: DiffFileSummary[];
    totalInsertions: number;
    totalDeletions: number;
  }>("GetWorkspaceDiff", { projectId: conv.projectId });
  diffLoading = false;
  if (resp.ok && resp.result) {
    diffBranch = resp.result.branch;
    diffFiles = (resp.result.files || []).map((f) => ({
      ...f,
      path: f.path || f.filePath || "",
    })).filter((f) => Boolean(f.path));
    if (diffFiles.length > 0 && !diffFiles.some((f) => f.path === selectedDiffPath)) {
      selectedDiffPath = diffFiles[0].path;
      await loadFileDiff(conv.projectId, selectedDiffPath);
    } else if (diffFiles.length === 0) {
      selectedDiffPath = "";
      selectedDiffText = "";
    }
  }
  renderDiffPane();
}

async function loadFileDiff(projectId: string, filePath: string) {
  selectedDiffPath = filePath;
  diffFileLoading = true;
  renderDiffPane();
  const resp = await transport.rpc<{ unifiedDiff?: string; diff?: string }>("GetFileDiff", { projectId, filePath });
  diffFileLoading = false;
  selectedDiffText = resp.ok && resp.result ? (resp.result.unifiedDiff || resp.result.diff || "") : "无法加载文件差异";
  renderDiffPane();
}

function renderDiffPane() {
  const conv = getActiveConv();
  if (diffLoading) {
    diffFilesEl.innerHTML = `<div style="padding:12px"><div class="skeleton-line" style="width:75%"></div></div>`;
    diffContentEl.innerHTML = `<div class="empty-state"><p class="empty-desc">正在读取 Git 变更…</p></div>`;
    return;
  }
  if (diffFiles.length === 0) {
    diffFilesEl.innerHTML = `<div class="empty-state" style="padding:20px 10px"><p class="empty-desc">工作区干净，暂无未提交变更${diffBranch ? `（${escapeHtml(diffBranch)}）` : ""}</p></div>`;
    diffContentEl.innerHTML = `<div class="empty-state"><h3 class="empty-title">工作区无未提交改动</h3><p class="empty-desc">AI 修改代码后，此处将实时展示文件级 Diff 审阅视图。</p></div>`;
    return;
  }

  diffFilesEl.innerHTML = diffFiles
    .map((f) => {
      const fp = f.path || f.filePath || "";
      const sel = fp === selectedDiffPath;
      const stCls = f.status === "?" ? "is-U" : `is-${f.status}`;
      return `
        <button type="button" class="diff-file-btn ${sel ? "is-selected" : ""}" data-diff-file="${escapeHtml(fp)}">
          <span class="diff-status-badge ${stCls}">${escapeHtml(f.status)}</span>
          <span class="diff-file-path" title="${escapeHtml(fp)}">${escapeHtml(fp)}</span>
          <span class="num" style="font-size:11px;flex-shrink:0">
            <span class="c-ins">+${f.insertions}</span>
            <span class="c-del">-${f.deletions}</span>
          </span>
        </button>`;
    })
    .join("");

  diffFilesEl.querySelectorAll<HTMLButtonElement>("[data-diff-file]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (conv) void loadFileDiff(conv.projectId, btn.dataset.diffFile!);
    });
  });

  if (diffFileLoading) {
    diffContentEl.innerHTML = `<div class="empty-state"><p class="empty-desc">正在加载 ${escapeHtml(selectedDiffPath)}…</p></div>`;
  } else {
    diffContentEl.innerHTML = renderUnifiedDiff(selectedDiffText);
  }
}

// ---- Pairing Dialog ----

function renderPairingDialogContent() {
  const st = bridgeStatus;
  if (!st || !st.ok) {
    pairingBodyEl.innerHTML = `<p class="empty-desc">本地 Agy Go Bridge 暂未在线，请检查 Mac 菜单栏服务状态。</p>`;
    return;
  }
  const qrPayload = st.pairingDeepLink || st.pairingQrJson || "";
  const qrSvg = qrPayload ? makeQrSvg(qrPayload) : "";
  const devices = st.pairedDevices || [];

  pairingBodyEl.innerHTML = `
    <div class="qr-block">
      <div class="qr-frame">${qrSvg || `<span style="color:#333;font-size:12px">等待生成</span>`}</div>
      <div style="display:flex;flex-direction:column;gap:8px;min-width:0;flex:1">
        <div class="dlg-meta-list">
          <span>主机：<strong>${escapeHtml(st.hostName || "Mac")}</strong></span>
          <span class="num">局域网：${escapeHtml(st.lanIp || "127.0.0.1")}:${st.httpPort || 47831}</span>
          ${st.tailscaleIp ? `<span class="num">Tailscale：${escapeHtml(st.tailscaleIp)}</span>` : ""}
        </div>
        <div>
          <div style="font-size:11px;color:var(--fg-tertiary);margin-bottom:2px">一次性配对码</div>
          <div class="pin-digits num">${escapeHtml(st.pairingCode || "------")}</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="btn btn-primary" id="dlg-copy-link">${Icons.copy(12)}<span>复制链接</span></button>
          <button type="button" class="btn" id="dlg-rotate-pin">${Icons.refresh(12)}<span>刷新</span></button>
        </div>
      </div>
    </div>

    <div style="display:flex;flex-direction:column;gap:6px">
      <div style="font-size:12px;font-weight:600;color:var(--fg-secondary)">已配对设备（${devices.length}）</div>
      ${
        devices.length === 0
          ? `<div style="font-size:12px;color:var(--fg-tertiary)">暂无已配对移动设备，使用 iPhone Agy Go 扫码即可接入。</div>`
          : devices
              .slice(0, 5)
              .map(
                (d) => `
                <div class="device-row">
                  <span style="display:inline-flex;align-items:center;gap:7px">${Icons.phone(13)}<span>${escapeHtml(d.clientName)}</span></span>
                  <span class="num" style="font-size:11px;color:var(--fg-tertiary)">${escapeHtml(relativeTime(d.lastSeenMs))}</span>
                </div>`
              )
              .join("")
      }
    </div>`;

  pairingBodyEl.querySelector("#dlg-copy-link")?.addEventListener("click", () => {
    if (st.pairingDeepLink) void copyText(st.pairingDeepLink, "已复制手机配对深链");
  });
  pairingBodyEl.querySelector("#dlg-rotate-pin")?.addEventListener("click", async () => {
    const next = await transport.rotatePairing();
    if (next && next.ok) {
      bridgeStatus = next;
      renderPairingDialogContent();
      showToast("已刷新 6 位配对码");
    }
  });
}

function openPairingDialog() {
  renderPairingDialogContent();
  if (!pairingDialogEl.open) pairingDialogEl.showModal();
}

// ---- Settings Dialog (Desktop Plugin Icon Styles & Host Preferences) ----

function renderBrandMarks() {
  if (sbBrandMarkEl) {
    sbBrandMarkEl.innerHTML = Icons.brand(desktopPluginIconStyle, 30, "sb_brand");
  }
  const emptyMark = document.getElementById("empty-brand-mark");
  if (emptyMark) {
    emptyMark.innerHTML = Icons.brand(desktopPluginIconStyle, 48, "empty_brand");
  }
}

function applyHostSettingsPayload(next?: HostSettingsPayload | null) {
  if (!next || typeof next !== "object") return;
  hostSettings = { ...hostSettings, ...next };
  const style = normalizeDesktopPluginIconStyle(next.desktopPluginIconStyle ?? hostSettings.desktopPluginIconStyle);
  if (style !== desktopPluginIconStyle) {
    desktopPluginIconStyle = style;
    saveIconStyleLocally(style);
    renderBrandMarks();
  }
  if (settingsDialogEl?.open) {
    renderSettingsDialogContent();
  }
}

async function openSettingsDialog() {
  renderSettingsDialogContent();
  if (!settingsDialogEl.open) settingsDialogEl.showModal();
  const resp = await transport.rpc<{ settings?: HostSettingsPayload }>("GetHostSettings", {});
  if (resp.ok && resp.result?.settings) {
    applyHostSettingsPayload(resp.result.settings);
  }
}

async function handleSelectDesktopIconStyle(style: DesktopPluginIconStyle) {
  const normalized = normalizeDesktopPluginIconStyle(style);
  desktopPluginIconStyle = normalized;
  hostSettings = { ...hostSettings, desktopPluginIconStyle: normalized };
  saveIconStyleLocally(normalized);
  renderBrandMarks();
  settingsSaving = true;
  renderSettingsDialogContent();

  try {
    const resp = await transport.rpc<{
      settings?: HostSettingsPayload;
      pluginIconSynced?: boolean;
    }>("UpdateHostSettings", {
      settings: { desktopPluginIconStyle: normalized },
    });
    const label = DESKTOP_PLUGIN_ICON_STYLES.find((s) => s.id === normalized)?.label || normalized;
    if (resp.ok && resp.result?.settings) {
      applyHostSettingsPayload(resp.result.settings);
      if (resp.result.pluginIconSynced) {
        showToast(`已切换为「${label}」图标并同步插件 logo.svg（如侧边栏有缓存可重载生效）`);
      } else {
        showToast(`已切换为「${label}」图标样式`);
      }
    } else {
      showToast(`图标已预览切换为「${label}」，同步宿主机失败：${resp.error || "离线"}`);
    }
  } finally {
    settingsSaving = false;
    renderSettingsDialogContent();
  }
}

async function handleUpdateHostPreference(patch: Partial<HostSettingsPayload>, forceKeepAwake?: boolean) {
  hostSettings = { ...hostSettings, ...patch };
  settingsSaving = true;
  renderSettingsDialogContent();
  try {
    const body: Record<string, unknown> = { settings: patch };
    if (forceKeepAwake !== undefined) body.forceKeepAwake = forceKeepAwake;
    const resp = await transport.rpc<{ settings?: HostSettingsPayload }>("UpdateHostSettings", body);
    if (resp.ok && resp.result?.settings) {
      applyHostSettingsPayload(resp.result.settings);
      showToast("已同步宿主机设置");
    } else {
      showToast(`保存失败：${resp.error || "未知错误"}`);
    }
  } finally {
    settingsSaving = false;
    renderSettingsDialogContent();
  }
}

function renderSettingsDialogContent() {
  const currentOption =
    DESKTOP_PLUGIN_ICON_STYLES.find((s) => s.id === desktopPluginIconStyle) || DESKTOP_PLUGIN_ICON_STYLES[0];
  const policy = hostSettings.toolExecutionPolicy || "request-review";
  const sandboxOn = hostSettings.terminalSandboxEnabled !== false;
  const keepAwakeOn = hostSettings.keepAwakeOnActiveRun !== false;

  const cardsHtml = DESKTOP_PLUGIN_ICON_STYLES.map((opt) => {
    const isSelected = opt.id === desktopPluginIconStyle;
    return `
      <button
        type="button"
        class="icon-style-card ${isSelected ? "is-selected" : ""}"
        data-icon-style="${opt.id}"
        aria-pressed="${isSelected}"
        title="${escapeHtml(opt.description)}"
        ${settingsSaving ? "disabled" : ""}
      >
        <span class="icon-style-check" aria-hidden="true">${Icons.check(10)}</span>
        <span class="icon-style-stage">${Icons.brand(opt.id, 38, `stg_opt_${opt.id}`)}</span>
        <span class="icon-style-label">${escapeHtml(opt.label)}</span>
        <span class="icon-style-tag">${escapeHtml(opt.badge)}</span>
      </button>`;
  }).join("");

  settingsBodyEl.innerHTML = `
    <section class="settings-section">
      <div class="settings-section-head">
        <h3 class="settings-section-title">桌面端插件图标样式</h3>
        <span class="dir-badge">已同步多端设置</span>
      </div>
      <p class="settings-section-sub">选择 Antigravity 桌面端插件及工作台品牌图标外观。切换后会立即更新工作台图标，并同步覆写本机已安装插件的 <code>assets/logo.svg</code>。</p>
      <div class="icon-style-grid" role="radiogroup" aria-label="桌面端插件图标样式">${cardsHtml}</div>
      <div class="icon-style-caption">
        <span>当前样式：<strong>${escapeHtml(currentOption.label)}</strong> · ${escapeHtml(currentOption.description)}</span>
      </div>
    </section>

    <section class="settings-section">
      <div class="settings-section-head">
        <h3 class="settings-section-title">宿主机执行偏好</h3>
      </div>
      <div class="settings-card">
        <div class="settings-row">
          <div class="settings-row-info">
            <span class="settings-row-title">工具审批策略</span>
            <span class="settings-row-desc">控制终端命令与写入工具的自动放行级别</span>
          </div>
          <select id="stg-policy-select" class="compact-select" ${settingsSaving ? "disabled" : ""}>
            <option value="request-review" ${policy === "request-review" ? "selected" : ""}>每次询问</option>
            <option value="proceed-in-sandbox" ${policy === "proceed-in-sandbox" ? "selected" : ""}>沙箱自动</option>
            <option value="strict" ${policy === "strict" ? "selected" : ""}>严格模式</option>
            <option value="always-proceed" ${policy === "always-proceed" ? "selected" : ""}>全部自动</option>
          </select>
        </div>
        <div class="settings-row">
          <div class="settings-row-info">
            <span class="settings-row-title">终端沙箱</span>
            <span class="settings-row-desc">在受限沙箱环境下优先执行远程命令</span>
          </div>
          <input type="checkbox" id="stg-sandbox-toggle" class="settings-switch" ${sandboxOn ? "checked" : ""} ${settingsSaving ? "disabled" : ""} />
        </div>
        <div class="settings-row">
          <div class="settings-row-info">
            <span class="settings-row-title">任务运行防休眠</span>
            <span class="settings-row-desc">有活跃会话执行时防止 Mac 自动休眠</span>
          </div>
          <input type="checkbox" id="stg-awake-toggle" class="settings-switch" ${keepAwakeOn ? "checked" : ""} ${settingsSaving ? "disabled" : ""} />
        </div>
      </div>
    </section>

    <div class="dlg-footer">
      <button type="button" class="btn btn-primary" id="btn-settings-done">完成</button>
    </div>
  `;

  settingsBodyEl.querySelectorAll<HTMLButtonElement>("[data-icon-style]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const chosen = normalizeDesktopPluginIconStyle(btn.dataset.iconStyle);
      if (chosen === desktopPluginIconStyle) return;
      void handleSelectDesktopIconStyle(chosen);
    });
  });

  settingsBodyEl.querySelector<HTMLSelectElement>("#stg-policy-select")?.addEventListener("change", (e) => {
    const val = (e.currentTarget as HTMLSelectElement).value as HostSettingsPayload["toolExecutionPolicy"];
    void handleUpdateHostPreference({ toolExecutionPolicy: val });
  });

  settingsBodyEl.querySelector<HTMLInputElement>("#stg-sandbox-toggle")?.addEventListener("change", (e) => {
    const checked = (e.currentTarget as HTMLInputElement).checked;
    void handleUpdateHostPreference({ terminalSandboxEnabled: checked });
  });

  settingsBodyEl.querySelector<HTMLInputElement>("#stg-awake-toggle")?.addEventListener("change", (e) => {
    const checked = (e.currentTarget as HTMLInputElement).checked;
    void handleUpdateHostPreference({ keepAwakeOnActiveRun: checked }, checked);
  });

  settingsBodyEl.querySelector("#btn-settings-done")?.addEventListener("click", () => settingsDialogEl.close());
}

// ---- Project Manager Dialog (Open Existing Folder / Create New Project) ----

function normalizeJoinPath(parentDir: string, childName: string): string {
  const base = parentDir.trim().replace(/\/+$/, "");
  const name = childName.trim().replace(/^\/+/, "");
  if (!base) return name;
  if (!name) return base;
  return `${base}/${name}`;
}

function isSystemRootParent(p: string): boolean {
  const n = p.trim().replace(/\/+$/, "") || "/";
  return n === "/" || n === "/Users" || n === "/Volumes" || n === "/System" || n === "/Applications";
}

function defaultParentDirectory(): string {
  if (createParentDraft.trim() && !isSystemRootParent(createParentDraft)) return createParentDraft.trim();
  const candidates: ProjectItem[] = [];
  const activeProj = getActiveConv() ? getProjectById(getActiveConv()!.projectId) : null;
  if (activeProj) candidates.push(activeProj);
  for (const p of projects) {
    if (!candidates.includes(p)) candidates.push(p);
  }
  for (const proj of candidates) {
    if (proj.rootPath && proj.rootPath.includes("/")) {
      const idx = proj.rootPath.lastIndexOf("/");
      const parent = idx > 0 ? proj.rootPath.slice(0, idx) : "";
      if (parent && !isSystemRootParent(parent)) return parent;
    }
  }
  return dirBrowserData?.suggestedRoots?.[0] || dirBrowserData?.currentPath || "";
}

async function openProjectDialog(initialTab: "existing" | "create" = "existing") {
  projDlgTab = initialTab;
  projDlgBusy = false;
  dirFilterQuery = "";
  if (!createParentDraft || isSystemRootParent(createParentDraft)) {
    createParentDraft = defaultParentDirectory();
  }
  renderProjectDialog();
  if (!projectDialogEl.open) projectDialogEl.showModal();
  const startDir = existingPathDraft.trim() || defaultParentDirectory();
  await loadHostDirectory(startDir || undefined);
}

async function loadHostDirectory(dirPath?: string) {
  dirBrowserLoading = true;
  renderDirBrowserSlot();
  const resp = await transport.rpc<BrowseHostDirectoriesResult>("BrowseHostDirectories", {
    path: dirPath || "",
  });
  dirBrowserLoading = false;
  if (resp.ok && resp.result) {
    dirBrowserData = resp.result;
    dirFilterQuery = "";
    if (!createParentDraft || isSystemRootParent(createParentDraft)) {
      createParentDraft = resp.result.suggestedRoots[0] || resp.result.currentPath;
    }
  } else if (resp.error) {
    showToast(`读取目录失败：${resp.error}`);
  }
  if (projDlgTab === "existing" && projectBodyEl.querySelector("#dir-browser-slot")) {
    renderDirBrowserSlot();
    const quickSlot = projectBodyEl.querySelector("#quick-roots-slot");
    if (quickSlot && !quickSlot.innerHTML.trim()) {
      renderProjectDialog();
    }
  } else {
    renderProjectDialog();
  }
}

function renderDirBrowserSlot() {
  const slot = projectBodyEl.querySelector<HTMLElement>("#dir-browser-slot");
  if (!slot) return;
  const currentPath = dirBrowserData?.currentPath || "";
  const parentPath = dirBrowserData?.parentPath || null;
  const allDirs = dirBrowserData?.directories || [];
  const fq = dirFilterQuery.trim().toLowerCase();
  const dirs = fq ? allDirs.filter((d) => d.name.toLowerCase().includes(fq)) : allDirs;

  const listHtml = dirBrowserLoading
    ? `<div class="ac-empty">正在读取本机目录…</div>`
    : dirs.length === 0
      ? `<div class="ac-empty">${fq ? `未找到包含「${escapeHtml(dirFilterQuery)}」的子文件夹` : "当前目录没有子文件夹，可直接点击右上角「添加当前目录」"}</div>`
      : dirs
          .map(
            (d) => `
            <div class="dir-row">
              <button type="button" class="dir-open-btn" data-dir-enter="${escapeHtml(d.path)}" title="进入 ${escapeHtml(d.path)}">
                ${Icons.folder(14)}
                <span class="dir-name">${escapeHtml(d.name)}</span>
                ${d.isGitRepo ? `<span class="dir-badge">Git</span>` : ""}
                ${d.alreadyAdded ? `<span class="dir-badge is-added">已添加</span>` : ""}
              </button>
              <button type="button" class="btn" style="height:24px;padding:0 9px;font-size:11.5px" data-dir-pick="${escapeHtml(d.path)}" ${projDlgBusy ? "disabled" : ""}>
                ${d.alreadyAdded ? "打开" : "选择"}
              </button>
            </div>`
          )
          .join("");

  const pathEl = slot.querySelector<HTMLElement>(".dir-browser-path");
  const upBtn = slot.querySelector<HTMLButtonElement>("#btn-dir-up");
  const pickCurBtn = slot.querySelector<HTMLButtonElement>("#btn-pick-current");
  const listEl = slot.querySelector<HTMLElement>(".dir-browser-list");
  if (pathEl && upBtn && pickCurBtn && listEl) {
    pathEl.textContent = currentPath || "本机目录";
    pathEl.title = currentPath;
    upBtn.disabled = !parentPath || dirBrowserLoading;
    upBtn.dataset.parentPath = parentPath || "";
    pickCurBtn.disabled = !currentPath || projDlgBusy;
    pickCurBtn.dataset.currentPath = currentPath;
    listEl.innerHTML = listHtml;
    const filterInp = slot.querySelector<HTMLInputElement>("#dir-filter-input");
    if (filterInp && filterInp.value !== dirFilterQuery) {
      filterInp.value = dirFilterQuery;
    }
  }
}

async function handleRegisterExistingProject(folderPath: string) {
  const target = folderPath.trim();
  if (!target) {
    showToast("请先输入或选择一个项目文件夹路径");
    return;
  }
  projDlgBusy = true;
  renderProjectDialog();
  try {
    const resp = await transport.rpc<{ project: ProjectItem; projects?: ProjectItem[] }>("RegisterProject", {
      rootPath: target,
    });
    if (!resp.ok || !resp.result?.project) {
      showToast(`添加失败：${resp.error || "目录不存在或无权限"}`);
      return;
    }
    const added = resp.result.project;
    if (Array.isArray(resp.result.projects)) {
      projects = resp.result.projects;
    } else if (!projects.some((p) => p.id === added.id)) {
      projects = [added, ...projects];
    }
    collapsedProjects.delete(added.id);
    existingPathDraft = "";
    projectDialogEl.close();
    renderSidebarTree();
    showToast(`已添加项目「${added.name}」`);
    const hasConv = conversations.some((c) => !c.archived && c.projectId === added.id);
    if (!hasConv) {
      await handleCreateConversation(added.id);
    }
  } finally {
    projDlgBusy = false;
    if (projectDialogEl.open) renderProjectDialog();
  }
}

async function handleCreateNewProject() {
  const name = createNameDraft.trim();
  const parentDir = createParentDraft.trim();
  if (!name) {
    showToast("请输入新项目名称");
    return;
  }
  if (!parentDir) {
    showToast("请选择项目保存的父目录");
    return;
  }
  projDlgBusy = true;
  renderProjectDialog();
  try {
    const resp = await transport.rpc<{ project: ProjectItem; projects?: ProjectItem[] }>("CreateProject", {
      parentDir,
      name,
      initGit: createInitGit,
    });
    if (!resp.ok || !resp.result?.project) {
      showToast(`创建失败：${resp.error || "请检查目录权限"}`);
      return;
    }
    const created = resp.result.project;
    if (Array.isArray(resp.result.projects)) {
      projects = resp.result.projects;
    } else {
      projects = [created, ...projects.filter((p) => p.id !== created.id)];
    }
    collapsedProjects.delete(created.id);
    createNameDraft = "";
    projectDialogEl.close();
    renderSidebarTree();
    showToast(`已新建项目「${created.name}」`);
    if (createOpenConv) {
      await handleCreateConversation(created.id);
    }
  } finally {
    projDlgBusy = false;
    if (projectDialogEl.open) renderProjectDialog();
  }
}

function renderProjectDialog() {
  const roots = dirBrowserData?.suggestedRoots || [];
  const quickRootsHtml = roots.length > 0
    ? `<div class="quick-roots">${roots
        .map((r) => {
          const short = r.split("/").filter(Boolean).slice(-2).join("/") || r;
          return `<button type="button" class="root-pill" data-quick-root="${escapeHtml(r)}" title="${escapeHtml(r)}">${escapeHtml(short)}</button>`;
        })
        .join("")}</div>`
    : "";

  const tabBarHtml = `
    <div class="proj-dlg-tabs" role="tablist">
      <button type="button" role="tab" class="proj-dlg-tab ${projDlgTab === "existing" ? "is-active" : ""}" data-proj-tab="existing" aria-selected="${projDlgTab === "existing"}">打开已有文件夹</button>
      <button type="button" role="tab" class="proj-dlg-tab ${projDlgTab === "create" ? "is-active" : ""}" data-proj-tab="create" aria-selected="${projDlgTab === "create"}">新建项目</button>
    </div>`;

  if (projDlgTab === "existing") {
    const currentPath = dirBrowserData?.currentPath || "";
    const parentPath = dirBrowserData?.parentPath || null;

    projectBodyEl.innerHTML = `
      ${tabBarHtml}
      <div class="field-group">
        <label class="field-label" for="proj-existing-path">文件夹路径</label>
        <div class="field-row">
          <input type="text" id="proj-existing-path" class="text-input is-mono" value="${escapeHtml(existingPathDraft)}" placeholder="/path/to/project 或 ~/Projects/my-app" />
          <button type="button" class="btn" id="btn-finder-existing" title="打开 macOS 访达选择器" ${projDlgBusy ? "disabled" : ""}>访达选择</button>
          <button type="button" class="btn btn-primary" id="btn-add-existing" ${projDlgBusy ? "disabled" : ""}>添加</button>
        </div>
        <div id="quick-roots-slot">${quickRootsHtml}</div>
      </div>

      <div class="dir-browser" id="dir-browser-slot">
        <div class="dir-browser-bar">
          <button type="button" class="icon-btn" id="btn-dir-up" data-parent-path="${escapeHtml(parentPath || "")}" style="width:24px;height:24px" title="返回上级目录" ${!parentPath || dirBrowserLoading ? "disabled" : ""}>${Icons.arrowUp(13)}</button>
          <span class="dir-browser-path" title="${escapeHtml(currentPath)}">${escapeHtml(currentPath || "本机目录")}</span>
          <button type="button" class="btn btn-primary" id="btn-pick-current" data-current-path="${escapeHtml(currentPath)}" style="height:24px;padding:0 9px;font-size:11.5px" ${!currentPath || projDlgBusy ? "disabled" : ""}>添加当前目录</button>
        </div>
        <label class="dir-filter-wrap">
          ${Icons.search(12)}
          <input type="search" id="dir-filter-input" value="${escapeHtml(dirFilterQuery)}" placeholder="筛选当前目录子文件夹…" autocomplete="off" />
        </label>
        <div class="dir-browser-list"></div>
      </div>`;

    renderDirBrowserSlot();

    const pathInput = projectBodyEl.querySelector<HTMLInputElement>("#proj-existing-path")!;
    pathInput.addEventListener("input", () => {
      existingPathDraft = pathInput.value;
    });
    pathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void handleRegisterExistingProject(pathInput.value);
      }
    });

    projectBodyEl.querySelector("#btn-add-existing")?.addEventListener("click", () => {
      void handleRegisterExistingProject(pathInput.value);
    });

    projectBodyEl.querySelector("#btn-finder-existing")?.addEventListener("click", async () => {
      const picked = await transport.pickFolder("选择已有项目文件夹", dirBrowserData?.currentPath || existingPathDraft);
      if (picked.ok && picked.path) {
        existingPathDraft = picked.path;
        await handleRegisterExistingProject(picked.path);
      } else if (!picked.cancelled && picked.error) {
        showToast(picked.error);
      }
    });

    const dirSlot = projectBodyEl.querySelector<HTMLElement>("#dir-browser-slot")!;
    dirSlot.querySelector<HTMLInputElement>("#dir-filter-input")?.addEventListener("input", (e) => {
      dirFilterQuery = (e.target as HTMLInputElement).value;
      renderDirBrowserSlot();
    });
    dirSlot.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const upBtn = t.closest<HTMLButtonElement>("#btn-dir-up");
      if (upBtn && upBtn.dataset.parentPath) {
        void loadHostDirectory(upBtn.dataset.parentPath);
        return;
      }
      const pickCurBtn = t.closest<HTMLButtonElement>("#btn-pick-current");
      if (pickCurBtn && pickCurBtn.dataset.currentPath) {
        void handleRegisterExistingProject(pickCurBtn.dataset.currentPath);
        return;
      }
      const enterBtn = t.closest<HTMLButtonElement>("[data-dir-enter]");
      if (enterBtn) {
        const next = enterBtn.dataset.dirEnter!;
        existingPathDraft = next;
        pathInput.value = next;
        void loadHostDirectory(next);
        return;
      }
      const pickBtn = t.closest<HTMLButtonElement>("[data-dir-pick]");
      if (pickBtn) {
        void handleRegisterExistingProject(pickBtn.dataset.dirPick!);
      }
    });

    projectBodyEl.querySelectorAll<HTMLButtonElement>("[data-quick-root]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const r = btn.dataset.quickRoot!;
        existingPathDraft = r;
        pathInput.value = r;
        void loadHostDirectory(r);
      });
    });
  } else {
    const previewPath = normalizeJoinPath(createParentDraft || defaultParentDirectory(), createNameDraft || "my-new-project");
    projectBodyEl.innerHTML = `
      ${tabBarHtml}
      <div class="field-group">
        <label class="field-label" for="proj-create-name">项目名称</label>
        <input type="text" id="proj-create-name" class="text-input" value="${escapeHtml(createNameDraft)}" placeholder="例如：my-next-app" autocomplete="off" />
      </div>

      <div class="field-group">
        <label class="field-label" for="proj-create-parent">保存位置（父目录）</label>
        <div class="field-row">
          <input type="text" id="proj-create-parent" class="text-input is-mono" value="${escapeHtml(createParentDraft)}" placeholder="/Volumes/DevSSD/Coding 或 ~/Projects" />
          <button type="button" class="btn" id="btn-finder-parent" title="打开 macOS 访达选择器" ${projDlgBusy ? "disabled" : ""}>访达选择</button>
        </div>
        ${quickRootsHtml}
      </div>

      <div class="field-group">
        <span class="field-label">将创建目录</span>
        <div class="path-preview" id="proj-create-preview">${escapeHtml(previewPath)}</div>
      </div>

      <label class="check-row">
        <input type="checkbox" id="chk-init-git" ${createInitGit ? "checked" : ""} />
        <span>自动初始化 Git 仓库（<code>git init</code>）</span>
      </label>

      <label class="check-row">
        <input type="checkbox" id="chk-open-conv" ${createOpenConv ? "checked" : ""} />
        <span>创建后立即在新项目中开启对话</span>
      </label>

      <div class="dlg-footer">
        <button type="button" class="btn" id="btn-cancel-create" ${projDlgBusy ? "disabled" : ""}>取消</button>
        <button type="button" class="btn btn-primary" id="btn-submit-create" ${projDlgBusy ? "disabled" : ""}>${projDlgBusy ? "创建中…" : "新建并打开"}</button>
      </div>`;

    const nameInput = projectBodyEl.querySelector<HTMLInputElement>("#proj-create-name")!;
    const parentInput = projectBodyEl.querySelector<HTMLInputElement>("#proj-create-parent")!;
    const previewEl = projectBodyEl.querySelector<HTMLElement>("#proj-create-preview")!;
    const updatePreview = () => {
      previewEl.textContent = normalizeJoinPath(parentInput.value, nameInput.value || "my-new-project");
    };
    nameInput.addEventListener("input", () => {
      createNameDraft = nameInput.value;
      updatePreview();
    });
    parentInput.addEventListener("input", () => {
      createParentDraft = parentInput.value;
      updatePreview();
    });
    nameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void handleCreateNewProject();
      }
    });

    projectBodyEl.querySelector<HTMLInputElement>("#chk-init-git")?.addEventListener("change", (e) => {
      createInitGit = (e.target as HTMLInputElement).checked;
    });
    projectBodyEl.querySelector<HTMLInputElement>("#chk-open-conv")?.addEventListener("change", (e) => {
      createOpenConv = (e.target as HTMLInputElement).checked;
    });

    projectBodyEl.querySelector("#btn-finder-parent")?.addEventListener("click", async () => {
      const picked = await transport.pickFolder("选择新项目的父目录", parentInput.value);
      if (picked.ok && picked.path) {
        createParentDraft = picked.path;
        parentInput.value = picked.path;
        updatePreview();
      } else if (!picked.cancelled && picked.error) {
        showToast(picked.error);
      }
    });

    projectBodyEl.querySelectorAll<HTMLButtonElement>("[data-quick-root]").forEach((btn) => {
      btn.addEventListener("click", () => {
        createParentDraft = btn.dataset.quickRoot!;
        parentInput.value = createParentDraft;
        updatePreview();
      });
    });

    projectBodyEl.querySelector("#btn-cancel-create")?.addEventListener("click", () => projectDialogEl.close());
    projectBodyEl.querySelector("#btn-submit-create")?.addEventListener("click", () => void handleCreateNewProject());
    if (!projDlgBusy) {
      window.setTimeout(() => nameInput.focus(), 0);
    }
  }

  projectBodyEl.querySelectorAll<HTMLButtonElement>("[data-proj-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.projTab === "create" ? "create" : "existing";
      if (next !== projDlgTab) {
        projDlgTab = next;
        renderProjectDialog();
      }
    });
  });
}

// ---- @ Mention & / Slash Autocomplete ----

const AT_CATEGORIES = [
  { id: "all", label: "全部" },
  { id: "file", label: "文件" },
  { id: "folder", label: "目录" },
  { id: "mcp", label: "MCP/插件" },
  { id: "rule", label: "规则" },
  { id: "conversation", label: "会话" },
];

const SLASH_CATEGORIES = [
  { id: "all", label: "全部" },
  { id: "command", label: "命令" },
  { id: "skill", label: "技能" },
];

function closeAutocomplete() {
  if (acDebounceTimer !== null) {
    window.clearTimeout(acDebounceTimer);
    acDebounceTimer = null;
  }
  acState.open = false;
  acPopoverEl.hidden = true;
}

function insertComposerTrigger(symbol: "@" | "/") {
  composerInputEl.focus();
  const val = composerInputEl.value;
  const start = composerInputEl.selectionStart ?? val.length;
  const end = composerInputEl.selectionEnd ?? val.length;
  const needSpace = start > 0 && !/\s/.test(val[start - 1]);
  const insertion = `${needSpace ? " " : ""}${symbol}`;
  const next = val.slice(0, start) + insertion + val.slice(end);
  composerInputEl.value = next;
  const caret = start + insertion.length;
  composerInputEl.setSelectionRange(caret, caret);
  composerInputEl.style.height = "auto";
  composerInputEl.style.height = `${Math.min(180, Math.max(40, composerInputEl.scrollHeight))}px`;
  updateSendButton();
  detectAutocompleteTrigger();
}

function detectAutocompleteTrigger() {
  const val = composerInputEl.value;
  const caret = composerInputEl.selectionStart ?? val.length;
  const before = val.slice(0, caret);

  const atMatch = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (atMatch) {
    const query = atMatch[1] || "";
    const triggerStart = caret - query.length - 1;
    const modeChanged = !acState.open || acState.mode !== "at";
    acState.open = true;
    acState.mode = "at";
    acState.query = query;
    acState.triggerStart = triggerStart;
    acState.triggerEnd = caret;
    if (modeChanged) {
      acState.category = "all";
      acState.activeIndex = 0;
    }
    scheduleAtFetch(query, acState.category);
    return;
  }

  const slashMatch = before.match(/(?:^|\s)\/([^\s/]*)$/);
  if (slashMatch) {
    const query = slashMatch[1] || "";
    const triggerStart = caret - query.length - 1;
    const modeChanged = !acState.open || acState.mode !== "slash";
    acState.open = true;
    acState.mode = "slash";
    acState.query = query;
    acState.triggerStart = triggerStart;
    acState.triggerEnd = caret;
    if (modeChanged) {
      acState.category = "all";
      acState.activeIndex = 0;
    } else {
      acState.activeIndex = 0;
    }
    void ensureSlashCommandsLoaded();
    return;
  }

  if (acState.open) closeAutocomplete();
}

function scheduleAtFetch(query: string, category: string) {
  if (acDebounceTimer !== null) window.clearTimeout(acDebounceTimer);
  acState.loading = true;
  renderAutocompletePopover();
  acDebounceTimer = window.setTimeout(() => {
    acDebounceTimer = null;
    void fetchAtSuggestions(query, category);
  }, 75);
}

async function fetchAtSuggestions(query: string, category: string) {
  const reqId = ++acRequestSeq;
  const conv = getActiveConv();
  const projectId = conv?.projectId || projects[0]?.id || "";
  acState.loading = true;
  renderAutocompletePopover();
  const resp = await transport.rpc<{ items?: ContextSearchItem[] }>("SearchWorkspaceContext", {
    projectId,
    query,
    category,
  });
  if (reqId !== acRequestSeq || !acState.open || acState.mode !== "at") return;
  acState.loading = false;
  acState.atItems = resp.ok && Array.isArray(resp.result?.items) ? resp.result.items : [];
  acState.activeIndex = 0;
  renderAutocompletePopover();
}

async function ensureSlashCommandsLoaded() {
  const conv = getActiveConv();
  const projectId = conv?.projectId || projects[0]?.id || "";
  const cacheKey = projectId || "__global__";
  const cached = slashCacheByProject.get(cacheKey);
  if (cached && Date.now() - cached.loadedAt < 30_000) {
    acState.slashItems = cached.items;
    acState.loading = false;
    renderAutocompletePopover();
    return;
  }
  const reqId = ++acRequestSeq;
  acState.loading = true;
  renderAutocompletePopover();
  const resp = await transport.rpc<{ slashCommands?: SlashCommandItem[] }>("ListSlashCommands", {
    projectId,
  });
  if (reqId !== acRequestSeq || !acState.open || acState.mode !== "slash") return;
  const items = resp.ok && Array.isArray(resp.result?.slashCommands) ? resp.result.slashCommands : [];
  slashCacheByProject.set(cacheKey, { loadedAt: Date.now(), items });
  acState.slashItems = items;
  acState.loading = false;
  acState.activeIndex = 0;
  renderAutocompletePopover();
}

function getFilteredSlashItems(): SlashCommandItem[] {
  const q = acState.query.trim().toLowerCase();
  const cat = acState.category;
  return acState.slashItems.filter((item) => {
    const isSkill = (item.category || "").toLowerCase() === "skill";
    if (cat === "skill" && !isSkill) return false;
    if (cat === "command" && isSkill) return false;
    if (!q) return true;
    const hay = `${item.command} ${item.title} ${item.description}`.toLowerCase();
    return hay.includes(q);
  }).slice(0, 40);
}

function getCurrentAutocompleteItemsCount(): number {
  return acState.mode === "at" ? acState.atItems.length : getFilteredSlashItems().length;
}

function kindBadgeLabel(kind: ContextSearchItem["kind"]): string {
  switch (kind) {
    case "file": return "文件";
    case "folder": return "目录";
    case "mcp": return "MCP/插件";
    case "rule": return "规则";
    case "conversation": return "会话";
    case "terminal": return "终端";
    default: return kind;
  }
}

function kindIcon(kind: ContextSearchItem["kind"]): string {
  switch (kind) {
    case "folder": return Icons.folder(13);
    case "mcp": return Icons.plug(13);
    case "rule": return Icons.book(13);
    case "conversation": return Icons.chat(13);
    case "terminal": return Icons.terminal(13);
    default: return Icons.file(13);
  }
}

function renderAutocompletePopover() {
  if (!acState.open) {
    acPopoverEl.hidden = true;
    return;
  }
  acPopoverEl.hidden = false;

  const cats = acState.mode === "at" ? AT_CATEGORIES : SLASH_CATEGORIES;
  const catsHtml = cats
    .map(
      (c) =>
        `<button type="button" class="ac-cat-btn ${acState.category === c.id ? "is-active" : ""}" data-ac-cat="${c.id}">${escapeHtml(c.label)}</button>`
    )
    .join("");

  let listHtml = "";
  if (acState.mode === "at") {
    const items = acState.atItems;
    if (acState.loading && items.length === 0) {
      listHtml = `<div class="ac-empty">正在搜索工作区文件、规则与插件…</div>`;
    } else if (items.length === 0) {
      listHtml = `<div class="ac-empty">未找到匹配「@${escapeHtml(acState.query)}」的文件、目录或插件</div>`;
    } else {
      acState.activeIndex = Math.max(0, Math.min(acState.activeIndex, items.length - 1));
      listHtml = items
        .map((it, idx) => {
          const isAct = idx === acState.activeIndex;
          return `
            <button type="button" role="option" aria-selected="${isAct}" class="ac-item ${isAct ? "is-active" : ""}" data-ac-idx="${idx}">
              <span class="ac-item-ico">${kindIcon(it.kind)}</span>
              <span class="ac-item-body">
                <span class="ac-item-top">
                  <span class="ac-item-title ${it.kind === "file" || it.kind === "folder" ? "is-mono" : ""}">${escapeHtml(it.title)}</span>
                  <span class="ac-item-tag">${escapeHtml(kindBadgeLabel(it.kind))}</span>
                </span>
                ${it.subtitle ? `<div class="ac-item-sub">${escapeHtml(it.subtitle)}</div>` : ""}
              </span>
            </button>`;
        })
        .join("");
    }
  } else {
    const items = getFilteredSlashItems();
    if (acState.loading && items.length === 0) {
      listHtml = `<div class="ac-empty">正在加载斜杠命令与已安装技能…</div>`;
    } else if (items.length === 0) {
      listHtml = `<div class="ac-empty">未找到匹配「/${escapeHtml(acState.query)}」的命令或技能</div>`;
    } else {
      acState.activeIndex = Math.max(0, Math.min(acState.activeIndex, items.length - 1));
      listHtml = items
        .map((it, idx) => {
          const isAct = idx === acState.activeIndex;
          const isSkill = (it.category || "").toLowerCase() === "skill";
          return `
            <button type="button" role="option" aria-selected="${isAct}" class="ac-item ${isAct ? "is-active" : ""}" data-ac-idx="${idx}">
              <span class="ac-item-ico">${isSkill ? Icons.spark(13) : Icons.slash(13)}</span>
              <span class="ac-item-body">
                <span class="ac-item-top">
                  <span class="ac-item-title is-mono">${escapeHtml(it.command)}</span>
                  <span class="ac-item-tag">${isSkill ? "技能" : "命令"}</span>
                </span>
                ${it.description ? `<div class="ac-item-sub">${escapeHtml(it.description)}</div>` : ""}
              </span>
            </button>`;
        })
        .join("");
    }
  }

  acPopoverEl.innerHTML = `
    <div class="ac-head">
      <div class="ac-cats">${catsHtml}</div>
      <span class="ac-kbd-hint">↑↓ 选择 · Enter 插入 · Esc</span>
    </div>
    <div class="ac-list" id="ac-list">${listHtml}</div>`;

  const activeEl = acPopoverEl.querySelector<HTMLElement>(".ac-item.is-active");
  activeEl?.scrollIntoView({ block: "nearest" });
}

function applyAutocompleteSelection(index: number) {
  const val = composerInputEl.value;
  if (acState.mode === "at") {
    const item = acState.atItems[index];
    if (!item) return;
    const displayLabel = `@${item.title}`;
    const insertText = `${displayLabel} `;
    const nextVal = val.slice(0, acState.triggerStart) + insertText + val.slice(acState.triggerEnd);
    composerInputEl.value = nextVal;
    const caret = acState.triggerStart + insertText.length;
    composerInputEl.setSelectionRange(caret, caret);

    if (!draftReferences.some((r) => r.kind === item.kind && r.value === item.value)) {
      draftReferences.push({
        kind: item.kind,
        value: item.value,
        displayLabel,
      });
      renderDraftReferences();
    }
  } else {
    const items = getFilteredSlashItems();
    const item = items[index];
    if (!item) return;
    const insertText = `${item.command} `;
    const nextVal = val.slice(0, acState.triggerStart) + insertText + val.slice(acState.triggerEnd);
    composerInputEl.value = nextVal;
    const caret = acState.triggerStart + insertText.length;
    composerInputEl.setSelectionRange(caret, caret);
  }

  closeAutocomplete();
  composerInputEl.focus();
  composerInputEl.style.height = "auto";
  composerInputEl.style.height = `${Math.min(180, Math.max(40, composerInputEl.scrollHeight))}px`;
  updateSendButton();
}

// ---- Actions & Live Sync Loops ----

function applySnapshot(snap: WorkspaceSnapshot) {
  if (!snap || !snap.ok) {
    bridgeStatus = snap?.status || { ok: false, error: snap?.error };
    renderSidebarTree();
    renderHeader();
    return;
  }
  bridgeStatus = snap.status || bridgeStatus;
  if (snap.workspaceVersion) workspaceVersion = Math.max(workspaceVersion, snap.workspaceVersion);
  if (Array.isArray(snap.projects)) projects = snap.projects;
  if (Array.isArray(snap.conversations)) conversations = snap.conversations;
  if (snap.quota !== undefined) quota = snap.quota;
  if (Array.isArray(snap.models) && snap.models.length > 0) availableModels = snap.models;
  if (snap.hostSettings) applyHostSettingsPayload(snap.hostSettings);

  // Hydrate pre-bundled initial conversation events immediately so first paint has zero loading flash
  if (snap.initialConversationId && Array.isArray(snap.initialEvents)) {
    if (!eventsByConv.has(snap.initialConversationId)) {
      eventsByConv.set(snap.initialConversationId, snap.initialEvents);
      latestSeqByConv.set(
        snap.initialConversationId,
        snap.initialLatestSequence ||
          (snap.initialEvents.length > 0 ? snap.initialEvents[snap.initialEvents.length - 1].sequence : 0)
      );
    }
  }

  if (!activeConvId) {
    const preferred =
      (snap.requestedConversationId && conversations.find((c) => c.id === snap.requestedConversationId)?.id) ||
      snap.initialConversationId ||
      conversations.find((c) => !c.archived && c.runState === "RUN_STATE_RUNNING")?.id ||
      conversations.find((c) => !c.archived)?.id ||
      "";
    if (preferred) {
      void selectConversation(preferred);
    }
  } else {
    const cur = getActiveConv();
    if (cur) {
      selectedModel = cur.model || selectedModel;
      selectedEffort = cur.effort || selectedEffort;
    } else if (conversations.length > 0) {
      const next = conversations.find((c) => !c.archived);
      if (next) void selectConversation(next.id);
    }
  }

  renderSelectors();
  renderSidebarTree();
  renderQuotaFooter();
  renderHeader();
  updateSendButton();
  if (pairingDialogEl.open) renderPairingDialogContent();
}

async function refreshFullSnapshot(forceQuota = false) {
  try {
    const snap = await transport.getSnapshot({ forceQuota });
    applySnapshot(snap);
  } catch (err) {
    bridgeStatus = { ok: false, error: String(err) };
    renderSidebarTree();
  }
}

async function selectConversation(convId: string) {
  const isSwitch = activeConvId !== convId;
  activeConvId = convId;
  renamingConvId = null;
  const conv = getActiveConv();
  if (conv) {
    selectedModel = conv.model || selectedModel;
    selectedEffort = conv.effort || selectedEffort;
    collapsedProjects.delete(conv.projectId);
  }

  if (isSwitch) {
    lastTimelineRenderKey = "";
    stickToBottom = true;
    scrollBottomBtn.hidden = true;
    closeAutocomplete();
    if (draftReferences.length > 0) {
      draftReferences.length = 0;
      renderDraftReferences();
    }
  }

  renderSelectors();
  renderSidebarTree();
  renderHeader();

  if (activeTab === "diff") {
    void loadWorkspaceDiff();
  }

  const gen = ++streamGeneration;
  if (!eventsByConv.has(convId)) {
    loadingEventsConvId = convId;
    renderTimeline();
  } else {
    renderTimeline();
  }

  // Kick off initial catch-up fetch + continuous long-poll loop for this conversation
  const afterSeq = latestSeqByConv.get(convId) || 0;
  const initial = await transport.getEvents({ conversationId: convId, afterSequence: afterSeq, waitMs: 0 });
  if (gen !== streamGeneration) return;
  loadingEventsConvId = null;
  mergeEventsResponse(convId, initial);
  renderTimeline();
  void runConversationStreamLoop(convId, gen);
}

function mergeEventsResponse(convId: string, resp: { ok: boolean; events?: EventEnvelope[]; latestSequence?: number; conversation?: ConversationItem | null }) {
  if (!resp || !resp.ok) return false;
  let changed = false;

  if (resp.conversation) {
    const idx = conversations.findIndex((c) => c.id === convId);
    if (idx >= 0) {
      const prev = conversations[idx];
      if (prev.runState !== resp.conversation.runState || prev.title !== resp.conversation.title || prev.focusText !== resp.conversation.focusText) {
        conversations[idx] = resp.conversation;
        changed = true;
      }
    }
  }

  const incoming = resp.events || [];
  if (incoming.length > 0) {
    const existing = eventsByConv.get(convId) || [];
    const seen = new Set(existing.map((e) => e.sequence));
    for (const ev of incoming) {
      if (!seen.has(ev.sequence)) {
        existing.push(ev);
        seen.add(ev.sequence);
        changed = true;
      }
    }
    eventsByConv.set(convId, existing);
  }

  if (typeof resp.latestSequence === "number") {
    const prevSeq = latestSeqByConv.get(convId) || 0;
    latestSeqByConv.set(convId, Math.max(prevSeq, resp.latestSequence));
  }
  return changed;
}

async function runConversationStreamLoop(convId: string, gen: number) {
  while (gen === streamGeneration && activeConvId === convId) {
    try {
      const afterSequence = latestSeqByConv.get(convId) || 0;
      const resp = await transport.getEvents({ conversationId: convId, afterSequence, waitMs: 10_000 });
      if (gen !== streamGeneration || activeConvId !== convId) return;
      const changed = mergeEventsResponse(convId, resp);
      if (changed) {
        renderSidebarTree();
        renderHeader();
        if (activeTab === "chat") renderTimeline();
      }
    } catch {
      if (gen !== streamGeneration) return;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

async function runWorkspaceWatchLoop() {
  let quotaTick = 0;
  while (true) {
    try {
      const res = await transport.waitWorkspace({
        sinceVersion: workspaceVersion,
        waitMs: 10_000,
      });
      if (res && res.ok) {
        if (res.workspaceVersion) workspaceVersion = Math.max(workspaceVersion, res.workspaceVersion);
        if (res.status) bridgeStatus = res.status;
        if (res.changed) {
          if (res.hostSettings) applyHostSettingsPayload(res.hostSettings);
          if (Array.isArray(res.projects)) projects = res.projects;
          if (Array.isArray(res.conversations)) conversations = res.conversations;
          renderSidebarTree();
          renderHeader();
          updateSendButton();
          if (pairingDialogEl.open) renderPairingDialogContent();
        }
      }
      quotaTick++;
      if (quotaTick >= 6) {
        quotaTick = 0;
        const qResp = await transport.rpc<{ quota?: QuotaSummary }>("GetAccountQuota", { forceRefresh: false });
        if (qResp.ok && qResp.result?.quota) {
          quota = qResp.result.quota;
          renderQuotaFooter();
        }
      }
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function handleCreateConversation(projectId: string) {
  showToast("正在创建原生 CLI 会话…");
  const resp = await transport.rpc<{ conversation: ConversationItem }>("CreateConversation", {
    projectId,
    title: "新对话",
    model: selectedModel,
    effort: selectedEffort,
  });
  if (!resp.ok || !resp.result?.conversation) {
    showToast(`创建失败：${resp.error || "未知错误"}`);
    return;
  }
  const created = resp.result.conversation;
  conversations = [created, ...conversations.filter((c) => c.id !== created.id)];
  await selectConversation(created.id);
  setDrawer(false);
  composerInputEl.focus();
}

async function handleComposerAction() {
  const conv = getActiveConv();
  if (!conv) return;

  if (conv.runState === "RUN_STATE_RUNNING" || conv.runState === "RUN_STATE_CANCELLING") {
    const res = await transport.rpc("CancelRun", { conversationId: conv.id });
    if (res.ok) showToast("已发送中止指令");
    return;
  }

  const text = composerInputEl.value.trim();
  if (!text && draftAttachments.length === 0) return;

  isSubmitting = true;
  updateSendButton();

  const attachmentsPayload = draftAttachments.map((a) => ({
    id: a.id,
    fileName: a.fileName,
    mimeType: a.mimeType,
    dataBase64: a.dataBase64,
  }));
  const referencesPayload = [...draftReferences];

  closeAutocomplete();
  composerInputEl.value = "";
  composerInputEl.style.height = "40px";
  draftAttachments.length = 0;
  draftReferences.length = 0;
  renderDraftAttachments();
  renderDraftReferences();
  stickToBottom = true;

  try {
    const res = await transport.rpc("SendPrompt", {
      conversationId: conv.id,
      clientMsgId: `desk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      text,
      model: selectedModel,
      effort: selectedEffort,
      references: referencesPayload,
      attachments: attachmentsPayload,
    });
    if (!res.ok) {
      showToast(`发送失败：${res.error || "请重试"}`);
      composerInputEl.value = text;
      draftReferences.push(...referencesPayload);
      renderDraftReferences();
    }
  } finally {
    isSubmitting = false;
    updateSendButton();
  }
}

async function handleSubmitApproval(approvalId: string, decision: string) {
  const conv = getActiveConv();
  if (!conv) return;
  const res = await transport.rpc("SubmitApproval", {
    conversationId: conv.id,
    approvalId,
    decision,
  });
  if (res.ok) {
    showToast(decision === "APPROVAL_DECISION_DENY" ? "已拒绝该操作" : "已批准执行");
  }
}

async function handleUpdateConv(conversationId: string, patch: Record<string, unknown>) {
  const res = await transport.rpc<{ conversation: ConversationItem }>("UpdateConversation", {
    conversationId,
    ...patch,
  });
  if (res.ok && res.result?.conversation) {
    const idx = conversations.findIndex((c) => c.id === conversationId);
    if (idx >= 0) conversations[idx] = res.result.conversation;
    renderSidebarTree();
    renderHeader();
  }
}

async function handleDeleteConv(conversationId: string) {
  const res = await transport.rpc("DeleteConversation", { conversationId });
  if (!res.ok) {
    showToast(`删除失败：${res.error || "未知错误"}`);
    return;
  }
  conversations = conversations.filter((c) => c.id !== conversationId);
  eventsByConv.delete(conversationId);
  latestSeqByConv.delete(conversationId);
  if (activeConvId === conversationId) {
    const next = conversations.find((c) => !c.archived);
    if (next) {
      await selectConversation(next.id);
    } else {
      activeConvId = "";
      renderSidebarTree();
      renderHeader();
      renderTimeline();
    }
  } else {
    renderSidebarTree();
  }
  showToast("已删除会话");
}

async function handleOpenTerminal(conv: ConversationItem) {
  const proj = getProjectById(conv.projectId);
  const res = await transport.openInTerminal(conv.id, proj?.rootPath || "");
  const cmd = res.command || `agy --server -r ${conv.id}`;
  if (res.ok && transport.getMode() === "mcp") {
    showToast("已在终端打开该原生 CLI 会话");
  } else {
    await copyText(cmd, "已复制终端接管命令");
  }
}

async function handleExportToDesktop(conv: ConversationItem) {
  showToast("正在整理完整上下文导出…");
  const res = await transport.exportToDesktop(conv.id, true);
  if (!res.ok) {
    showToast(`导出失败：${res.error || "未知错误"}`);
    return;
  }
  if (res.nativeCreated) {
    showToast("已导入至 Antigravity 桌面原生会话列表");
  } else if (res.exportPrompt) {
    await copyText(res.exportPrompt, res.note || "已复制完整上下文，可在桌面原生对话直接粘贴");
  }
}

async function addImageFiles(files: File[]) {
  for (const file of files.slice(0, 4)) {
    if (file.size > 10 * 1024 * 1024) {
      showToast(`${file.name} 超过 10MB 限制`);
      continue;
    }
    const dataUrl = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => resolve("");
      reader.readAsDataURL(file);
    });
    const comma = dataUrl.indexOf(",");
    if (comma < 0) continue;
    draftAttachments.push({
      id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      fileName: file.name || "screenshot.png",
      mimeType: file.type || "image/png",
      dataBase64: dataUrl.slice(comma + 1),
      previewUrl: dataUrl,
    });
  }
  renderDraftAttachments();
  updateSendButton();
}

// ---- Bootstrap ----

async function main() {
  mountShell();
  await transport.connect({
    onInitialPayload: (snap) => applySnapshot(snap),
  });
  await refreshFullSnapshot(false);
  void runWorkspaceWatchLoop();
}

void main();
