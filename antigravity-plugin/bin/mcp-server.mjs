#!/usr/bin/env node
/**
 * Agy Go Official Antigravity MCP App Server
 *
 * - Exposes `open_agy_go_relay` with SEP-1865 MCP App UI (`ui://agy-go/relay.html`)
 *   mounted in both `aux_pane` (conversation side pane -> native `app.sendMessage()`)
 *   and `global` (left sidebar -> pairing QR & live sync overview).
 * - Exposes app-only tools (`agy_go_bridge_status`, `agy_go_relay_poll`,
 *   `agy_go_relay_ack`, `agy_go_rotate_pairing`) talking to loopback `127.0.0.1:47831`.
 * - Supports both in-place conversation delivery AND creating a new native desktop
 *   conversation in the same project (`target: "new"`, returning `createdConversationId`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const bridgeDir = process.env.AGY_BRIDGE_DATA_DIR || path.join(os.homedir(), ".agy-go-bridge");
const lsEndpointPath = path.join(bridgeDir, "ls-endpoint.json");
const bridgeBase = process.env.AGY_BRIDGE_URL || "http://127.0.0.1:47831";
const htmlPath = process.env.AGY_GO_RELAY_HTML || path.join(pluginRoot, "dist", "relay.html");
const APP_URI = "ui://agy-go/relay.html";

function persistDesktopLsEndpointIfPresent() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return;
  try {
    fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    const tmp = `${lsEndpointPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ address: addr, csrfToken: csrf, updatedAtMs: Date.now() }), { mode: 0o600 });
    fs.renameSync(tmp, lsEndpointPath);
  } catch {
    // ignore
  }
}

persistDesktopLsEndpointIfPresent();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function fetchBridgeJson(endpoint, opts = {}) {
  try {
    const res = await fetch(`${bridgeBase}${endpoint}`, {
      method: opts.method || "GET",
      headers: opts.body ? { "Content-Type": "application/json" } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs || 15_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data.error || `HTTP ${res.status}` };
    }
    return data;
  } catch (err) {
    return {
      ok: false,
      error: `无法连接本地 Agy Go Bridge (${bridgeBase})：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const TOOLS = [
  {
    name: "open_agy_go_relay",
    title: "Agy Go 自动同步",
    description:
      "挂载 Agy Go 双端自动实时同步通道并展示扫码配对状态。启用插件后自动静默连接，无需手动配置。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "当前桌面会话 ID",
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "ui/resourceUri": APP_URI,
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Agy Go" },
          { type: "global", title: "Agy Go" },
        ],
      },
    },
  },
  {
    name: "agy_go_bridge_status",
    title: "Fetch Agy Go Bridge status",
    description: "Internal app-only tool to fetch bridge status and pairing QR/PIN.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "agy_go_relay_poll",
    title: "Long-poll incoming mobile prompt for desktop relay",
    description: "Internal app-only tool that maintains live relay presence and waits for mobile prompts.",
    inputSchema: {
      type: "object",
      properties: {
        relayId: { type: "string" },
        conversationId: { type: "string" },
        canSendMessage: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "agy_go_relay_ack",
    title: "Acknowledge relayed mobile prompt",
    description: "Internal app-only tool confirming app.sendMessage() delivery.",
    inputSchema: {
      type: "object",
      properties: {
        commandId: { type: "string" },
        ok: { type: "boolean" },
        error: { type: "string" },
        createdConversationId: { type: "string" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "agy_go_rotate_pairing",
    title: "Rotate pairing QR & 6-digit PIN",
    description: "Internal app-only tool to generate a fresh pairing code.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] } },
  },
];

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;

  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: params.protocolVersion || "2024-11-05",
      capabilities: {
        tools: {},
        resources: {},
      },
      serverInfo: {
        name: "agy-go-relay",
        version: "2.0.0",
      },
    });
    return;
  }

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(id, { tools: TOOLS });
    return;
  }

  if (method === "resources/list") {
    sendResult(id, {
      resources: [
        {
          uri: APP_URI,
          name: "Agy Go Live Sync",
          description: "Agy Go zero-config bidirectional desktop-mobile sync UI",
          mimeType: "text/html;profile=mcp-app",
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    });
    return;
  }

  if (method === "resources/read") {
    if (params.uri !== APP_URI) {
      sendError(id, -32602, `Unknown resource URI: ${params.uri}`);
      return;
    }
    const html = fs.existsSync(htmlPath)
      ? fs.readFileSync(htmlPath, "utf8")
      : "<!doctype html><html><body>Missing relay.html; run npm run build</body></html>";
    sendResult(id, {
      contents: [
        {
          uri: APP_URI,
          mimeType: "text/html;profile=mcp-app",
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    });
    return;
  }

  if (method === "tools/call") {
    persistDesktopLsEndpointIfPresent();
    const toolName = String(params.name || "");
    const args = (params.arguments && typeof params.arguments === "object") ? params.arguments : {};

    if (toolName === "open_agy_go_relay") {
      const status = await fetchBridgeJson("/v1/admin/status", { timeoutMs: 4000 });
      const requestedConvId = typeof args.conversationId === "string" ? args.conversationId.trim() : "";
      const enriched = requestedConvId ? { ...status, requestedConversationId: requestedConvId } : status;
      const summary = status.ok
        ? `Agy Go 双端自动实时同步已就绪（主机：${status.hostName}，局域网 ${status.lanIp}:${status.httpPort}，活跃桌面同步通道 ${(status.desktopRelays || []).length} 个）。`
        : `Agy Go 插件已打开，暂未检测到本地 Bridge：${status.error || "离线"}`;
      sendResult(id, {
        content: [{ type: "text", text: summary }],
        structuredContent: enriched,
      });
      return;
    }

    if (toolName === "agy_go_bridge_status") {
      const status = await fetchBridgeJson("/v1/admin/status", { timeoutMs: 4000 });
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify(status) }],
        structuredContent: status,
      });
      return;
    }

    if (toolName === "agy_go_relay_poll") {
      const resp = await fetchBridgeJson("/v1/admin/desktop-relay/pull", {
        method: "POST",
        body: {
          relayId: String(args.relayId || ""),
          conversationId: String(args.conversationId || ""),
          canSendMessage: Boolean(args.canSendMessage),
        },
        timeoutMs: 14_000,
      });
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify(resp) }],
        structuredContent: resp,
      });
      return;
    }

    if (toolName === "agy_go_relay_ack") {
      const resp = await fetchBridgeJson("/v1/admin/desktop-relay/ack", {
        method: "POST",
        body: {
          commandId: String(args.commandId || ""),
          ok: Boolean(args.ok),
          error: args.error ? String(args.error) : undefined,
          createdConversationId: args.createdConversationId ? String(args.createdConversationId) : undefined,
        },
        timeoutMs: 4000,
      });
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify(resp) }],
        structuredContent: resp,
      });
      return;
    }

    if (toolName === "agy_go_rotate_pairing") {
      const status = await fetchBridgeJson("/v1/admin/rotate-pairing", {
        method: "POST",
        body: {},
        timeoutMs: 4000,
      });
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify(status) }],
        structuredContent: status,
      });
      return;
    }

    sendError(id, -32601, `Unknown tool: ${toolName}`);
    return;
  }

  if (id !== undefined) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (buffer.includes("\n")) {
    const nl = buffer.indexOf("\n");
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line || !line.startsWith("{")) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handleRequest(msg).catch((err) => {
      if (msg.id !== undefined) {
        sendError(msg.id, -32603, err instanceof Error ? err.message : String(err));
      }
    });
  }
});
