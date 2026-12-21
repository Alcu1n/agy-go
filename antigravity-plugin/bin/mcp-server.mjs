#!/usr/bin/env node
/**
 * Agy Go Official Antigravity MCP App Server (v3 — Unified CLI Workbench)
 *
 * - Exposes `open_agy_go_relay` with SEP-1865 MCP App UI (`ui://agy-go/relay.html`)
 *   mounted in both `global` (full-page left sidebar workbench) and `aux_pane`
 *   (compact side pane with `hideFloatingComposer: true`).
 * - Bridges Antigravity Desktop directly to the local Agy Go Bridge CLI Single-Engine
 *   over loopback (`127.0.0.1:47831`) using app-only tools (`visibility: ["app"]`),
 *   delivering real-time bidirectional mobile <-> desktop streaming with zero split-brain.
 */
import { execFile } from "node:child_process";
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
      headers: opts.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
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

function resolveDesktopLsCredentials() {
  const envAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const envCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (envAddr && envCsrf) return { address: envAddr, csrfToken: envCsrf };
  try {
    if (fs.existsSync(lsEndpointPath)) {
      const parsed = JSON.parse(fs.readFileSync(lsEndpointPath, "utf8"));
      if (parsed.address && parsed.csrfToken) {
        return { address: String(parsed.address), csrfToken: String(parsed.csrfToken) };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function pickMacFolder(promptText, defaultPath) {
  return new Promise((resolve) => {
    const safePrompt = String(promptText || "选择项目文件夹").slice(0, 80);
    const hasDefault = defaultPath && fs.existsSync(defaultPath) && fs.statSync(defaultPath).isDirectory();
    const lines = [];
    if (hasDefault) {
      lines.push(`set defaultLoc to POSIX file ${JSON.stringify(defaultPath)}`);
      lines.push(`set chosenFolder to choose folder with prompt ${JSON.stringify(safePrompt)} default location defaultLoc`);
    } else {
      lines.push(`set chosenFolder to choose folder with prompt ${JSON.stringify(safePrompt)}`);
    }
    lines.push("return POSIX path of chosenFolder");

    execFile("osascript", ["-e", lines.join("\n")], { timeout: 120_000 }, (err, stdout) => {
      if (err) {
        const msg = String(err.message || "");
        if (msg.includes("-128") || msg.toLowerCase().includes("cancel")) {
          resolve({ ok: true, cancelled: true });
        } else {
          resolve({ ok: false, error: msg });
        }
        return;
      }
      const chosen = String(stdout || "").trim().replace(/\/+$/, "") || "/";
      resolve({ ok: true, cancelled: false, path: chosen });
    });
  });
}

function openConversationInMacTerminal(conversationId, cwd) {
  return new Promise((resolve) => {
    if (!/^[a-zA-Z0-9_-]{6,80}$/.test(conversationId)) {
      resolve({ ok: false, error: "Invalid conversationId format" });
      return;
    }
    const safeCwd = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    const escapedCwd = safeCwd.replace(/'/g, "'\\''");
    const shellCmd = `cd '${escapedCwd}' && agy --server -r ${conversationId}`;
    const appleScript = [
      'tell application "Terminal"',
      "  activate",
      `  do script ${JSON.stringify(shellCmd)}`,
      "end tell",
    ].join("\n");
    execFile("osascript", ["-e", appleScript], { timeout: 5000 }, (err) => {
      if (err) {
        resolve({ ok: false, error: err.message, command: shellCmd });
      } else {
        resolve({ ok: true, command: shellCmd });
      }
    });
  });
}

const APP_ONLY_META = { ui: { visibility: ["app"] } };

const TOOLS = [
  {
    name: "open_agy_go_relay",
    title: "Agy Go 工作台",
    description:
      "打开 Agy Go 桌面实时工作台：同步查看和续聊所有 iPhone 移动端 CLI 会话、审批命令、查看 Git Diff 及配对设备。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "可选：需要定位打开的会话 ID",
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "ui/resourceUri": APP_URI,
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "global", title: "Agy Go" },
          { type: "aux_pane", title: "Agy Go", hideFloatingComposer: true },
        ],
      },
    },
  },
  {
    name: "agy_go_workspace_snapshot",
    title: "Load Agy Go workspace snapshot",
    description: "Fetch projects, CLI conversations, quota, models, settings, and live bridge status.",
    inputSchema: {
      type: "object",
      properties: {
        includeArchived: { type: "boolean" },
        forceQuota: { type: "boolean" },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "agy_go_wait_workspace",
    title: "Wait for workspace updates",
    description: "Long-poll for changes in projects, conversations, or run states.",
    inputSchema: {
      type: "object",
      properties: {
        sinceVersion: { type: "number" },
        includeArchived: { type: "boolean" },
        waitMs: { type: "number" },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "agy_go_get_events",
    title: "Stream conversation events",
    description: "Fetch or long-poll incremental events for a conversation after a cursor sequence.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string" },
        afterSequence: { type: "number" },
        waitMs: { type: "number" },
      },
      required: ["conversationId"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "agy_go_rpc",
    title: "Invoke Agy Go Bridge RPC",
    description: "Invoke an allowlisted RemoteControlService RPC on loopback Bridge.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string" },
        params: { type: "object" },
      },
      required: ["method"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "agy_go_read_image",
    title: "Read safe inline image attachment",
    description: "Return a base64 data URI for an attachment or workspace image.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        projectId: { type: "string" },
        conversationId: { type: "string" },
      },
      required: ["path"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "agy_go_export_to_desktop",
    title: "Export CLI conversation context to Desktop native list",
    description: "Build full lossless export payload and optionally create a native Desktop Antigravity conversation.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string" },
        createNativeDesktop: { type: "boolean" },
      },
      required: ["conversationId"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "agy_go_open_terminal",
    title: "Open conversation in macOS Terminal via agy --server -r",
    description: "Launches macOS Terminal attached to the exact CLI conversation UUID.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string" },
        cwd: { type: "string" },
      },
      required: ["conversationId"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "agy_go_pick_folder",
    title: "Open native macOS folder chooser",
    description: "Opens Finder folder picker to select an existing project folder or parent directory.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        defaultPath: { type: "string" },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "agy_go_rotate_pairing",
    title: "Rotate pairing QR & 6-digit PIN",
    description: "Generate a fresh one-time pairing code and QR payload.",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: "agy_go_bridge_status",
    title: "Fetch Agy Go Bridge status",
    description: "Fetch bridge admin status and pairing QR/PIN.",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_ONLY_META,
  },
];

function toolResponse(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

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
        version: "3.0.0",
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
          name: "Agy Go Workbench",
          description: "Agy Go real-time mobile <-> desktop CLI single-engine workbench",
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
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};

    if (toolName === "open_agy_go_relay") {
      const snapshot = await fetchBridgeJson("/v1/admin/workbench/snapshot", { timeoutMs: 5000 });
      const requestedConvId = typeof args.conversationId === "string" ? args.conversationId.trim() : "";
      const payload = requestedConvId ? { ...snapshot, requestedConversationId: requestedConvId } : snapshot;
      const st = snapshot.status || {};
      const summary = snapshot.ok
        ? `Agy Go 桌面工作台已就绪（主机：${st.hostName || "Mac"}，CLI 单引擎，已同步 ${(snapshot.projects || []).length} 个项目 / ${(snapshot.conversations || []).length} 个会话）。`
        : `Agy Go 工作台暂未连接到本地 Bridge：${snapshot.error || "离线"}`;
      sendResult(id, {
        content: [{ type: "text", text: summary }],
        structuredContent: payload,
      });
      return;
    }

    if (toolName === "agy_go_workspace_snapshot") {
      const qs = new URLSearchParams();
      if (args.includeArchived) qs.set("includeArchived", "1");
      if (args.forceQuota) qs.set("forceQuota", "1");
      const query = qs.toString();
      const resp = await fetchBridgeJson(`/v1/admin/workbench/snapshot${query ? `?${query}` : ""}`, {
        timeoutMs: 6000,
      });
      sendResult(id, toolResponse(resp));
      return;
    }

    if (toolName === "agy_go_wait_workspace") {
      const waitMs = Math.max(0, Math.min(12_000, Number(args.waitMs || 10_000)));
      const resp = await fetchBridgeJson("/v1/admin/workbench/wait-workspace", {
        method: "POST",
        body: {
          sinceVersion: Number(args.sinceVersion || 0),
          includeArchived: Boolean(args.includeArchived),
          waitMs,
        },
        timeoutMs: waitMs + 4000,
      });
      sendResult(id, toolResponse(resp));
      return;
    }

    if (toolName === "agy_go_get_events") {
      const waitMs = Math.max(0, Math.min(12_000, Number(args.waitMs || 0)));
      const resp = await fetchBridgeJson("/v1/admin/workbench/events", {
        method: "POST",
        body: {
          conversationId: String(args.conversationId || ""),
          afterSequence: Number(args.afterSequence || 0),
          waitMs,
        },
        timeoutMs: waitMs + 5000,
      });
      sendResult(id, toolResponse(resp));
      return;
    }

    if (toolName === "agy_go_rpc") {
      const resp = await fetchBridgeJson("/v1/admin/workbench/rpc", {
        method: "POST",
        body: {
          method: String(args.method || ""),
          params: args.params && typeof args.params === "object" ? args.params : {},
        },
        timeoutMs: 25_000,
      });
      sendResult(id, toolResponse(resp));
      return;
    }

    if (toolName === "agy_go_read_image") {
      const resp = await fetchBridgeJson("/v1/admin/workbench/image", {
        method: "POST",
        body: {
          path: String(args.path || ""),
          projectId: args.projectId ? String(args.projectId) : "",
          conversationId: args.conversationId ? String(args.conversationId) : undefined,
        },
        timeoutMs: 8000,
      });
      sendResult(id, toolResponse(resp));
      return;
    }

    if (toolName === "agy_go_export_to_desktop") {
      const resp = await fetchBridgeJson("/v1/admin/workbench/export-payload", {
        method: "POST",
        body: { conversationId: String(args.conversationId || "") },
        timeoutMs: 8000,
      });
      if (!resp.ok || !args.createNativeDesktop) {
        sendResult(id, toolResponse(resp));
        return;
      }
      const ls = resolveDesktopLsCredentials();
      if (!ls) {
        sendResult(
          id,
          toolResponse({
            ...resp,
            nativeCreated: false,
            note: "当前未检测到桌面原生 LS 凭证，已提供完整导入文本可直接粘贴或通过辅助栏发送。",
          })
        );
        return;
      }
      try {
        const createRes = await fetch(`http://${ls.address}/product.v1.ConversationService/CreateConversation`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": ls.csrfToken,
          },
          body: JSON.stringify({
            title: String(resp.title || "导入会话"),
            prompt: [{ text: String(resp.exportPrompt || "") }],
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (createRes.ok) {
          const createdData = await createRes.json().catch(() => ({}));
          sendResult(
            id,
            toolResponse({
              ...resp,
              nativeCreated: true,
              nativeConversationId: createdData?.conversation?.id || "",
            })
          );
          return;
        }
        sendResult(
          id,
          toolResponse({
            ...resp,
            nativeCreated: false,
            note: `桌面原生接口返回 HTTP ${createRes.status}，已提供完整导入文本。`,
          })
        );
        return;
      } catch (err) {
        sendResult(
          id,
          toolResponse({
            ...resp,
            nativeCreated: false,
            note: `无法连接桌面原生接口：${err instanceof Error ? err.message : String(err)}`,
          })
        );
        return;
      }
    }

    if (toolName === "agy_go_open_terminal") {
      const res = await openConversationInMacTerminal(
        String(args.conversationId || ""),
        args.cwd ? String(args.cwd) : ""
      );
      sendResult(id, toolResponse(res));
      return;
    }

    if (toolName === "agy_go_pick_folder") {
      const res = await pickMacFolder(
        args.prompt ? String(args.prompt) : "选择项目文件夹",
        args.defaultPath ? String(args.defaultPath) : ""
      );
      sendResult(id, toolResponse(res));
      return;
    }

    if (toolName === "agy_go_rotate_pairing") {
      const status = await fetchBridgeJson("/v1/admin/rotate-pairing", {
        method: "POST",
        body: {},
        timeoutMs: 4000,
      });
      sendResult(id, toolResponse(status));
      return;
    }

    if (toolName === "agy_go_bridge_status") {
      const status = await fetchBridgeJson("/v1/admin/status", { timeoutMs: 4000 });
      sendResult(id, toolResponse(status));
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
