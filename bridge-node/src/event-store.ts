import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { normalizeDesktopPluginIconStyle } from "./plugin-icon.ts";
import type {
  AgentEventEnvelope,
  AgentEventPayload,
  Conversation,
  HostSettings,
  Project,
  RunState,
  TranscriptCursorRow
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
  defaultEffort: "high",
  desktopPluginIconStyle: "color"
};

type EventListener = (event: AgentEventEnvelope) => void;
type ResetListener = (reason: string) => void;
type WorkspaceChangeListener = () => void;

export class EventStore {
  private readonly db: DatabaseSync;
  private listeners: Map<string, Set<EventListener>> = new Map();
  private resetListeners: Map<string, Set<ResetListener>> = new Map();
  private globalListeners: Set<EventListener> = new Set();
  private workspaceListeners: Set<WorkspaceChangeListener> = new Set();
  private workspaceEmitTimer: NodeJS.Timeout | null = null;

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

      CREATE TABLE IF NOT EXISTS transcript_cursors (
        conversation_id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL DEFAULT 2,
        last_step_index INTEGER NOT NULL DEFAULT -1,
        file_offset INTEGER NOT NULL DEFAULT 0,
        file_size INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  /**
   * Ensures cached projects/conversations/events belong to the active single-engine scope
   * (e.g. `cli_single_engine:<appDataDir>`). Switching from legacy Desktop-mirror cache to
   * pure Antigravity CLI engine purges stale Desktop mirror rows while preserving paired devices
   * and host settings intact.
   */
  public ensureEngineScope(scopeKey: string): boolean {
    const row = this.db
      .prepare(`SELECT value_json FROM kv_settings WHERE key = 'engine_scope'`)
      .get() as { value_json: string } | undefined;
    const prevScope = row ? String(JSON.parse(row.value_json) || "") : "";
    if (prevScope === scopeKey) return false;

    const hasExistingData = Number(
      (this.db.prepare(`SELECT COUNT(*) AS cnt FROM conversations`).get() as { cnt?: number } | undefined)?.cnt || 0
    ) > 0 || Number(
      (this.db.prepare(`SELECT COUNT(*) AS cnt FROM projects`).get() as { cnt?: number } | undefined)?.cnt || 0
    ) > 0;

    if (hasExistingData || prevScope !== "") {
      this.db.exec(`
        DELETE FROM events;
        DELETE FROM conversations;
        DELETE FROM projects;
        DELETE FROM transcript_cursors;
        DELETE FROM idempotency_keys;
      `);
      try {
        this.db.exec(`DROP TABLE IF EXISTS thread_links;`);
      } catch {
        // ignore
      }
    }
    this.db
      .prepare(`INSERT INTO kv_settings (key, value_json) VALUES ('engine_scope', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`)
      .run(JSON.stringify(scopeKey));
    return hasExistingData;
  }

  public notifyWorkspaceChanged(): void {
    if (this.workspaceListeners.size === 0) return;
    if (this.workspaceEmitTimer) return;
    this.workspaceEmitTimer = setTimeout(() => {
      this.workspaceEmitTimer = null;
      for (const fn of this.workspaceListeners) {
        try {
          fn();
        } catch {
          // ignore subscriber errors
        }
      }
    }, 120);
  }

  public subscribeWorkspace(listener: WorkspaceChangeListener): () => void {
    this.workspaceListeners.add(listener);
    return () => {
      this.workspaceListeners.delete(listener);
    };
  }

  public upsertProject(project: Project): void {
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

  public getProjectByRootPath(rootPath: string): Project | null {
    if (!rootPath) return null;
    const r = this.db.prepare(`SELECT * FROM projects WHERE root_path = ? ORDER BY last_active_ms DESC LIMIT 1`).get(rootPath) as Record<string, unknown> | undefined;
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

  public upsertConversation(conv: Conversation): boolean {
    const prev = this.getConversation(conv.id);
    const changed =
      !prev ||
      prev.title !== conv.title ||
      prev.summary !== conv.summary ||
      prev.runState !== conv.runState ||
      prev.pinned !== conv.pinned ||
      prev.starred !== conv.starred ||
      prev.archived !== conv.archived ||
      prev.projectId !== conv.projectId ||
      Math.abs(prev.updatedAtMs - conv.updatedAtMs) >= 1000;

    const stmt = this.db.prepare(`
      INSERT INTO conversations (
        id, project_id, title, summary, run_state, model, effort,
        pinned, starred, archived, tags_json, group_id,
        latest_sequence, created_at_ms, updated_at_ms, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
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
        updated_at_ms = MAX(conversations.updated_at_ms, excluded.updated_at_ms)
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
    if (changed) {
      this.notifyWorkspaceChanged();
    }
    return changed;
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
    this.db.prepare(`DELETE FROM transcript_cursors WHERE conversation_id = ?`).run(id);
    const result = this.db.prepare(`DELETE FROM conversations WHERE id = ?`).run(id);
    const deleted = Number(result.changes) > 0;
    if (deleted) this.notifyWorkspaceChanged();
    return deleted;
  }

  public resetConversationEvents(conversationId: string, reason = "schema_upgrade"): void {
    this.db.prepare(`DELETE FROM events WHERE conversation_id = ?`).run(conversationId);
    this.db.prepare(`DELETE FROM transcript_cursors WHERE conversation_id = ?`).run(conversationId);
    this.db.prepare(`UPDATE conversations SET latest_sequence = 0 WHERE id = ?`).run(conversationId);
    const set = this.resetListeners.get(conversationId);
    if (set) {
      for (const fn of set) {
        try {
          fn(reason);
        } catch {
          // ignore
        }
      }
    }
  }

  public getTranscriptCursor(conversationId: string): TranscriptCursorRow | null {
    const r = this.db
      .prepare(`SELECT * FROM transcript_cursors WHERE conversation_id = ?`)
      .get(conversationId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      conversationId: String(r.conversation_id),
      schemaVersion: Number(r.schema_version),
      lastStepIndex: Number(r.last_step_index),
      fileOffset: Number(r.file_offset),
      fileSize: Number(r.file_size),
      updatedAtMs: Number(r.updated_at_ms)
    };
  }

  public saveTranscriptCursor(row: TranscriptCursorRow): void {
    this.db
      .prepare(`
        INSERT INTO transcript_cursors (conversation_id, schema_version, last_step_index, file_offset, file_size, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          schema_version = excluded.schema_version,
          last_step_index = excluded.last_step_index,
          file_offset = excluded.file_offset,
          file_size = excluded.file_size,
          updated_at_ms = excluded.updated_at_ms
      `)
      .run(row.conversationId, row.schemaVersion, row.lastStepIndex, row.fileOffset, row.fileSize, row.updatedAtMs);
  }

  public checkIdempotency(clientMsgId: string): number | null {
    const rec = this.checkIdempotencyRecord(clientMsgId);
    return rec ? rec.sequence : null;
  }

  public checkIdempotencyRecord(clientMsgId: string): { conversationId: string; sequence: number } | null {
    const row = this.db
      .prepare(`SELECT conversation_id, sequence FROM idempotency_keys WHERE client_msg_id = ?`)
      .get(clientMsgId) as { conversation_id: string; sequence: number } | undefined;
    if (!row) return null;
    return {
      conversationId: String(row.conversation_id),
      sequence: Number(row.sequence)
    };
  }

  public recordIdempotency(clientMsgId: string, conversationId: string, sequence: number): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO idempotency_keys (client_msg_id, conversation_id, sequence, created_at_ms) VALUES (?, ?, ?, ?)`)
      .run(clientMsgId, conversationId, sequence, Date.now());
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
      this.notifyWorkspaceChanged();
    } else if (payload.type === "userMessage") {
      this.db
        .prepare(`UPDATE conversations SET latest_sequence = ?, updated_at_ms = ? WHERE id = ?`)
        .run(sequence, now, conversationId);
      this.notifyWorkspaceChanged();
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

  /**
   * Fetches events strictly after `afterSequence`.
   * When `limit <= 0`, returns ALL events after `afterSequence` (no silent 1000-event truncation!).
   */
  public getEventsAfter(conversationId: string, afterSequence: number, limit = 0): AgentEventEnvelope[] {
    const rows = (limit > 0
      ? this.db
          .prepare(`SELECT * FROM events WHERE conversation_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?`)
          .all(conversationId, afterSequence, limit)
      : this.db
          .prepare(`SELECT * FROM events WHERE conversation_id = ? AND sequence > ? ORDER BY sequence ASC`)
          .all(conversationId, afterSequence)) as Record<string, unknown>[];
    return rows.map((r) => ({
      sequence: Number(r.sequence),
      timestampMs: Number(r.timestamp_ms),
      conversationId: String(r.conversation_id),
      turnId: String(r.turn_id),
      payload: JSON.parse(String(r.payload_json)) as AgentEventPayload
    }));
  }

  public findLatestToolCallById(conversationId: string, callId: string): { turnId: string; toolCall: import("./types.ts").ToolCallPayload } | null {
    const rows = this.db
      .prepare(`SELECT turn_id, payload_json FROM events WHERE conversation_id = ? ORDER BY sequence DESC LIMIT 120`)
      .all(conversationId) as Array<{ turn_id: string; payload_json: string }>;
    for (const r of rows) {
      try {
        const p = JSON.parse(r.payload_json) as AgentEventPayload;
        if (p.type === "toolCall" && p.toolCall.callId === callId) {
          return { turnId: r.turn_id, toolCall: p.toolCall };
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  /**
   * Returns every tool call in recent history whose latest emitted status is still `"running"`,
   * so cancel / Stop / IDLE transitions can deterministically settle all orphaned spinners.
   */
  public findRunningToolCalls(conversationId: string): Array<{ turnId: string; toolCall: import("./types.ts").ToolCallPayload }> {
    const rows = this.db
      .prepare(`SELECT turn_id, payload_json FROM events WHERE conversation_id = ? ORDER BY sequence DESC LIMIT 250`)
      .all(conversationId) as Array<{ turn_id: string; payload_json: string }>;
    const seen = new Set<string>();
    const running: Array<{ turnId: string; toolCall: import("./types.ts").ToolCallPayload }> = [];
    for (const r of rows) {
      try {
        const p = JSON.parse(r.payload_json) as AgentEventPayload;
        if (p.type !== "toolCall") continue;
        const cid = p.toolCall.callId;
        if (seen.has(cid)) continue;
        seen.add(cid);
        if (p.toolCall.status === "running") {
          running.push({ turnId: r.turn_id, toolCall: p.toolCall });
        }
      } catch {
        // ignore
      }
    }
    return running.reverse();
  }

  public getEventCount(conversationId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM events WHERE conversation_id = ?`)
      .get(conversationId) as { cnt?: number } | undefined;
    return Number(row?.cnt || 0);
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
      if (set && set.size === 0) this.listeners.delete(conversationId);
    };
  }

  public subscribeReset(conversationId: string, listener: ResetListener): () => void {
    let set = this.resetListeners.get(conversationId);
    if (!set) {
      set = new Set();
      this.resetListeners.set(conversationId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.resetListeners.delete(conversationId);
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
    const merged = { ...DEFAULT_HOST_SETTINGS, ...(JSON.parse(row.value_json) as Partial<HostSettings>) };
    merged.desktopPluginIconStyle = normalizeDesktopPluginIconStyle(merged.desktopPluginIconStyle);
    return merged;
  }

  public saveHostSettings(settings: HostSettings): HostSettings {
    const normalized: HostSettings = {
      ...DEFAULT_HOST_SETTINGS,
      ...settings,
      desktopPluginIconStyle: normalizeDesktopPluginIconStyle(settings.desktopPluginIconStyle)
    };
    this.db
      .prepare(`INSERT INTO kv_settings (key, value_json) VALUES ('host_settings', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`)
      .run(JSON.stringify(normalized));
    this.notifyWorkspaceChanged();
    return normalized;
  }

  public close(): void {
    if (this.workspaceEmitTimer) {
      clearTimeout(this.workspaceEmitTimer);
      this.workspaceEmitTimer = null;
    }
    this.db.close();
  }
}
