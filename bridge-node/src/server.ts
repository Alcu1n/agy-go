import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { execFileSync } from "node:child_process";
import { EventStore } from "./event-store.ts";
import { SecurityManager } from "./security.ts";
import { BUILTIN_SLASH_COMMANDS, WorkspaceEngine, detectMimeType } from "./workspace-engine.ts";
import { PtyManager } from "./pty-manager.ts";
import { AntigravityAdapter } from "./antigravity-adapter.ts";
import type { AcpSpawnConfig } from "./persistent-acp-pool.ts";
import { HostDiscoveryAndPower } from "./discovery.ts";
import { syncDesktopPluginIcon } from "./plugin-icon.ts";
import type { ApprovalDecision, ContextReference, Conversation, HostSettings, PairingQRPayload } from "./types.ts";

export interface BridgeServerOptions {
  port: number;
  tlsPort?: number;
  host?: string;
  dataDir: string;
  appDataDir?: string;
  pluginDir?: string;
  workspaces: string[];
  demoMode?: boolean;
  relayUrl?: string;
  allowDevBypassPairing?: boolean;
  acpSpawnConfig?: () => AcpSpawnConfig;
  autoStartCliServer?: boolean;
}

export class AgyBridgeServer {
  public readonly store: EventStore;
  public readonly security: SecurityManager;
  public readonly workspace: WorkspaceEngine;
  public readonly pty: PtyManager;
  public readonly adapter: AntigravityAdapter;
  public readonly discovery: HostDiscoveryAndPower;

  private readonly opts: BridgeServerOptions;
  private httpServer: http.Server | null = null;
  private httpsServer: https.Server | null = null;
  private relayPollTimer: NodeJS.Timeout | null = null;
  private agyVersion = "1.5.21";
  private readonly startedAtMs = Date.now();
  private actualHttpPort: number;
  private actualTlsPort?: number;
  private workspaceVersion = 1;
  private unsubscribeWorkspaceVersion: (() => void) | null = null;

  constructor(opts: BridgeServerOptions) {
    this.opts = opts;
    this.actualHttpPort = opts.port;
    this.actualTlsPort = opts.tlsPort;
    this.store = new EventStore(opts.dataDir);
    this.security = new SecurityManager(opts.dataDir);
    this.workspace = new WorkspaceEngine(this.store, opts.appDataDir, opts.dataDir);
    this.pty = new PtyManager();
    this.discovery = new HostDiscoveryAndPower();
    this.adapter = new AntigravityAdapter(this.store, this.workspace, {
      demoMode: opts.demoMode,
      appDataDir: opts.appDataDir,
      dataDir: opts.dataDir,
      acpSpawnConfig: opts.acpSpawnConfig,
      autoStartCliServer: opts.autoStartCliServer,
      onPushEvent: (conversationId, title, body, riskLevel, approvalId) => {
        this.dispatchEncryptedPush(conversationId, title, body, riskLevel, approvalId).catch(() => {});
      }
    });
    this.unsubscribeWorkspaceVersion = this.store.subscribeWorkspace(() => {
      this.workspaceVersion++;
    });

    this.agyVersion = detectAgyVersion();
    if (!opts.demoMode) {
      this.store.ensureEngineScope(`cli_single_engine_v2:${path.resolve(this.workspace.appDataDir)}`);
    }
    this.workspace.syncCliProjectsFromDb();
    const existingRoots = new Set(this.store.listProjects().map((p) => p.rootPath));
    for (const ws of opts.workspaces) {
      const resolved = path.resolve(ws);
      if (!existingRoots.has(resolved)) {
        this.workspace.registerWorkspace(resolved);
      }
    }
    if (opts.demoMode) {
      this.seedInitialStateIfEmpty();
    }
  }

  private seedInitialStateIfEmpty(): void {
    const projects = this.store.listProjects();
    if (projects.length === 0) return;
    const primaryProject = projects[0];
    const existingConvs = this.store.listConversations(undefined, true);
    if (existingConvs.length > 0) return;

    const now = Date.now();
    const convId = "conv_welcome_agy_go";
    const conv: Conversation = {
      id: convId,
      projectId: primaryProject.id,
      title: "Agy Go 多路径重连与流式渲染联调",
      summary: "已接入 Bonjour LAN / Tailscale / E2EE Relay，等待验收高危审批与 Diff 审阅",
      runState: "RUN_STATE_IDLE",
      model: "Gemini 4 Neon",
      effort: "high",
      pinned: true,
      starred: true,
      archived: false,
      tags: ["ios", "remote", "multipath"],
      groupId: "",
      latestSequence: 0,
      createdAtMs: now - 180_000,
      updatedAtMs: now - 10_000,
      source: "acp"
    };
    this.store.upsertConversation(conv);

    const turnId = "turn_seed_1";
    this.store.appendEvent(convId, turnId, {
      type: "userMessage",
      clientMsgId: "seed_msg_1",
      text: "请检查当前工作区架构，准备远程联调并演示 Diff 审阅与终端执行审批。",
      references: [{ kind: "file", value: "PRD-Technical-Design.md", displayLabel: "@PRD-Technical-Design.md" }]
    });
    this.store.appendEvent(convId, turnId, {
      type: "thinkingDelta",
      delta: "已读取工作区 PRD 与 Proto 契约，检测到 Agy-Go Bridge 运行于本机，局域网 Bonjour 与 SQLite WAL Event Store 均已就绪。",
      completed: true
    });
    this.store.appendEvent(convId, turnId, {
      type: "toolCall",
      toolCall: {
        callId: "seed_tool_1",
        toolName: "read_file",
        category: "read",
        summary: "读取 PRD-Technical-Design.md 与 proto/agy/remote/v1/service.proto",
        argumentsJson: "{\"path\":\"PRD-Technical-Design.md\"}",
        outputPreview: "Loaded 6 proto contracts and 25 PRD feature requirements.",
        status: "succeeded",
        durationMs: 145
      }
    });
    this.store.appendEvent(convId, turnId, {
      type: "toolCall",
      toolCall: {
        callId: "seed_tool_2",
        toolName: "git_status",
        category: "search",
        summary: "检查工作区 Git 分支与未提交变更",
        argumentsJson: "{\"cmd\":\"git status --porcelain\"}",
        outputPreview: "Workspace ready for live diff inspection.",
        status: "succeeded",
        durationMs: 82
      }
    });
    this.store.appendEvent(convId, turnId, {
      type: "subagentState",
      subagent: {
        agentId: "sub_transport_1",
        parentAgentId: "root",
        role: "Multipath Transport Monitor",
        status: "done",
        focus: "LAN Bonjour + Tailscale + E2EE Relay 通道自检通过",
        updatedAtMs: now - 15_000
      }
    });
    this.store.appendEvent(convId, turnId, {
      type: "textDelta",
      delta:
        "宿主机 **Agy-Go Bridge** 已在线并完成工作区索引。\n\n" +
        "### 当前就绪能力\n" +
        "- **零信任实时同步**：支持 `after_sequence` 单调游标断线续传，切换 Wi-Fi / 5G 零丢字。\n" +
        "- **原生辅助工作台**：点击顶栏角标即可切换 **Diff 审阅**、**交互式 PTY 终端**、**Artifacts / Mermaid 预览**与 **Subagents 监控**。\n" +
        "- **触发审批体验**：直接发送包含 `测试`、`执行` 或 `发布` 的消息，即可在底部体验 **Sticky Approval 审批条** 与高危 **Face ID** 二次验证。\n\n" +
        "```swift\n" +
        "// 局域网 TLS 1.3 + SPKI Pinning 自动重连\n" +
        "let endpoint = MultipathEndpoint.bonjour(name: \"_agy-remote._tcp\", spkiPin: host.spkiSha256)\n" +
        "try await transport.connect(to: endpoint, resumeAfter: session.lastSeenSeq)\n" +
        "```",
      completed: true
    });
    this.store.appendEvent(convId, turnId, {
      type: "runStateChanged",
      state: "RUN_STATE_IDLE",
      focus: "Ready"
    });

    // Secondary desktop-mirrored conversation to demonstrate multi-conversation switching
    const conv2Id = "conv_desktop_refactor";
    this.store.upsertConversation({
      id: conv2Id,
      projectId: primaryProject.id,
      title: "重构流式 Markdown 块级冻结渲染器",
      summary: "桌面端 Antigravity 2.0 同步会话 · ProMotion 120Hz 优化",
      runState: "RUN_STATE_IDLE",
      model: "Gemini 4 Carbon",
      effort: "medium",
      pinned: false,
      starred: false,
      archived: false,
      tags: ["swiftui", "perf"],
      groupId: "",
      latestSequence: 0,
      createdAtMs: now - 720_000,
      updatedAtMs: now - 300_000,
      source: "desktop_mirror"
    });
    this.store.appendEvent(conv2Id, "turn_seed_2", {
      type: "userMessage",
      clientMsgId: "seed_msg_2",
      text: "如何保证 100 tokens/s 流式输出时 SwiftUI 不触发整屏重绘？",
      references: []
    });
    this.store.appendEvent(conv2Id, "turn_seed_2", {
      type: "textDelta",
      delta:
        "核心策略是 **Two-Phase Block Freezing（两段式块级冻结）**：\n\n" +
        "1. 历史已闭合段落、代码块与表格转为不可变 `FrozenMarkdownBlock`，赋予稳定 ID。\n" +
        "2. 后台 `StreamCoalescerActor` 按 `24ms` 节流合并增量 Token，仅更新末尾唯一的 `ActiveTailBlock`。\n" +
        "3. 实测可在 iPhone ProMotion 120Hz 屏幕上稳定保持 118–120fps，零滚动跳动。",
      completed: true
    });
  }

  public buildPairingDeepLink(payload: Omit<PairingQRPayload, "deepLink">): string {
    const params = new URLSearchParams();
    params.set("v", String(payload.v));
    params.set("id", payload.hostId);
    params.set("n", payload.hostName);
    params.set("h", payload.lanHost);
    params.set("p", String(payload.lanPort));
    params.set("tls", payload.tlsEnabled ? "1" : "0");
    params.set("s", payload.pairingSecret);
    if (payload.pairingCode) params.set("c", payload.pairingCode);
    if (payload.tailscaleHostname) params.set("t", payload.tailscaleHostname);
    if (payload.spkiSha256) params.set("pin", payload.spkiSha256);
    if (payload.relayUrl) params.set("r", payload.relayUrl);
    if (payload.relayChannelId && payload.relayUrl) params.set("rc", payload.relayChannelId);
    return `agygo://pair?${params.toString().replace(/\+/g, "%20")}`;
  }

  public getPairingQRPayload(forceRotate = false): PairingQRPayload {
    const ticket = forceRotate ? this.security.createPairingTicket() : this.security.getActiveTicket();
    const useTls = Boolean(this.httpsServer && this.actualTlsPort);
    const base: Omit<PairingQRPayload, "deepLink"> = {
      v: 1,
      hostId: this.security.identity.hostId,
      hostName: this.security.identity.hostName,
      lanHost: this.discovery.detectLanIp(),
      lanPort: useTls ? (this.actualTlsPort || this.actualHttpPort) : this.actualHttpPort,
      tlsEnabled: useTls,
      spkiSha256: this.security.identity.spkiSha256,
      pairingSecret: ticket.secret,
      pairingCode: ticket.code,
      expiresAtMs: ticket.expiresAtMs,
      tailscaleHostname: this.discovery.detectTailscaleHostname(),
      relayUrl: this.opts.relayUrl,
      relayChannelId: this.security.identity.relayChannelId,
      hostX25519PubKey: this.security.identity.x25519PublicKeyBase64
    };
    return { ...base, deepLink: this.buildPairingDeepLink(base) };
  }

  public getAdminStatus(forceRotatePairing = false): Record<string, unknown> {
    const qr = this.getPairingQRPayload(forceRotatePairing);
    const conversations = this.store.listConversations(undefined, false);
    const activeRunCount = conversations.filter(
      (c) => c.runState === "RUN_STATE_RUNNING" || c.runState === "RUN_STATE_WAITING_APPROVAL" || c.runState === "RUN_STATE_WAITING_ANSWER"
    ).length;
    return {
      ok: true,
      pid: process.pid,
      mode: this.opts.demoMode ? "demo" : "live",
      hostId: this.security.identity.hostId,
      hostName: this.security.identity.hostName,
      lanIp: this.discovery.detectLanIp(),
      tailscaleIp: this.discovery.detectTailscaleHostname() || null,
      httpPort: this.actualHttpPort,
      tlsPort: this.actualTlsPort || null,
      tlsEnabled: Boolean(this.httpsServer && this.actualTlsPort),
      protocolVersion: "1.0.0",
      agyVersion: this.agyVersion,
      uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)),
      keepAwake: this.discovery.isKeepAwakeActive(),
      projectCount: this.store.listProjects().length,
      conversationCount: conversations.length,
      activeRunCount,
      pairedDevices: this.security.listDevices().sort((a, b) => b.lastSeenMs - a.lastSeenMs),
      pairingCode: qr.pairingCode || "",
      pairingExpiresAtMs: qr.expiresAtMs || 0,
      pairingDeepLink: qr.deepLink || "",
      pairingQrJson: JSON.stringify(qr),
      spkiSha256: this.security.identity.spkiSha256,
      desktopLockedConversations: this.adapter.listDesktopLockedConversations(),
      desktopRelays: this.adapter.listActiveDesktopRelays(),
      lsEndpointReady: this.adapter.isCliServerReady(),
      desktopAppRunning: false,
      engineMode: this.adapter.getEngineMode(),
      cliServerReady: this.adapter.isCliServerReady(),
      acpWorkerWarm: this.adapter.isAcpWorkerWarm()
    };
  }

  public async start(): Promise<{ port: number; tlsPort?: number }> {
    const host = this.opts.host || "0.0.0.0";
    this.httpServer = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      });
    });

    await new Promise<void>((resolve) => {
      this.httpServer!.listen(this.opts.port, host, () => resolve());
    });
    const actualPort = (this.httpServer.address() as { port: number }).port;
    this.actualHttpPort = actualPort;

    let actualTlsPort: number | undefined;
    if (this.opts.tlsPort !== undefined && this.security.identity.tlsCertPem && this.security.identity.tlsKeyPem) {
      this.httpsServer = https.createServer(
        {
          cert: this.security.identity.tlsCertPem,
          key: this.security.identity.tlsKeyPem,
          minVersion: "TLSv1.3"
        },
        (req, res) => {
          this.handleRequest(req, res).catch((err) => {
            sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
          });
        }
      );
      await new Promise<void>((resolve) => {
        this.httpsServer!.listen(this.opts.tlsPort, host, () => resolve());
      });
      actualTlsPort = (this.httpsServer.address() as { port: number }).port;
      this.actualTlsPort = actualTlsPort;
    }

    // Broadcast Bonjour service on LAN
    this.discovery.startBonjour(this.security.identity.hostName, actualTlsPort || actualPort, {
      hostId: this.security.identity.hostId,
      name: this.security.identity.hostName,
      lanIp: this.discovery.detectLanIp(),
      proto: "v1",
      tls: actualTlsPort ? "1" : "0",
      httpPort: String(actualPort),
      spki: this.security.identity.spkiSha256.slice(0, 16)
    });

    process.once("exit", () => {
      this.discovery.stopAll();
    });

    // Keep awake dynamically when host settings enabled and runs active
    const settings = this.store.getHostSettings();
    if (settings.keepAwakeOnActiveRun) {
      this.store.subscribeAll((evt) => {
        if (evt.payload.type === "runStateChanged") {
          const anyRunning = this.store
            .listConversations(undefined, false)
            .some((c) => c.runState === "RUN_STATE_RUNNING" || c.runState === "RUN_STATE_WAITING_APPROVAL");
          this.discovery.setKeepAwake(anyRunning && this.store.getHostSettings().keepAwakeOnActiveRun);
        }
      });
    }

    this.adapter.startDesktopMirror();
    if (this.opts.relayUrl) {
      this.startRelayBridge(this.opts.relayUrl);
    }

    return { port: actualPort, tlsPort: actualTlsPort };
  }

  public async stop(): Promise<void> {
    if (this.relayPollTimer) clearInterval(this.relayPollTimer);
    this.unsubscribeWorkspaceVersion?.();
    this.unsubscribeWorkspaceVersion = null;
    this.adapter.stop();
    this.pty.closeAll();
    this.discovery.stopAll();
    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
    }
    if (this.httpsServer) {
      await new Promise<void>((resolve) => this.httpsServer!.close(() => resolve()));
    }
    this.store.close();
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    if (this.opts.allowDevBypassPairing) return true;
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const queryToken = url.searchParams.get("token") || "";
    const token = bearer || queryToken;
    return this.security.authenticateToken(token) !== null;
  }

  private isLoopback(req: http.IncomingMessage): boolean {
    const remoteAddr = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    return remoteAddr === "127.0.0.1" || remoteAddr === "::1";
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Connect-Protocol-Version, X-Agy-Client-Id");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    // Public endpoints: health, pairing, pairing QR (local/Tailscale only)
    if (pathname === "/health" && req.method === "GET") {
      const conversations = this.store.listConversations(undefined, false);
      const activeRunCount = conversations.filter(
        (c) => c.runState === "RUN_STATE_RUNNING" || c.runState === "RUN_STATE_WAITING_APPROVAL" || c.runState === "RUN_STATE_WAITING_ANSWER"
      ).length;
      sendJson(res, 200, {
        ok: true,
        hostId: this.security.identity.hostId,
        hostName: this.security.identity.hostName,
        lanIp: this.discovery.detectLanIp(),
        httpPort: this.actualHttpPort,
        tlsEnabled: Boolean(this.httpsServer && this.actualTlsPort),
        protocolVersion: "1.0.0",
        agyVersion: this.agyVersion,
        spkiSha256: this.security.identity.spkiSha256,
        keepAwake: this.discovery.isKeepAwakeActive(),
        tailscaleHostname: this.discovery.detectTailscaleHostname() || null,
        pairedDeviceCount: this.security.listDevices().length,
        projectCount: this.store.listProjects().length,
        conversationCount: conversations.length,
        activeRunCount,
        demoMode: Boolean(this.opts.demoMode)
      });
      return;
    }

    // Loopback-only local companion app admin APIs (used by Agy Go Bridge macOS Menu Bar app)
    if (pathname.startsWith("/v1/admin/")) {
      if (!this.isLoopback(req)) {
        sendJson(res, 403, { error: "Admin endpoints are restricted to loopback (127.0.0.1)" });
        return;
      }
      if (pathname === "/v1/admin/status" && req.method === "GET") {
        sendJson(res, 200, this.getAdminStatus(false));
        return;
      }
      if (pathname === "/v1/admin/rotate-pairing" && req.method === "POST") {
        sendJson(res, 200, this.getAdminStatus(true));
        return;
      }
      if (pathname === "/v1/admin/devices/revoke" && req.method === "POST") {
        const body = await readJsonBody(req);
        const revoked = this.security.revokeDevice(String(body.clientId || ""));
        sendJson(res, 200, { revoked, ...this.getAdminStatus(false) });
        return;
      }
      if (pathname === "/v1/admin/keep-awake" && req.method === "POST") {
        const body = await readJsonBody(req);
        const enabled = Boolean(body.enabled);
        const active = this.discovery.setKeepAwake(enabled);
        this.store.saveHostSettings({ ...this.store.getHostSettings(), keepAwakeOnActiveRun: enabled });
        sendJson(res, 200, { keepAwake: active });
        return;
      }
      if (pathname === "/v1/admin/desktop-relay/check" && req.method === "GET") {
        const conversationId = url.searchParams.get("conversationId") || "";
        const relayConnected = conversationId ? this.adapter.hasActiveDesktopRelay(conversationId) : false;
        const desktopLocked = conversationId ? this.adapter.isLockedByDesktopLS(conversationId) : false;
        sendJson(res, 200, {
          ok: true,
          conversationId,
          desktopLocked,
          relayConnected
        });
        return;
      }
      if (pathname === "/v1/admin/desktop-relay/pull" && req.method === "POST") {
        // Legacy MCP App relay poll endpoint kept as graceful no-op in CLI single-engine mode
        sendJson(res, 200, {
          ok: true,
          command: null,
          status: this.getAdminStatus(false)
        });
        return;
      }
      if (pathname === "/v1/admin/desktop-relay/ack" && req.method === "POST") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === "/v1/admin/workbench" && req.method === "GET") {
        const htmlCandidates = [
          path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../antigravity-plugin/dist/relay.html"),
          path.join(os.homedir(), ".gemini", "config", "plugins", "agy-go", "dist", "relay.html")
        ];
        const htmlFile = htmlCandidates.find((p) => fs.existsSync(p));
        if (!htmlFile) {
          sendJson(res, 404, { error: "Workbench HTML not built yet. Run npm run build in antigravity-plugin." });
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
        res.end(fs.readFileSync(htmlFile, "utf8"));
        return;
      }
      if (pathname === "/v1/admin/workbench/snapshot" && req.method === "GET") {
        const includeArchived = url.searchParams.get("includeArchived") === "1";
        const forceQuota = url.searchParams.get("forceQuota") === "1";
        const requestedId = (url.searchParams.get("conversationId") || "").trim();
        const projects = this.workspace.refreshProjects();
        const conversations = this.store
          .listConversations(undefined, includeArchived)
          .map((c) => this.adapter.decorateConversation(c));
        // Never block initial workbench paint on slow CLI quota fallback; cap wait at 350ms unless forced
        const quotaPromise = this.adapter.getAccountQuota(forceQuota).catch(() => null);
        const quota = forceQuota
          ? await quotaPromise
          : await Promise.race([
              quotaPromise,
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 350))
            ]);
        const activeConvs = conversations.filter((c) => !c.archived);
        let initialConvId =
          (requestedId && conversations.find((c) => c.id === requestedId)?.id) ||
          activeConvs.find((c) => c.runState === "RUN_STATE_RUNNING")?.id ||
          "";
        if (!initialConvId && activeConvs.length > 0) {
          // Prefer most recent conversation that actually has transcript/events on disk
          const withHistory = activeConvs.find((c) => {
            if (c.latestSequence > 0) return true;
            const tp = path.join(this.workspace.appDataDir, "brain", c.id, ".system_generated", "logs", "transcript.jsonl");
            return fs.existsSync(tp);
          });
          initialConvId = (withHistory || activeConvs[0]).id;
        }
        let initialEvents: unknown[] = [];
        let initialLatestSequence = 0;
        if (initialConvId) {
          this.adapter.syncTranscriptForConversation(initialConvId);
          const evts = this.store.getEventsAfter(initialConvId, 0, 0);
          initialEvents = evts;
          initialLatestSequence = evts.length > 0 ? evts[evts.length - 1].sequence : 0;
        }
        sendJson(res, 200, {
          ok: true,
          workspaceVersion: this.workspaceVersion,
          status: this.getAdminStatus(false),
          projects,
          conversations,
          quota,
          models: this.workspace.discoverModels(),
          hostSettings: this.store.getHostSettings(),
          initialConversationId: initialConvId || undefined,
          initialEvents,
          initialLatestSequence
        });
        return;
      }
      if (pathname === "/v1/admin/workbench/wait-workspace" && req.method === "POST") {
        const body = await readJsonBody(req);
        const sinceVersion = Number(body.sinceVersion || 0);
        const includeArchived = Boolean(body.includeArchived);
        const waitMs = Math.max(0, Math.min(12_000, Number(body.waitMs || 0)));
        if (waitMs > 0 && sinceVersion >= this.workspaceVersion) {
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              unsub();
              req.off("close", finish);
              resolve();
            };
            const unsub = this.store.subscribeWorkspace(finish);
            const timer = setTimeout(finish, waitMs);
            req.on("close", finish);
          });
        }
        sendJson(res, 200, {
          ok: true,
          changed: this.workspaceVersion > sinceVersion,
          workspaceVersion: this.workspaceVersion,
          status: this.getAdminStatus(false),
          hostSettings: this.store.getHostSettings(),
          projects: this.store.listProjects(),
          conversations: this.store
            .listConversations(undefined, includeArchived)
            .map((c) => this.adapter.decorateConversation(c))
        });
        return;
      }
      if (pathname === "/v1/admin/workbench/events" && req.method === "POST") {
        const body = await readJsonBody(req);
        const conversationId = String(body.conversationId || "").trim();
        const afterSequence = Number(body.afterSequence || 0);
        const waitMs = Math.max(0, Math.min(12_000, Number(body.waitMs || 0)));
        if (!conversationId) {
          sendJson(res, 400, { ok: false, error: "conversationId required" });
          return;
        }
        this.adapter.syncTranscriptForConversation(conversationId);
        let events = this.store.getEventsAfter(conversationId, afterSequence, 0);
        if (events.length === 0 && waitMs > 0) {
          this.adapter.registerLiveStream(conversationId);
          try {
            await new Promise<void>((resolve) => {
              let done = false;
              let coalesceTimer: NodeJS.Timeout | null = null;
              const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timeoutTimer);
                if (coalesceTimer) clearTimeout(coalesceTimer);
                unsub();
                req.off("close", finish);
                resolve();
              };
              const unsub = this.store.subscribe(conversationId, () => {
                // Coalesce bursty streaming deltas over 35ms for crisp UI & low RPC overhead
                if (!coalesceTimer) {
                  coalesceTimer = setTimeout(finish, 35);
                }
              });
              const timeoutTimer = setTimeout(finish, waitMs);
              req.on("close", finish);
            });
          } finally {
            this.adapter.unregisterLiveStream(conversationId);
          }
          events = this.store.getEventsAfter(conversationId, afterSequence, 0);
        }
        const conv = this.store.getConversation(conversationId);
        const latestSequence = events.length > 0
          ? events[events.length - 1].sequence
          : Math.max(afterSequence, conv?.latestSequence || 0);
        sendJson(res, 200, {
          ok: true,
          conversationId,
          events,
          latestSequence,
          conversation: conv ? this.adapter.decorateConversation(conv) : null
        });
        return;
      }
      if (pathname === "/v1/admin/workbench/rpc" && req.method === "POST") {
        const body = await readJsonBody(req);
        const method = String(body.method || "").trim();
        const params = (body.params && typeof body.params === "object")
          ? (body.params as Record<string, unknown>)
          : {};
        const allowedMethods = new Set([
          "ListProjects",
          "RegisterProject",
          "CreateProject",
          "BrowseHostDirectories",
          "ListConversations",
          "CreateConversation",
          "UpdateConversation",
          "DeleteConversation",
          "GetEvents",
          "SendPrompt",
          "CancelRun",
          "SubmitApproval",
          "AnswerQuestion",
          "SearchWorkspaceContext",
          "ListSlashCommands",
          "GetWorkspaceDiff",
          "GetFileDiff",
          "ListArtifacts",
          "ReadArtifact",
          "ReadFile",
          "GetAccountQuota",
          "GetHostSettings",
          "UpdateHostSettings"
        ]);
        if (!allowedMethods.has(method)) {
          sendJson(res, 400, { ok: false, error: `Workbench RPC not allowed: ${method}` });
          return;
        }
        try {
          const result = await this.dispatchRpc(method, params, req);
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (pathname === "/v1/admin/workbench/image" && req.method === "POST") {
        const body = await readJsonBody(req);
        const filePath = String(body.path || "").trim();
        const projectId = String(body.projectId || "");
        const conversationId = body.conversationId ? String(body.conversationId) : undefined;
        const resolved = this.workspace.resolveSafeFile(projectId, filePath, conversationId);
        if (!resolved) {
          sendJson(res, 404, { ok: false, error: "Image file not found or outside allowed workspace" });
          return;
        }
        const stat = fs.statSync(resolved.absolutePath);
        if (stat.size > 8 * 1024 * 1024) {
          sendJson(res, 413, { ok: false, error: "Image exceeds 8MB inline preview limit" });
          return;
        }
        const mimeType = detectMimeType(resolved.absolutePath).split(";")[0].trim();
        const b64 = fs.readFileSync(resolved.absolutePath).toString("base64");
        sendJson(res, 200, {
          ok: true,
          mimeType,
          fileName: path.basename(resolved.absolutePath),
          dataUri: `data:${mimeType};base64,${b64}`
        });
        return;
      }
      if (pathname === "/v1/admin/workbench/export-payload" && req.method === "POST") {
        const body = await readJsonBody(req);
        const conversationId = String(body.conversationId || "").trim();
        const conv = this.store.getConversation(conversationId);
        if (!conv) {
          sendJson(res, 404, { ok: false, error: "Conversation not found" });
          return;
        }
        this.adapter.syncTranscriptForConversation(conversationId);
        const project = this.store.getProject(conv.projectId);
        const events = this.store.getEventsAfter(conversationId, 0, 0);
        const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
        for (const e of events) {
          if (e.payload.type === "userMessage" && e.payload.text.trim()) {
            turns.push({ role: "user", text: e.payload.text.trim() });
          } else if (e.payload.type === "textDelta" && e.payload.delta) {
            const last = turns[turns.length - 1];
            if (last && last.role === "assistant") {
              last.text += e.payload.delta;
            } else {
              turns.push({ role: "assistant", text: e.payload.delta });
            }
          }
        }
        const fullTranscriptPath = path.join(this.workspace.appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript_full.jsonl");
        const compactTranscriptPath = path.join(this.workspace.appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
        const transcriptPath = fs.existsSync(fullTranscriptPath)
          ? fullTranscriptPath
          : (fs.existsSync(compactTranscriptPath) ? compactTranscriptPath : "");

        const lines: string[] = [
          `[从 Agy Go CLI 会话导入：${conv.title} (${conversationId})]`,
          project?.rootPath ? `工作区路径：${project.rootPath}` : "",
          transcriptPath ? `完整原始日志（可直接 read_file 查阅）：${transcriptPath}` : "",
          "",
          "最近完整对话记录：",
          ...turns.slice(-10).map((t) => `${t.role === "user" ? "用户" : "助手"}：\n${t.text.trim().slice(0, 2400)}`),
          "",
          "请基于以上上下文继续协助我（如果我接下来发出新需求，请直接衔接处理）。"
        ].filter((x) => x !== undefined);

        sendJson(res, 200, {
          ok: true,
          conversationId,
          title: conv.title,
          terminalCommand: `agy --server -r ${conversationId}`,
          transcriptPath,
          exportPrompt: lines.join("\n")
        });
        return;
      }
      sendJson(res, 404, { error: `Unknown admin endpoint: ${pathname}` });
      return;
    }

    if (pathname === "/v1/pair/qr" && req.method === "GET") {
      const remoteAddr = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
      const isTrustedLocal =
        remoteAddr === "127.0.0.1" ||
        remoteAddr === "::1" ||
        remoteAddr.startsWith("192.168.") ||
        remoteAddr.startsWith("10.") ||
        remoteAddr.startsWith("100.");
      if (!isTrustedLocal && !this.opts.allowDevBypassPairing) {
        sendJson(res, 403, { error: "QR generation is restricted to local network / Tailscale" });
        return;
      }
      sendJson(res, 200, this.getPairingQRPayload());
      return;
    }

    if (pathname === "/v1/pair" && req.method === "POST") {
      const body = await readJsonBody(req);
      try {
        const device = this.security.pairDevice({
          pairingSecret: String(body.pairingSecret || ""),
          pairingCode: String(body.pairingCode || ""),
          clientId: String(body.clientId || `ios_${crypto.randomBytes(4).toString("hex")}`),
          clientName: String(body.clientName || "iPhone"),
          publicKeyBase64: String(body.clientPublicKey || ""),
          allowDevBypass: Boolean(this.opts.allowDevBypassPairing)
        });
        sendJson(res, 200, {
          authToken: device.authToken,
          hostId: this.security.identity.hostId,
          hostName: this.security.identity.hostName,
          spkiSha256: this.security.identity.spkiSha256,
          hostX25519PubKey: this.security.identity.x25519PublicKeyBase64,
          tailscaleHostname: this.discovery.detectTailscaleHostname() || "",
          relayChannelId: this.security.identity.relayChannelId
        });
      } catch (err) {
        sendJson(res, 401, {
          error: "配对码无效或已过期，请在 Mac 菜单栏点击刷新后重试",
          detail: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    // Auth gate for all remaining endpoints
    if (!this.isAuthorized(req, url)) {
      sendJson(res, 401, { error: "Unauthorized device token" });
      return;
    }

    // SSE: Global Workspace Stream (real-time projects, conversations, run states & active desktop focus)
    if (pathname === "/v1/workspace/stream" && req.method === "GET") {
      this.handleWorkspaceSse(req, res);
      return;
    }

    // SSE: Conversation Event Stream with unbounded afterSequence replay
    if (pathname === "/v1/events/stream" && req.method === "GET") {
      const rawConversationId = url.searchParams.get("conversationId") || "";
      const conversationId = this.adapter.resolveLogicalConversationId(rawConversationId);
      const afterSequence = parseInt(url.searchParams.get("afterSequence") || "0", 10) || 0;
      if (!conversationId) {
        sendJson(res, 400, { error: "conversationId required" });
        return;
      }
      this.handleEventSse(req, res, conversationId, afterSequence);
      return;
    }

    // SSE: Terminal PTY output stream
    if (pathname.startsWith("/v1/terminals/") && pathname.endsWith("/stream") && req.method === "GET") {
      const terminalId = pathname.split("/")[3];
      const afterSeq = parseInt(url.searchParams.get("afterSeq") || "0", 10) || 0;
      this.handleTerminalSse(req, res, terminalId, afterSeq);
      return;
    }

    // Raw static file serving (for HTML live rendering relative CSS/JS/img assets & media previews)
    if (pathname === "/v1/files/raw" && req.method === "GET") {
      const projectId = url.searchParams.get("projectId") || this.store.listProjects()[0]?.id || "";
      const filePath = url.searchParams.get("path") || "";
      const conversationId = url.searchParams.get("conversationId") || undefined;
      const resolved = this.workspace.resolveSafeFile(projectId, filePath, conversationId);
      if (!resolved) {
        sendJson(res, 404, { error: "File not found or outside workspace" });
        return;
      }
      const stat = fs.statSync(resolved.absolutePath);
      if (stat.size > 20 * 1024 * 1024) {
        sendJson(res, 413, { error: "File exceeds 20MB preview limit" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": detectMimeType(resolved.absolutePath),
        "Content-Length": String(stat.size),
        "Cache-Control": "no-cache"
      });
      fs.createReadStream(resolved.absolutePath).pipe(res);
      return;
    }

    // ConnectRPC / JSON RPC dispatch
    if (pathname.startsWith("/agy.remote.v1.RemoteControlService/") && req.method === "POST") {
      const method = pathname.slice("/agy.remote.v1.RemoteControlService/".length);
      const body = await readJsonBody(req);
      const result = await this.dispatchRpc(method, body, req);
      sendJson(res, 200, result);
      return;
    }

    // Register APNs token
    if (pathname === "/v1/push/register" && req.method === "POST") {
      const body = await readJsonBody(req);
      const authHeader = req.headers.authorization || "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const ok = this.security.registerApnsToken(bearer, String(body.apnsToken || ""));
      sendJson(res, 200, { registered: ok });
      return;
    }

    sendJson(res, 404, { error: `Unknown endpoint: ${pathname}` });
  }

  public async dispatchRpc(
    method: string,
    body: Record<string, unknown>,
    _req?: http.IncomingMessage
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case "Handshake":
        return {
          hostId: this.security.identity.hostId,
          hostName: this.security.identity.hostName,
          protocolVersion: "1.0.0",
          agyVersion: this.agyVersion,
          spkiSha256: this.security.identity.spkiSha256,
          keepAwakeEnabled: this.discovery.isKeepAwakeActive(),
          tailscaleHostname: this.discovery.detectTailscaleHostname() || "",
          relayChannelId: this.security.identity.relayChannelId,
          availableModels: this.workspace.discoverModels(),
          capabilities: ["acp", "acp_pool", "cli_single_engine", "cli_server", "git_diff", "pty", "artifacts", "e2ee_push", "account_quota"],
          slashCommands: this.workspace.discoverSlashCommandsAndSkills(),
          pairedDevices: this.security.listDevices()
        };

      case "ListSlashCommands":
        return {
          slashCommands: this.workspace.discoverSlashCommandsAndSkills(
            body.projectId ? String(body.projectId) : undefined
          )
        };

      case "ListProjects":
        return { projects: this.workspace.refreshProjects() };

      case "RegisterProject": {
        const project = this.workspace.registerExistingProject(
          String(body.rootPath || body.path || ""),
          body.name ? String(body.name) : undefined
        );
        return { project, projects: this.store.listProjects() };
      }

      case "CreateProject": {
        const project = this.workspace.createNewProject({
          parentDir: String(body.parentDir || ""),
          name: String(body.name || ""),
          initGit: body.initGit !== undefined ? Boolean(body.initGit) : true
        });
        return { project, projects: this.store.listProjects() };
      }

      case "BrowseHostDirectories":
        return this.workspace.browseHostDirectories(body.path ? String(body.path) : undefined);

      case "ListConversations":
        return {
          conversations: this.store
            .listConversations(
              body.projectId ? String(body.projectId) : undefined,
              Boolean(body.includeArchived)
            )
            .map((c) => this.adapter.decorateConversation(c)),
          activeDesktopConversationId: this.adapter.getActiveDesktopConversationId(),
          desktopRelayCount: this.adapter.listActiveDesktopRelays().length,
          nextPageToken: ""
        };

      case "HandoffConversation": {
        const res = await this.adapter.handoffLockedConversation({
          sourceConversationId: String(body.sourceConversationId || body.conversationId || ""),
          pendingPrompt: String(body.pendingPrompt || body.text || ""),
          model: body.model ? String(body.model) : undefined,
          effort: body.effort ? String(body.effort) : undefined,
          references: (body.references as ContextReference[] | undefined) || [],
          attachments: (body.attachments as { id: string; fileName: string; mimeType: string; dataBase64?: string }[] | undefined) || []
        });
        return { conversation: this.adapter.decorateConversation(res.conversation) };
      }

      case "CreateConversation": {
        const projects = this.store.listProjects();
        const projectId = String(body.projectId || projects[0]?.id || "outside-of-project");
        const conv = await this.adapter.createDesktopSyncedConversation({
          projectId,
          title: String(body.title || "新对话"),
          model: String(body.model || this.store.getHostSettings().defaultModel),
          effort: String(body.effort || this.store.getHostSettings().defaultEffort),
          initialPrompt: body.initialPrompt ? String(body.initialPrompt) : undefined,
          attachments: (body.attachments as { id: string; fileName: string; mimeType: string; dataBase64?: string }[] | undefined) || []
        });
        return { conversation: this.store.getConversation(conv.id) || conv };
      }

      case "UpdateConversation": {
        const conversationId = this.adapter.resolveLogicalConversationId(String(body.conversationId || ""));
        const fields = {
          title: body.title !== undefined ? String(body.title) : undefined,
          pinned: body.pinned !== undefined ? Boolean(body.pinned) : undefined,
          starred: body.starred !== undefined ? Boolean(body.starred) : undefined,
          archived: body.archived !== undefined ? Boolean(body.archived) : undefined,
          model: body.model !== undefined ? String(body.model) : undefined,
          effort: body.effort !== undefined ? String(body.effort) : undefined
        };
        const updated = this.store.updateConversationFields(conversationId, fields);
        if (!updated) throw new Error("Conversation not found");
        this.adapter.syncAnnotationsToDesktopLS(conversationId, {
          title: fields.title,
          pinned: fields.pinned,
          starred: fields.starred,
          archived: fields.archived
        }).catch(() => {});
        return { conversation: updated };
      }

      case "DeleteConversation": {
        const conversationId = this.adapter.resolveLogicalConversationId(String(body.conversationId || ""));
        this.adapter.deleteInDesktopLS(conversationId).catch(() => {});
        const deleted = this.store.deleteConversation(conversationId);
        return { deleted };
      }

      case "GetEvents": {
        const conversationId = this.adapter.resolveLogicalConversationId(String(body.conversationId || ""));
        const afterSequence = Number(body.afterSequence || 0);
        this.adapter.syncTranscriptForConversation(conversationId);
        return { events: this.store.getEventsAfter(conversationId, afterSequence, 0) };
      }

      case "SendPrompt":
        return await this.adapter.sendPrompt({
          conversationId: String(body.conversationId || ""),
          clientMsgId: String(body.clientMsgId || `msg_${crypto.randomBytes(6).toString("hex")}`),
          text: String(body.text || ""),
          model: body.model ? String(body.model) : undefined,
          effort: body.effort ? String(body.effort) : undefined,
          references: (body.references as ContextReference[] | undefined) || [],
          attachments: (body.attachments as { id: string; fileName: string; mimeType: string; dataBase64?: string }[] | undefined) || []
        });

      case "CancelRun":
        return { cancelled: this.adapter.cancelRun(String(body.conversationId || "")) };

      case "SubmitApproval":
        return {
          accepted: this.adapter.submitApproval({
            conversationId: String(body.conversationId || ""),
            approvalId: String(body.approvalId || ""),
            decision: String(body.decision || "APPROVAL_DECISION_DENY") as ApprovalDecision,
            reason: body.reason ? String(body.reason) : ""
          })
        };

      case "AnswerQuestion":
        return {
          accepted: this.adapter.answerQuestion({
            conversationId: String(body.conversationId || ""),
            questionId: String(body.questionId || ""),
            selectedOptionIds: (body.selectedOptionIds as string[] | undefined) || [],
            customText: String(body.customText || "")
          })
        };

      case "GetWorkspaceDiff":
        return this.workspace.getWorkspaceDiff(String(body.projectId || this.store.listProjects()[0]?.id || ""));

      case "GetFileDiff":
        return this.workspace.getFileDiff(
          String(body.projectId || this.store.listProjects()[0]?.id || ""),
          String(body.filePath || "")
        );

      case "SearchWorkspaceContext": {
        const projectId = String(body.projectId || this.store.listProjects()[0]?.id || "");
        const items = this.workspace.searchContext(
          projectId,
          String(body.query || ""),
          String(body.category || "all"),
          this.pty.listTerminals(projectId)
        );
        return { items };
      }

      case "ListArtifacts":
        return { artifacts: this.workspace.listArtifacts(String(body.conversationId || "")) };

      case "ReadArtifact": {
        const result = this.workspace.readArtifact(String(body.conversationId || ""), String(body.artifactId || ""));
        if (!result) throw new Error("Artifact not found");
        return result;
      }

      case "ListDirectory": {
        const projectId = String(body.projectId || this.store.listProjects()[0]?.id || "");
        return this.workspace.listDirectory(
          projectId,
          body.relativePath ? String(body.relativePath) : "",
          Boolean(body.includeHidden)
        );
      }

      case "SearchFiles": {
        const projectId = String(body.projectId || this.store.listProjects()[0]?.id || "");
        return {
          entries: this.workspace.searchWorkspaceFiles(projectId, String(body.query || ""))
        };
      }

      case "ReadFile": {
        const projectId = String(body.projectId || this.store.listProjects()[0]?.id || "");
        return this.workspace.readFilePreview(
          projectId,
          String(body.filePath || ""),
          body.conversationId ? String(body.conversationId) : undefined
        );
      }

      case "ListTerminals": {
        const projectId = body.projectId ? String(body.projectId) : undefined;
        let list = this.pty.listTerminals(projectId);
        if (list.length === 0 && projectId) {
          const project = this.store.getProject(projectId);
          if (project) {
            list = [this.pty.createTerminal({ projectId, cwd: project.rootPath, title: `${project.name} · zsh` })];
          }
        }
        return { terminals: list };
      }

      case "CreateTerminal": {
        const projectId = String(body.projectId || this.store.listProjects()[0]?.id || "");
        const project = this.store.getProject(projectId);
        const terminal = this.pty.createTerminal({
          projectId,
          cwd: project?.rootPath || os.homedir(),
          title: body.title ? String(body.title) : undefined,
          cols: Number(body.cols || 80),
          rows: Number(body.rows || 24)
        });
        return { terminal };
      }

      case "WriteTerminal":
        return { ok: this.pty.writeInput(String(body.terminalId || ""), String(body.data || "")) };

      case "ResizeTerminal":
        return { ok: this.pty.resize(String(body.terminalId || ""), Number(body.cols || 80), Number(body.rows || 24)) };

      case "SignalTerminal":
        return { ok: this.pty.sendSignal(String(body.terminalId || ""), body.signal === "SIGTERM" ? "SIGTERM" : "SIGINT") };

      case "GetHostSettings":
        return { settings: this.store.getHostSettings(), keepAwakeActive: this.discovery.isKeepAwakeActive() };

      case "GetAccountQuota": {
        const quota = await this.adapter.getAccountQuota(Boolean(body.forceRefresh));
        return { quota };
      }

      case "UpdateHostSettings": {
        const prev = this.store.getHostSettings();
        const incoming = (body.settings && typeof body.settings === "object"
          ? body.settings
          : {}) as Partial<HostSettings>;
        const next = this.store.saveHostSettings({ ...prev, ...incoming });
        if (body.forceKeepAwake !== undefined) {
          this.discovery.setKeepAwake(Boolean(body.forceKeepAwake));
        }
        let pluginIconSync = null;
        const canTouchPluginDir = Boolean(this.opts.pluginDir) || !this.opts.demoMode;
        if (
          canTouchPluginDir &&
          (incoming.desktopPluginIconStyle !== undefined || prev.desktopPluginIconStyle !== next.desktopPluginIconStyle)
        ) {
          pluginIconSync = syncDesktopPluginIcon(next.desktopPluginIconStyle, {
            pluginDir: this.opts.pluginDir
          });
        }
        return {
          settings: next,
          keepAwakeActive: this.discovery.isKeepAwakeActive(),
          pluginIconSynced: pluginIconSync?.synced ?? false,
          pluginIconPath: pluginIconSync?.writtenPaths?.[0]
        };
      }

      case "RevokeDevice":
        return { revoked: this.security.revokeDevice(String(body.clientId || "")) };

      default:
        throw new Error(`Unsupported RPC method: ${method}`);
    }
  }

  private buildWorkspaceSnapshotPayload(): Record<string, unknown> {
    return {
      timestampMs: Date.now(),
      projects: this.store.listProjects(),
      conversations: this.store
        .listConversations(undefined, true)
        .map((c) => this.adapter.decorateConversation(c)),
      activeDesktopConversationId: this.adapter.getActiveDesktopConversationId(),
      desktopRelayCount: this.adapter.listActiveDesktopRelays().length
    };
  }

  private handleWorkspaceSse(req: http.IncomingMessage, res: http.ServerResponse): void {
    req.socket?.setNoDelay(true);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });

    const emitSnapshot = () => {
      if (res.writableEnded || res.destroyed) return;
      const payload = this.buildWorkspaceSnapshotPayload();
      res.write(`event: workspace_snapshot\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    res.write(`: workspace-connected\n\n`);
    emitSnapshot();

    const unsubscribe = this.store.subscribeWorkspace(() => {
      emitSnapshot();
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`: ping ${Date.now()}\n\n`);
      }
    }, 10_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  }

  private handleEventSse(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    conversationId: string,
    afterSequence: number
  ): void {
    // Disable Nagle's algorithm so every streamed token flushes over LAN/Tailscale with 0ms TCP buffering delay
    req.socket?.setNoDelay(true);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });

    // Subscribe BEFORE sync so any schema_upgrade_v2 reset or concurrent hook event is never missed
    let lastSent = afterSequence;
    let replaying = true;
    const queuedLive: import("./types.ts").AgentEventEnvelope[] = [];

    const writeEnvelope = (evt: import("./types.ts").AgentEventEnvelope) => {
      if (res.writableEnded || res.destroyed) return;
      if (evt.sequence <= lastSent) return;
      lastSent = evt.sequence;
      res.write(`id: ${evt.sequence}\nevent: agent_event\ndata: ${JSON.stringify(evt)}\n\n`);
    };

    const unsubscribe = this.store.subscribe(conversationId, (evt) => {
      if (replaying) {
        queuedLive.push(evt);
        return;
      }
      writeEnvelope(evt);
    });

    const unsubscribeReset = this.store.subscribeReset(conversationId, (reason) => {
      if (res.writableEnded || res.destroyed) return;
      lastSent = 0;
      res.write(`event: stream_reset\ndata: ${JSON.stringify({ conversationId, reason })}\n\n`);
    });

    // Immediately load incremental desktop transcript.jsonl history (may trigger v1 -> v2 upgrade cleanly)
    this.adapter.syncTranscriptForConversation(conversationId);
    this.adapter.registerLiveStream(conversationId);

    // Unbounded backlog replay in coalesced chunks (fixes the 1000-event truncation black hole!)
    const backlog = this.store.getEventsAfter(conversationId, lastSent, 0);
    res.write(`: connected\n\n`);
    if (backlog.length > 0) {
      const BATCH_SIZE = 400;
      for (let i = 0; i < backlog.length; i += BATCH_SIZE) {
        const slice = backlog.slice(i, i + BATCH_SIZE);
        const frames: string[] = [];
        for (const evt of slice) {
          if (evt.sequence <= lastSent) continue;
          frames.push(`id: ${evt.sequence}\nevent: agent_event\ndata: ${JSON.stringify(evt)}\n\n`);
          lastSent = evt.sequence;
        }
        if (frames.length > 0 && !res.writableEnded && !res.destroyed) {
          res.write(frames.join(""));
        }
      }
    }

    replaying = false;
    for (const evt of queuedLive) {
      writeEnvelope(evt);
    }
    queuedLive.length = 0;

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`: ping ${Date.now()}\n\n`);
      }
    }, 8_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      unsubscribeReset();
      this.adapter.unregisterLiveStream(conversationId);
    });
  }

  private handleTerminalSse(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    terminalId: string,
    afterSeq: number
  ): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });
    res.write(`: terminal-connected\n\n`);

    let lastSeq = afterSeq;
    for (const chunk of this.pty.getBuffer(terminalId, afterSeq)) {
      res.write(`id: ${chunk.seq}\nevent: pty_output\ndata: ${JSON.stringify(chunk)}\n\n`);
      lastSeq = chunk.seq;
    }

    const unsubscribe = this.pty.subscribe(terminalId, (chunk) => {
      if (chunk.seq <= lastSeq) return;
      lastSeq = chunk.seq;
      res.write(`id: ${chunk.seq}\nevent: pty_output\ndata: ${JSON.stringify(chunk)}\n\n`);
    });

    const heartbeat = setInterval(() => {
      res.write(`: ping ${Date.now()}\n\n`);
    }, 15_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  }

  // Outbound E2EE Relay polling bridge (works behind any NAT / firewall with HTTPS 443 only)
  private startRelayBridge(relayBaseUrl: string): void {
    const channelId = this.security.identity.relayChannelId;
    const base = relayBaseUrl.replace(/\/$/, "");
    this.relayPollTimer = setInterval(async () => {
      try {
        const res = await fetch(`${base}/v1/relay/${channelId}/host/pull`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hostId: this.security.identity.hostId }),
          signal: AbortSignal.timeout(4000)
        });
        if (!res.ok) return;
        const data = (await res.json()) as {
          requests?: Array<{
            requestId: string;
            clientPublicKey: string;
            box: { nonce: string; ciphertext: string; tag: string };
          }>;
        };
        for (const item of data.requests || []) {
          try {
            const plain = this.security.decryptE2EE(item.clientPublicKey, item.box).toString("utf8");
            const rpc = JSON.parse(plain) as { method: string; body: Record<string, unknown> };
            const result = await this.dispatchRpc(rpc.method, rpc.body || {});
            const encResp = this.security.encryptE2EE(item.clientPublicKey, JSON.stringify({ ok: true, result }));
            await fetch(`${base}/v1/relay/${channelId}/host/respond`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ requestId: item.requestId, box: encResp })
            });
          } catch (err) {
            const encErr = this.security.encryptE2EE(
              item.clientPublicKey,
              JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })
            );
            await fetch(`${base}/v1/relay/${channelId}/host/respond`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ requestId: item.requestId, box: encErr })
            });
          }
        }
      } catch {
        // Relay temporarily unreachable; retry on next tick
      }
    }, 600);
  }

  private async dispatchEncryptedPush(
    conversationId: string,
    title: string,
    body: string,
    riskLevel?: string,
    approvalId?: string
  ): Promise<void> {
    if (!this.opts.relayUrl) return;
    const base = this.opts.relayUrl.replace(/\/$/, "");
    const devices = this.security.listDevices().filter((d) => Boolean(d.apnsToken && d.publicKeyBase64));
    for (const dev of devices) {
      try {
        const box = this.security.encryptE2EE(
          dev.publicKeyBase64,
          JSON.stringify({ conversationId, title, body, riskLevel, approvalId, timestampMs: Date.now() })
        );
        await fetch(`${base}/v1/push/dispatch`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            channelId: this.security.identity.relayChannelId,
            apnsToken: dev.apnsToken,
            riskLevel: riskLevel || "RISK_LEVEL_LOW",
            encryptedPayload: box
          })
        });
      } catch {
        // Ignore transient push errors
      }
    }
  }
}

function detectAgyVersion(): string {
  try {
    return execFileSync("agy", ["--version"], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "1.5.21";
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function defaultDataDir(): string {
  return path.join(os.homedir(), ".agy-go-bridge");
}
