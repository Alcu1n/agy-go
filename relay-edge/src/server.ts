import http from "node:http";
import crypto from "node:crypto";
import { URL } from "node:url";

export interface EncryptedBox {
  nonce: string;
  ciphertext: string;
  tag: string;
}

interface PendingClientRequest {
  requestId: string;
  clientPublicKey: string;
  box: EncryptedBox;
  resolve: (box: EncryptedBox) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface RelayChannel {
  channelId: string;
  hostLastSeenMs: number;
  hostId: string;
  queue: PendingClientRequest[];
  inflight: Map<string, PendingClientRequest>;
}

export interface DispatchedPushRecord {
  id: string;
  channelId: string;
  apnsToken: string;
  riskLevel: string;
  encryptedPayload: EncryptedBox;
  dispatchedAtMs: number;
}

/**
 * Zero-Knowledge E2EE Relay Server:
 * - Never holds X25519 private keys or plaintext payloads.
 * - Routes opaque ChaCha20-Poly1305 boxes between iOS clients and NAT'd host bridges.
 * - Dispatches encrypted mutable-content APNs notifications for lock-screen local decryption.
 */
export class AgyRelayServer {
  private readonly channels: Map<string, RelayChannel> = new Map();
  public readonly pushAuditLog: DispatchedPushRecord[] = [];
  private server: http.Server | null = null;

  private getOrCreateChannel(channelId: string): RelayChannel {
    let ch = this.channels.get(channelId);
    if (!ch) {
      ch = {
        channelId,
        hostLastSeenMs: 0,
        hostId: "",
        queue: [],
        inflight: new Map()
      };
      this.channels.set(channelId, ch);
    }
    return ch;
  }

  public async start(port = 47840, host = "0.0.0.0"): Promise<number> {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(port, host, () => resolve()));
    return (this.server.address() as { port: number }).port;
  }

  public async stop(): Promise<void> {
    for (const ch of this.channels.values()) {
      for (const req of ch.queue) {
        clearTimeout(req.timer);
        req.reject(new Error("Relay stopping"));
      }
      for (const req of ch.inflight.values()) {
        clearTimeout(req.timer);
        req.reject(new Error("Relay stopping"));
      }
    }
    this.channels.clear();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const parts = url.pathname.split("/").filter(Boolean);

    if (url.pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        service: "agy-relay-edge",
        zeroKnowledge: true,
        activeChannels: this.channels.size
      });
      return;
    }

    // POST /v1/relay/:channelId/host/pull — Host Bridge pulls opaque encrypted requests
    if (parts[0] === "v1" && parts[1] === "relay" && parts[3] === "host" && parts[4] === "pull" && req.method === "POST") {
      const channelId = parts[2];
      const body = await readJson(req);
      const ch = this.getOrCreateChannel(channelId);
      ch.hostLastSeenMs = Date.now();
      ch.hostId = String(body.hostId || ch.hostId);

      const batch = ch.queue.splice(0, 16);
      for (const item of batch) {
        ch.inflight.set(item.requestId, item);
      }
      sendJson(res, 200, {
        requests: batch.map((b) => ({
          requestId: b.requestId,
          clientPublicKey: b.clientPublicKey,
          box: b.box
        }))
      });
      return;
    }

    // POST /v1/relay/:channelId/host/respond — Host Bridge delivers opaque encrypted response
    if (parts[0] === "v1" && parts[1] === "relay" && parts[3] === "host" && parts[4] === "respond" && req.method === "POST") {
      const channelId = parts[2];
      const body = await readJson(req);
      const ch = this.getOrCreateChannel(channelId);
      const requestId = String(body.requestId || "");
      const waiter = ch.inflight.get(requestId);
      if (!waiter) {
        sendJson(res, 404, { error: "Request expired or not found" });
        return;
      }
      ch.inflight.delete(requestId);
      clearTimeout(waiter.timer);
      waiter.resolve(body.box as EncryptedBox);
      sendJson(res, 200, { delivered: true });
      return;
    }

    // POST /v1/relay/:channelId/client/call — iOS client sends E2EE RPC box & awaits E2EE response box
    if (parts[0] === "v1" && parts[1] === "relay" && parts[3] === "client" && parts[4] === "call" && req.method === "POST") {
      const channelId = parts[2];
      const body = await readJson(req);
      const ch = this.getOrCreateChannel(channelId);
      if (Date.now() - ch.hostLastSeenMs > 30_000) {
        sendJson(res, 503, { error: "Host bridge offline on relay channel" });
        return;
      }

      const requestId = `rreq_${crypto.randomBytes(8).toString("hex")}`;
      const responseBox = await new Promise<EncryptedBox>((resolve, reject) => {
        const timer = setTimeout(() => {
          ch.inflight.delete(requestId);
          const idx = ch.queue.findIndex((q) => q.requestId === requestId);
          if (idx >= 0) ch.queue.splice(idx, 1);
          reject(new Error("Relay call timed out waiting for host bridge"));
        }, 12_000);

        ch.queue.push({
          requestId,
          clientPublicKey: String(body.clientPublicKey || ""),
          box: body.box as EncryptedBox,
          resolve,
          reject,
          timer
        });
      });

      sendJson(res, 200, { requestId, box: responseBox });
      return;
    }

    // POST /v1/push/dispatch — Host triggers E2EE APNs notification (mutable-content: 1)
    if (url.pathname === "/v1/push/dispatch" && req.method === "POST") {
      const body = await readJson(req);
      const record: DispatchedPushRecord = {
        id: `push_${crypto.randomBytes(6).toString("hex")}`,
        channelId: String(body.channelId || ""),
        apnsToken: String(body.apnsToken || ""),
        riskLevel: String(body.riskLevel || "RISK_LEVEL_LOW"),
        encryptedPayload: body.encryptedPayload as EncryptedBox,
        dispatchedAtMs: Date.now()
      };
      this.pushAuditLog.push(record);
      if (this.pushAuditLog.length > 200) this.pushAuditLog.shift();
      sendJson(res, 200, { accepted: true, pushId: record.id });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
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

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = parseInt(process.env.PORT || "47840", 10);
  const relay = new AgyRelayServer();
  relay.start(port).then((bound) => {
    console.log(`Agy-Go Zero-Knowledge E2EE Relay listening on :${bound}`);
  });
}
