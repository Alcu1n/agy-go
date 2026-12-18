import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type {
  AgentEventEnvelope,
  AgentEventPayload,
  Conversation,
  HostSettings,
  Project,
  RunState
} from "./types.ts";

export const DEFAULT_HOST_SETTINGS: HostSettings = {
  toolExecutionPolicy: "request-review",
  terminalSandboxEnabled: true,
  nonWorkspaceFileAccess: "ask",
  internetAccessPolicy: "ask",
  keepAwakeOnActiveRun: true,
  commandAllowlist: ["git status", "git diff", "swift test", "npm test"],
  commandDenylist: ["rm -rf /", "sudo rm -rf"],
  defaultModel: "Gemini 4 Neon",
  defaultEffort: "high"
};

type EventListener = (event: AgentEventEnvelope) => void;

export class EventStore {
  private readonly db: DatabaseSync;
  private listeners: Map<string, Set<EventListener>> = new Map();
  private globalListeners: Set<EventListener> = new Set();

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, "agy-bridge.sqlite");
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        git_branch TEXT NOT NULL DEFAULT 'main',
        dirty_file_count INTEGER NOT NULL DEFAULT 0,
        last_active_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        run_state TEXT NOT NULL DEFAULT 'RUN_STATE_IDLE',
        model TEXT NOT NULL DEFAULT 'Gemini 4 Neon',
        effort TEXT NOT NULL DEFAULT 'high',
        pinned INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        group_id TEXT NOT NULL DEFAULT '',
        latest_sequence INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'acp'
      );

      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp_ms INTEGER NOT NULL,
        conversation_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_conv_seq ON events(conversation_id, sequence);

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        client_msg_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);
  }

  public upsertProject(project: Project): void {
    // If a real desktop UUID project matches an older synthetic proj_* row by root_path, replace the synthetic one
    if (project.rootPath && !project.id.startsWith("proj_")) {
      this.db.prepare(`DELETE FROM projects WHERE root_path = ? AND id LIKE 'proj_%'`).run(project.rootPath);
    }
    const stmt = this.db.prepare(`
      INSERT INTO projects (id, name, root_path, git_branch, dirty_file_count, last_active_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        root_path = excluded.root_path,
        git_branch = excluded.git_branch,
        dirty_file_count = excluded.dirty_file_count,
        last_active_ms = MAX(projects.last_active_ms, excluded.last_active_ms)
    `);
    stmt.run(
      project.id,
      project.name,
      project.rootPath,
      project.gitBranch,
      project.dirtyFileCount,
      project.lastActiveMs
    );
  }

  public listProjects(): Project[] {
    const rows = this.db.prepare(`SELECT * FROM projects ORDER BY last_active_ms DESC`).all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      rootPath: String(r.root_path),
      gitBranch: String(r.git_branch),
      dirtyFileCount: Number(r.dirty_file_count),
      lastActiveMs: Number(r.last_active_ms)
    }));
  }

  public getProject(id: string): Project | null {
    const r = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      name: String(r.name),
      rootPath: String(r.root_path),
      gitBranch: String(r.git_branch),
      dirtyFileCount: Number(r.dirty_file_count),
      lastActiveMs: Number(r.last_active_ms)
    };
  }

  public upsertConversation(conv: Conversation): void {
    const stmt = this.db.prepare(`
      INSERT INTO conversations (
        id, project_id, title, summary, run_state, model, effort,
        pinned, starred, archived, tags_json, group_id,
        latest_sequence, created_at_ms, updated_at_ms, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        summary = excluded.summary,
        run_state = excluded.run_state,
        model = excluded.model,
        effort = excluded.effort,
        pinned = excluded.pinned,
        starred = excluded.starred,
        archived = excluded.archived,
        tags_json = excluded.tags_json,
        group_id = excluded.group_id,
        latest_sequence = MAX(conversations.latest_sequence, excluded.latest_sequence),
        updated_at_ms = excluded.updated_at_ms
    `);
    stmt.run(
      conv.id,
      conv.projectId,
      conv.title,
      conv.summary,
      conv.runState,
      conv.model,
      conv.effort,
      conv.pinned ? 1 : 0,
      conv.starred ? 1 : 0,
      conv.archived ? 1 : 0,
      JSON.stringify(conv.tags),
      conv.groupId,
      conv.latestSequence,
      conv.createdAtMs,
      conv.updatedAtMs,
      conv.source
    );
  }

  private mapConversation(r: Record<string, unknown>): Conversation {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      title: String(r.title),
      summary: String(r.summary),
      runState: String(r.run_state) as RunState,
      model: String(r.model),
      effort: String(r.effort),
      pinned: Number(r.pinned) === 1,
      starred: Number(r.starred) === 1,
      archived: Number(r.archived) === 1,
      tags: JSON.parse(String(r.tags_json || "[]")) as string[],
      groupId: String(r.group_id || ""),
      latestSequence: Number(r.latest_sequence),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
      source: String(r.source) as Conversation["source"]
    };
  }

  public listConversations(projectId?: string, includeArchived = false): Conversation[] {
    let sql = `SELECT * FROM conversations WHERE 1=1`;
    const params: (string | number)[] = [];
    if (projectId) {
      sql += ` AND project_id = ?`;
      params.push(projectId);
    }
    if (!includeArchived) {
      sql += ` AND archived = 0`;
    }
    sql += ` ORDER BY pinned DESC, updated_at_ms DESC`;
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapConversation(r));
  }

  public getConversation(id: string): Conversation | null {
    const r = this.db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return r ? this.mapConversation(r) : null;
  }

  public updateConversationFields(
    id: string,
    patch: Partial<Pick<Conversation, "title" | "summary" | "runState" | "model" | "effort" | "pinned" | "starred" | "archived" | "groupId">>
  ): Conversation | null {
    const existing = this.getConversation(id);
    if (!existing) return null;
    const definedPatch: Partial<Conversation> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        (definedPatch as Record<string, unknown>)[k] = v;
      }
    }
    const merged: Conversation = {
      ...existing,
      ...definedPatch,
      updatedAtMs: Date.now()
    };
    this.upsertConversation(merged);
    return merged;
  }

  public deleteConversation(id: string): boolean {
    this.db.prepare(`DELETE FROM events WHERE conversation_id = ?`).run(id);
    const result = this.db.prepare(`DELETE FROM conversations WHERE id = ?`).run(id);
    return Number(result.changes) > 0;
  }

  public checkIdempotency(clientMsgId: string): number | null {
    const row = this.db
      .prepare(`SELECT sequence FROM idempotency_keys WHERE client_msg_id = ?`)
      .get(clientMsgId) as { sequence: number } | undefined;
    return row ? Number(row.sequence) : null;
  }

  public appendEvent(
    conversationId: string,
    turnId: string,
    payload: AgentEventPayload,
    idempotencyKey?: string
  ): AgentEventEnvelope {
    const now = Date.now();
    const res = this.db
      .prepare(`INSERT INTO events (timestamp_ms, conversation_id, turn_id, payload_json) VALUES (?, ?, ?, ?)`)
      .run(now, conversationId, turnId, JSON.stringify(payload));
    const sequence = Number(res.lastInsertRowid);

    if (idempotencyKey) {
      this.db
        .prepare(`INSERT OR IGNORE INTO idempotency_keys (client_msg_id, conversation_id, sequence, created_at_ms) VALUES (?, ?, ?, ?)`)
        .run(idempotencyKey, conversationId, sequence, now);
    }

    if (payload.type === "runStateChanged") {
      this.db
        .prepare(`UPDATE conversations SET run_state = ?, latest_sequence = ?, updated_at_ms = ? WHERE id = ?`)
        .run(payload.state, sequence, now, conversationId);
    } else {
      this.db
        .prepare(`UPDATE conversations SET latest_sequence = ?, updated_at_ms = ? WHERE id = ?`)
        .run(sequence, now, conversationId);
    }

    const envelope: AgentEventEnvelope = {
      sequence,
      timestampMs: now,
      conversationId,
      turnId,
      payload
    };

    const convSet = this.listeners.get(conversationId);
    if (convSet) {
      for (const fn of convSet) fn(envelope);
    }
    for (const fn of this.globalListeners) fn(envelope);
    return envelope;
  }

  public getEventsAfter(conversationId: string, afterSequence: number, limit = 1000): AgentEventEnvelope[] {
    const rows = this.db
      .prepare(`SELECT * FROM events WHERE conversation_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?`)
      .all(conversationId, afterSequence, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      sequence: Number(r.sequence),
      timestampMs: Number(r.timestamp_ms),
      conversationId: String(r.conversation_id),
      turnId: String(r.turn_id),
      payload: JSON.parse(String(r.payload_json)) as AgentEventPayload
    }));
  }

  public subscribe(conversationId: string, listener: EventListener): () => void {
    let set = this.listeners.get(conversationId);
    if (!set) {
      set = new Set();
      this.listeners.set(conversationId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  public subscribeAll(listener: EventListener): () => void {
    this.globalListeners.add(listener);
    return () => this.globalListeners.delete(listener);
  }

  public getHostSettings(): HostSettings {
    const row = this.db
      .prepare(`SELECT value_json FROM kv_settings WHERE key = 'host_settings'`)
      .get() as { value_json: string } | undefined;
    if (!row) return { ...DEFAULT_HOST_SETTINGS };
    return { ...DEFAULT_HOST_SETTINGS, ...(JSON.parse(row.value_json) as Partial<HostSettings>) };
  }

  public saveHostSettings(settings: HostSettings): HostSettings {
    this.db
      .prepare(`INSERT INTO kv_settings (key, value_json) VALUES ('host_settings', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`)
      .run(JSON.stringify(settings));
    return settings;
  }

  public close(): void {
    this.db.close();
  }
}
