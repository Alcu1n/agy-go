import { spawn, type ChildProcess } from "node:child_process";

export interface AcpModelInfo {
  modelId: string;
  name?: string;
}

export interface AcpSessionInfo {
  sessionId: string;
  currentModelId?: string;
  availableModels: AcpModelInfo[];
}

export interface AcpPermissionOption {
  optionId?: string;
  kind?: string;
  name?: string;
}

export interface AcpSessionCallbacks {
  onUpdate: (update: Record<string, unknown>) => void;
  onPermissionRequest: (params: Record<string, unknown>) => Promise<{ outcome: "selected"; optionId: string }>;
}

export interface AcpSpawnConfig {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

/**
 * Persistent singleton-worker ACP JSON-RPC pool (`agy acp --app-data-dir <dir> --stdio`).
 *
 * Key properties:
 * - Lazy-starts a single managed `agy acp` process (~50ms `initialize`) and reuses it across turns & projects.
 * - Supports concurrent `session/prompt` runs across different `sessionId`s and working directories (`cwd`).
 * - Routes `session/update` and `session/request_permission` cleanly per `sessionId`.
 * - Automatically recovers on unexpected worker exit and cleanly shuts down on Bridge stop.
 */
export class PersistentAcpPool {
  private readonly getSpawnConfig: () => AcpSpawnConfig;
  private proc: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private initialized = false;
  private stopped = false;

  private nextRpcId = 1;
  private stdoutBuf = "";
  private stderrTail = "";
  private readonly pendingRpc: Map<number, PendingRpc> = new Map();
  private readonly sessionCallbacks: Map<string, AcpSessionCallbacks> = new Map();
  private readonly openSessions: Set<string> = new Set();

  constructor(getSpawnConfig: () => AcpSpawnConfig) {
    this.getSpawnConfig = getSpawnConfig;
  }

  public isRunning(): boolean {
    return Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed && this.initialized);
  }

  public getOpenSessionCount(): number {
    return this.openSessions.size;
  }

  public async ensureReady(): Promise<void> {
    if (this.stopped) {
      throw new Error("ACP pool has been stopped");
    }
    if (this.isRunning()) return;
    if (this.startPromise) {
      await this.startPromise;
      return;
    }

    this.startPromise = this.launchWorker().finally(() => {
      this.startPromise = null;
    });
    await this.startPromise;
  }

  private async launchWorker(): Promise<void> {
    const spec = this.getSpawnConfig();
    this.stdoutBuf = "";
    this.stderrTail = "";
    this.initialized = false;

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd || process.cwd(),
      env: {
        ...process.env,
        ...(spec.env || {}),
        AGY_GO_ACP_SUBPROCESS: "1"
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.proc = child;

    child.stdout?.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4000);
    });

    const handleExit = (reason: string) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.initialized = false;
      this.openSessions.clear();
      const err = new Error(this.stderrTail.trim() || reason);
      for (const [, waiter] of this.pendingRpc) {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      this.pendingRpc.clear();
    };

    child.on("error", (err) => {
      handleExit(`ACP process failed to spawn: ${err.message}`);
    });
    child.on("close", (code, sig) => {
      handleExit(`ACP process exited (code=${code ?? "null"}, signal=${sig ?? "none"})`);
    });

    await this.callRpcRaw("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "agy-go-bridge", version: "2.0.0" }
    }, 15_000);
    this.initialized = true;
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      throw new Error("ACP worker stdin is not writable");
    }
    proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  private callRpcRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 0
  ): Promise<Record<string, unknown>> {
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pendingRpc.delete(id);
          reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pendingRpc.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async callRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 0
  ): Promise<Record<string, unknown>> {
    await this.ensureReady();
    return await this.callRpcRaw(method, params, timeoutMs);
  }

  private handleStdoutChunk(chunk: Buffer): void {
    this.stdoutBuf += chunk.toString("utf8");
    const lines = this.stdoutBuf.split("\n");
    this.stdoutBuf = lines.pop() || "";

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
        const waiter = this.pendingRpc.get(msg.id);
        if (waiter) {
          this.pendingRpc.delete(msg.id);
          if (waiter.timer) clearTimeout(waiter.timer);
          if (msg.error) {
            const errObj = msg.error as { message?: string; data?: unknown };
            waiter.reject(new Error(errObj.message || JSON.stringify(errObj)));
          } else {
            waiter.resolve((msg.result || {}) as Record<string, unknown>);
          }
        }
        continue;
      }

      if (msg.method === "session/update") {
        const p = (msg.params || {}) as Record<string, unknown>;
        const sid = typeof p.sessionId === "string" ? p.sessionId : "";
        const update = p.update && typeof p.update === "object" ? (p.update as Record<string, unknown>) : null;
        if (!update) continue;
        const cb = sid ? this.sessionCallbacks.get(sid) : undefined;
        if (cb) {
          try {
            cb.onUpdate(update);
          } catch {
            // isolate callback failures
          }
        }
        continue;
      }

      if (msg.method === "session/request_permission" && msg.id !== undefined) {
        const reqId = msg.id;
        const p = (msg.params || {}) as Record<string, unknown>;
        const sid = typeof p.sessionId === "string" ? p.sessionId : "";
        const cb = sid ? this.sessionCallbacks.get(sid) : undefined;
        if (!cb) {
          // No active callback bound for this session -> safely deny
          try {
            this.sendRaw({
              jsonrpc: "2.0",
              id: reqId,
              result: { outcome: { outcome: "selected", optionId: "reject_once" } }
            });
          } catch {
            // ignore
          }
          continue;
        }
        cb.onPermissionRequest(p)
          .then((outcome) => {
            try {
              this.sendRaw({ jsonrpc: "2.0", id: reqId, result: { outcome } });
            } catch {
              // ignore if worker exited during approval
            }
          })
          .catch(() => {
            try {
              this.sendRaw({
                jsonrpc: "2.0",
                id: reqId,
                result: { outcome: { outcome: "selected", optionId: "reject_once" } }
              });
            } catch {
              // ignore
            }
          });
      }
    }
  }

  private extractSessionInfo(resp: Record<string, unknown>, fallbackId = ""): AcpSessionInfo {
    const sessionId = typeof resp.sessionId === "string" && resp.sessionId ? resp.sessionId : fallbackId;
    const modelsObj = (resp.models || {}) as {
      currentModelId?: string;
      availableModels?: AcpModelInfo[];
    };
    return {
      sessionId,
      currentModelId: modelsObj.currentModelId,
      availableModels: Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : []
    };
  }

  public async createSession(cwd: string): Promise<AcpSessionInfo> {
    const resp = await this.callRpc("session/new", { cwd, mcpServers: [] }, 20_000);
    const info = this.extractSessionInfo(resp);
    if (!info.sessionId) {
      throw new Error("ACP session/new did not return a valid sessionId");
    }
    this.openSessions.add(info.sessionId);
    return info;
  }

  public async openOrResumeSession(sessionId: string | undefined, cwd: string): Promise<AcpSessionInfo> {
    if (sessionId) {
      try {
        const resp = await this.callRpc("session/resume", { sessionId, cwd, mcpServers: [] }, 20_000);
        const info = this.extractSessionInfo(resp, sessionId);
        this.openSessions.add(info.sessionId);
        return info;
      } catch {
        try {
          const resp = await this.callRpc("session/load", { sessionId, cwd, mcpServers: [] }, 20_000);
          const info = this.extractSessionInfo(resp, sessionId);
          this.openSessions.add(info.sessionId);
          return info;
        } catch {
          // Session does not exist yet on disk (e.g. client-minted placeholder ID) -> create fresh
        }
      }
    }
    return await this.createSession(cwd);
  }

  public async setModel(sessionId: string, modelId: string): Promise<void> {
    if (!sessionId || !modelId) return;
    await this.callRpc("session/set_model", { sessionId, modelId }, 8_000).catch(() => {});
  }

  public async setMode(sessionId: string, modeId: string): Promise<void> {
    if (!sessionId || !modeId) return;
    await this.callRpc("session/set_mode", { sessionId, modeId }, 6_000).catch(() => {});
  }

  public async prompt(
    sessionId: string,
    promptBlocks: Array<Record<string, unknown>>,
    callbacks: AcpSessionCallbacks,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    this.sessionCallbacks.set(sessionId, callbacks);
    const onAbort = () => {
      this.cancelSession(sessionId);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.callRpc("session/prompt", {
        sessionId,
        prompt: promptBlocks
      });
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (this.sessionCallbacks.get(sessionId) === callbacks) {
        this.sessionCallbacks.delete(sessionId);
      }
    }
  }

  public cancelSession(sessionId: string): void {
    if (!sessionId || !this.isRunning()) return;
    try {
      this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    } catch {
      // ignore
    }
  }

  public async closeSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    this.sessionCallbacks.delete(sessionId);
    this.openSessions.delete(sessionId);
    if (!this.isRunning()) return;
    await this.callRpcRaw("session/close", { sessionId }, 4_000).catch(() => {});
  }

  public stop(): void {
    this.stopped = true;
    const proc = this.proc;
    this.proc = null;
    this.initialized = false;
    this.sessionCallbacks.clear();
    this.openSessions.clear();
    for (const [, waiter] of this.pendingRpc) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error("ACP pool stopped"));
    }
    this.pendingRpc.clear();
    if (proc) {
      try { proc.stdin?.end(); } catch { /* ignore */ }
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => {
        try {
          if (proc.exitCode === null && !proc.killed) {
            proc.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
      }, 900);
    }
  }
}
