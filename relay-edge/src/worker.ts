/**
 * Cloudflare Workers + Durable Objects deployment entrypoint for Agy-Go Zero-Knowledge Relay.
 * Deploy with: `cd relay-edge && npx wrangler deploy`
 */
export interface Env {
  RELAY_ROOMS: DurableObjectNamespace;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "agy-relay-edge-worker", zeroKnowledge: true });
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "v1" && parts[1] === "relay" && parts[2]) {
      const id = env.RELAY_ROOMS.idFromName(parts[2]);
      return env.RELAY_ROOMS.get(id).fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  }
};

export class RelayRoom {
  private hostLastSeenMs = 0;
  private queue: Array<{ requestId: string; clientPublicKey: string; box: unknown }> = [];
  private resolvers = new Map<string, (box: unknown) => void>();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/host/pull")) {
      this.hostLastSeenMs = Date.now();
      const batch = this.queue.splice(0, 16);
      return Response.json({ requests: batch });
    }
    if (url.pathname.endsWith("/host/respond")) {
      const body = (await request.json()) as { requestId: string; box: unknown };
      const resolve = this.resolvers.get(body.requestId);
      if (resolve) {
        this.resolvers.delete(body.requestId);
        resolve(body.box);
      }
      return Response.json({ delivered: true });
    }
    if (url.pathname.endsWith("/client/call")) {
      if (Date.now() - this.hostLastSeenMs > 30_000) {
        return Response.json({ error: "Host bridge offline" }, { status: 503 });
      }
      const body = (await request.json()) as { clientPublicKey: string; box: unknown };
      const requestId = crypto.randomUUID();
      const responseBox = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.resolvers.delete(requestId);
          reject(new Error("Relay timeout"));
        }, 12_000);
        this.resolvers.set(requestId, (box) => {
          clearTimeout(timer);
          resolve(box);
        });
        this.queue.push({ requestId, clientPublicKey: body.clientPublicKey, box: body.box });
      });
      return Response.json({ requestId, box: responseBox });
    }
    return new Response("Not Found", { status: 404 });
  }
}
