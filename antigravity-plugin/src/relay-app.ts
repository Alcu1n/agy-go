import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import qrcode from "qrcode-generator";

interface LockedConv {
  conversationId: string;
  title: string;
  projectId: string;
  updatedAtMs: number;
}

interface ActiveRelay {
  relayId: string;
  conversationId: string;
  title: string;
  connectedAtMs: number;
  lastSeenMs: number;
  relayedCount: number;
}

interface PairedDevice {
  clientId: string;
  clientName: string;
  lastSeenMs: number;
}

interface BridgeStatus {
  ok: boolean;
  hostName?: string;
  lanIp?: string;
  httpPort?: number;
  tailscaleIp?: string | null;
  pairingCode?: string;
  pairingExpiresAtMs?: number;
  pairingDeepLink?: string;
  projectCount?: number;
  conversationCount?: number;
  activeRunCount?: number;
  pairedDevices?: PairedDevice[];
  desktopLockedConversations?: LockedConv[];
  desktopRelays?: ActiveRelay[];
  requestedConversationId?: string;
  error?: string;
}

interface RelayAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  path?: string;
  dataBase64?: string;
}

interface RelayCommand {
  commandId: string;
  conversationId: string;
  text: string;
  attachments?: RelayAttachment[];
  target?: "current" | "new";
  createdAtMs: number;
}

interface LogEntry {
  at: string;
  text: string;
  status: "sent" | "error" | "info";
}

const app = new App({ name: "Agy Go Live Sync", version: "2.0.0" }, {});
const relayId = `relay_${Math.random().toString(36).slice(2, 10)}`;

let canSendMessage = false;
let explicitConversationId = "";
let boundConversationId = "";
let bridgeStatus: BridgeStatus | null = null;
let pollingActive = false;
let relayedCount = 0;
let showQRInAux = false;
let statusMessage = "正在连接本地 Agy Go Bridge…";
const logs: LogEntry[] = [];

const root = document.getElementById("root")!;

function addLog(text: string, status: LogEntry["status"] = "info") {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  logs.unshift({ at: `${hh}:${mm}:${ss}`, text, status });
  if (logs.length > 20) logs.pop();
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function makeQrSvg(data: string): string {
  if (!data) return "";
  try {
    const qr = qrcode(0, "M");
    qr.addData(data);
    qr.make();
    return qr.createSvgTag({ scalable: true, margin: 2 });
  } catch {
    return "";
  }
}

function formatPin(code?: string): string {
  if (!code || code.length !== 6) return code || "——— ———";
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

function formatCountdown(expiresAtMs?: number): string {
  if (!expiresAtMs) return "--:--";
  const sec = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function extractConversationIdFromUnknown(obj: unknown): string {
  if (!obj || typeof obj !== "object") return "";
  const rec = obj as Record<string, unknown>;
  for (const key of ["requestedConversationId", "conversationId", "conversation_id", "sessionId", "session_id"]) {
    if (typeof rec[key] === "string" && rec[key]) return (rec[key] as string).trim();
  }
  for (const nestedKey of ["antigravity", "com.google.antigravity", "context", "metadata"]) {
    if (rec[nestedKey] && typeof rec[nestedKey] === "object") {
      const found = extractConversationIdFromUnknown(rec[nestedKey]);
      if (found) return found;
    }
  }
  return "";
}

function applyExplicitConversationId(cid: string) {
  const clean = cid.trim();
  if (!clean) return;
  explicitConversationId = clean;
  if (boundConversationId !== clean) {
    boundConversationId = clean;
    addLog(`已自动锁定当前会话`, "info");
    render();
  }
}

function resolveConversationBinding(status: BridgeStatus | null, hostCtx: unknown) {
  // 1. Explicit conversationId from tool input / result ALWAYS wins (zero race condition!)
  if (explicitConversationId) {
    boundConversationId = explicitConversationId;
    return;
  }
  const fromStatus = extractConversationIdFromUnknown(status);
  if (fromStatus) {
    applyExplicitConversationId(fromStatus);
    return;
  }
  const fromHost = extractConversationIdFromUnknown(hostCtx);
  if (fromHost) {
    applyExplicitConversationId(fromHost);
    return;
  }
  // 2. Fallback only when launched via entrypoint `{}` without explicit ID:
  //    prefer a locked desktop conversation that does NOT already have another active relay attached.
  if (boundConversationId) return;
  const locked = status?.desktopLockedConversations || [];
  const activeRelays = status?.desktopRelays || [];
  const relayedIds = new Set(activeRelays.filter((r) => r.relayId !== relayId).map((r) => r.conversationId));
  const unbound = locked.find((c) => !relayedIds.has(c.conversationId));
  if (unbound) {
    boundConversationId = unbound.conversationId;
  } else if (locked.length > 0) {
    boundConversationId = locked[0].conversationId;
  }
}

async function callToolJson<T>(name: string, args: Record<string, unknown> = {}): Promise<T | null> {
  try {
    const result = await app.callServerTool({ name, arguments: args });
    if (result?.structuredContent) {
      return result.structuredContent as T;
    }
    const textBlock = (result?.content || []).find((c) => c.type === "text") as { text?: string } | undefined;
    if (textBlock?.text) {
      return JSON.parse(textBlock.text) as T;
    }
  } catch (err) {
    statusMessage = `桥接通信异常: ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

async function refreshStatus() {
  const data = await callToolJson<BridgeStatus>("agy_go_bridge_status", {});
  if (data) {
    bridgeStatus = data;
    if (data.ok) {
      resolveConversationBinding(data, app.getHostContext());
      const pairedCount = (data.pairedDevices || []).length;
      if (canSendMessage) {
        statusMessage = boundConversationId ? "双端自动实时同步中" : "已连接 · 等待会话同步";
      } else {
        statusMessage = pairedCount > 0
          ? `自动同步就绪 · 已连接 ${pairedCount} 台设备`
          : "桥接在线 · 用 iPhone 扫码即连";
      }
    } else {
      statusMessage = data.error || "未检测到本地 Agy Go Bridge（端口 47831）";
    }
  }
  render();
}

function extractCreatedConvId(sendResult: unknown): string {
  if (!sendResult || typeof sendResult !== "object") return "";
  const rec = sendResult as Record<string, unknown>;
  const meta = rec._meta as Record<string, unknown> | undefined;
  const agyMeta = meta?.["com.google.antigravity/message"] as Record<string, unknown> | undefined;
  if (agyMeta && typeof agyMeta.conversationId === "string") {
    return agyMeta.conversationId.trim();
  }
  return extractConversationIdFromUnknown(sendResult);
}

async function startRelayLoop() {
  if (pollingActive || !canSendMessage) return;
  pollingActive = true;

  while (pollingActive) {
    try {
      if (!boundConversationId) {
        await refreshStatus();
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }

      const targetConvId = boundConversationId;
      const resp = await callToolJson<{
        ok?: boolean;
        command?: RelayCommand | null;
        status?: BridgeStatus;
      }>("agy_go_relay_poll", {
        relayId,
        conversationId: targetConvId,
        canSendMessage: true,
      });

      if (resp?.status) {
        bridgeStatus = resp.status;
        if (resp.status.ok) {
          statusMessage = "双端自动实时同步中";
        }
        render();
      }

      const cmd = resp?.command;
      const hasAttachments = Array.isArray(cmd?.attachments) && cmd!.attachments!.length > 0;
      if (cmd && cmd.commandId && (cmd.text || hasAttachments)) {
        const isNewTarget = cmd.target === "new";
        const previewLabel = cmd.text
          ? cmd.text.slice(0, 48)
          : `[图片 ×${cmd.attachments?.length || 1}]`;
        addLog(isNewTarget ? `手机发起新对话：${previewLabel}` : `收到手机消息：${previewLabel}`, "info");
        render();
        try {
          const contentBlocks: Array<Record<string, unknown>> = [];
          if (cmd.text) {
            contentBlocks.push({ type: "text", text: cmd.text });
          }
          for (const att of cmd.attachments || []) {
            if (att.dataBase64 && att.mimeType && att.mimeType.startsWith("image/")) {
              contentBlocks.push({
                type: "image",
                data: att.dataBase64,
                mimeType: att.mimeType,
              });
            }
          }
          if (contentBlocks.length === 0) {
            contentBlocks.push({ type: "text", text: "请查看我上传的图片。" });
          }
          const messagePayload: Record<string, unknown> = {
            role: "user",
            content: contentBlocks,
          };
          if (isNewTarget) {
            messagePayload._meta = {
              "com.google.antigravity/message": { target: "new" },
            };
          }

          let sendRes: unknown;
          try {
            sendRes = await app.sendMessage(messagePayload as Parameters<typeof app.sendMessage>[0]);
          } catch (firstErr) {
            // Graceful fallback if host denies binary image blocks: attach local file paths as text
            const fallbackPaths = (cmd.attachments || []).map((a) => a.path).filter(Boolean);
            if (hasAttachments && fallbackPaths.length > 0) {
              const fallbackText =
                `${cmd.text || "请查看以下图片："}\n\n[手机端上传的图片文件：\n` +
                fallbackPaths.map((p) => `- ${p}`).join("\n") +
                "\n]";
              const fallbackPayload: Record<string, unknown> = {
                role: "user",
                content: [{ type: "text", text: fallbackText }],
              };
              if (isNewTarget) {
                fallbackPayload._meta = {
                  "com.google.antigravity/message": { target: "new" },
                };
              }
              sendRes = await app.sendMessage(fallbackPayload as Parameters<typeof app.sendMessage>[0]);
            } else {
              throw firstErr;
            }
          }
          const createdConvId = isNewTarget ? extractCreatedConvId(sendRes) : "";
          relayedCount++;
          addLog(
            isNewTarget
              ? "已在桌面端新建同步对话 ✓"
              : (hasAttachments ? `已同步文字与 ${cmd.attachments!.length} 张图片至桌面 ✓` : "已原位同步至桌面会话 ✓"),
            "sent"
          );
          await callToolJson("agy_go_relay_ack", {
            commandId: cmd.commandId,
            ok: true,
            createdConversationId: createdConvId || undefined,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          addLog(`同步投递失败：${msg}`, "error");
          await callToolJson("agy_go_relay_ack", {
            commandId: cmd.commandId,
            ok: false,
            error: msg,
          });
        }
        render();
      } else if (!resp || resp.ok === false) {
        await new Promise((r) => setTimeout(r, 1200));
      }
    } catch {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
}

async function rotatePairing() {
  const data = await callToolJson<BridgeStatus>("agy_go_rotate_pairing", {});
  if (data) {
    bridgeStatus = data;
    addLog("已刷新配对二维码与配对码", "info");
    render();
  }
}

function render() {
  const st = bridgeStatus;
  const online = Boolean(st?.ok);
  const locked = st?.desktopLockedConversations || [];
  const relays = st?.desktopRelays || [];
  const paired = st?.pairedDevices || [];
  const boundInfo = locked.find((c) => c.conversationId === boundConversationId);
  const deepLink = st?.pairingDeepLink || "";
  const qrSvg = deepLink ? makeQrSvg(deepLink) : "";

  const isGlobal = !canSendMessage;
  const showQrBlock = isGlobal || showQRInAux || paired.length === 0;

  root.innerHTML = `
    <div class="shell">
      <header class="header">
        <div class="brand">
          <div class="mark">
            <svg viewBox="0 0 128 128" width="20" height="20" fill="none">
              <path d="M59.5 17L19 94.5L59.5 75.5Z" fill="currentColor"/>
              <path d="M68.5 17L109 94.5L68.5 75.5Z" fill="currentColor" opacity="0.62"/>
              <path d="M30 109.5Q64 96.5 98 109.5" stroke="currentColor" stroke-width="7" stroke-linecap="round"/>
            </svg>
          </div>
          <div class="brand-copy">
            <div class="title">${escapeHtml(st?.hostName || "Agy Go")}</div>
            <div class="subtitle">
              <span class="dot ${online ? "dot-on" : "dot-off"}"></span>
              <span>${escapeHtml(statusMessage)}</span>
            </div>
          </div>
        </div>
        <button class="btn-ghost" id="btn-refresh" title="刷新状态">刷新</button>
      </header>

      ${
        canSendMessage
          ? `
      <section class="panel sync-hero">
        <div class="row-between">
          <span class="label">自动双向同步</span>
          <span class="pill ${boundConversationId && online ? "pill-on" : "pill-warn"}">
            ${boundConversationId && online ? "已自动接通" : "连接中"}
          </span>
        </div>
        <div class="session-title">${escapeHtml(boundInfo?.title || "当前桌面会话")}</div>
        <div class="meta-line">
          <span>无需任何设置 · 双端消息与工具输出实时原位对齐</span>
          <span>已同步 <strong>${relayedCount}</strong> 条</span>
        </div>
        ${
          paired.length > 0
            ? `<div class="actions-row">
                <button class="btn-secondary" id="btn-toggle-qr">${showQRInAux ? "收起配对二维码" : "添加新 iPhone 设备"}</button>
              </div>`
            : ""
        }
      </section>
      `
          : ""
      }

      ${
        online && showQrBlock
          ? `
      <section class="panel qr-panel">
        <div class="qr-card">${qrSvg}</div>
        <div class="qr-hint">用 iPhone 相机或 Agy Go 扫码，自动建立双向实时同步</div>
        <div class="pin-box">
          <span class="pin">${escapeHtml(formatPin(st?.pairingCode))}</span>
          <div class="pin-actions">
            <span class="countdown" id="countdown">${escapeHtml(formatCountdown(st?.pairingExpiresAtMs))}</span>
            <button class="btn-ghost" id="btn-rotate">换一个</button>
          </div>
        </div>
        <div class="net-list">
          ${
            st?.lanIp
              ? `<div class="net-row"><span>局域网</span><code>${escapeHtml(st.lanIp)}:${st.httpPort || 47831}</code></div>`
              : ""
          }
          ${
            st?.tailscaleIp
              ? `<div class="net-row"><span>Tailscale</span><code>${escapeHtml(st.tailscaleIp)}</code></div>`
              : ""
          }
        </div>
      </section>
      `
          : ""
      }

      ${
        isGlobal && online
          ? `
      <section class="panel">
        <div class="row-between">
          <span class="label">自动同步状态</span>
          <span class="pill pill-on">${relays.length > 0 ? `${relays.length} 个实时直连` : "自动待命"}</span>
        </div>
        <div class="muted">
          插件已启用全生命周期自动同步：桌面端任意对话的回复与工具进度会实时流向 iPhone；手机发出的消息也会自动原位送入桌面会话，无需额外开关或手动绑定。
        </div>
        ${
          relays.length > 0
            ? `<div class="log-list">
                ${relays
                  .map(
                    (r) => `<div class="log-item log-sent">
                      <span class="log-text">${escapeHtml(r.title || r.conversationId.slice(0, 8))}</span>
                      <span class="muted">实时直连 · ${r.relayedCount} 条</span>
                    </div>`
                  )
                  .join("")}
              </div>`
            : ""
        }
      </section>
      `
          : ""
      }

      ${
        canSendMessage && logs.length > 0
          ? `
      <section class="panel">
        <div class="row-between">
          <span class="label">实时同步记录</span>
          <span class="muted">低延迟直连</span>
        </div>
        <div class="log-list">
          ${logs
            .slice(0, 8)
            .map(
              (item) => `<div class="log-item log-${item.status}">
                <span class="log-time">${item.at}</span>
                <span class="log-text">${escapeHtml(item.text)}</span>
              </div>`
            )
            .join("")}
        </div>
      </section>
      `
          : ""
      }
    </div>
  `;

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    refreshStatus();
  });
  document.getElementById("btn-rotate")?.addEventListener("click", () => {
    rotatePairing();
  });
  document.getElementById("btn-toggle-qr")?.addEventListener("click", () => {
    showQRInAux = !showQRInAux;
    render();
  });
}

setInterval(() => {
  const el = document.getElementById("countdown");
  if (el && bridgeStatus?.pairingExpiresAtMs) {
    el.textContent = formatCountdown(bridgeStatus.pairingExpiresAtMs);
  }
}, 1000);

// Register handlers BEFORE connecting per SEP-1865 / Antigravity MCP Apps spec
app.ontoolinput = ({ arguments: args }) => {
  const cid = extractConversationIdFromUnknown(args);
  if (cid) {
    applyExplicitConversationId(cid);
  }
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent as BridgeStatus | undefined;
  if (sc && typeof sc === "object") {
    bridgeStatus = sc;
    const cid = extractConversationIdFromUnknown(sc);
    if (cid) {
      applyExplicitConversationId(cid);
    } else {
      resolveConversationBinding(sc, app.getHostContext());
    }
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  canSendMessage = Boolean(caps && caps.message);

  // Brief micro-yield so any queued `ontoolinput` / `ontoolresult` sets explicitConversationId first
  await new Promise((r) => setTimeout(r, 80));
  await refreshStatus();
  if (canSendMessage) {
    startRelayLoop();
  } else {
    setInterval(() => refreshStatus(), 5000);
  }
}

boot().catch((err) => {
  statusMessage = `初始化失败: ${err instanceof Error ? err.message : String(err)}`;
  render();
});
