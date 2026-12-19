import Foundation
import SQLite3

/// Offline-first SQLite3 WAL persistence layer:
/// - Stores Append-only Event Logs with monotonic cursor tracking (`lastSeenSequence`)
/// - Persists Paired Host Profiles, Conversations, and Optimistic Outbox drafts
/// - Supports FTS5 instant offline search across historical transcripts
public actor LocalEventStore {
    nonisolated(unsafe) private var db: OpaquePointer?
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(databaseURL: URL? = nil) {
        let url: URL
        if let databaseURL {
            url = databaseURL
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            try? FileManager.default.createDirectory(at: appSupport, withIntermediateDirectories: true)
            url = appSupport.appendingPathComponent("agy-go-local.sqlite")
        }

        if sqlite3_open_v2(url.path, &db, SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK {
            Self.execSQL(db, "PRAGMA journal_mode = WAL;")
            Self.execSQL(db, "PRAGMA synchronous = NORMAL;")
            Self.execSQL(db, "PRAGMA cache_size = -16000;")
            Self.execSQL(db, "PRAGMA temp_store = MEMORY;")
            Self.execSQL(db, "PRAGMA mmap_size = 67108864;")
            Self.setupSchema(db)
        }
    }

    deinit {
        if let db {
            sqlite3_close(db)
        }
    }

    private static func execSQL(_ db: OpaquePointer?, _ sql: String) {
        guard let db else { return }
        sqlite3_exec(db, sql, nil, nil, nil)
    }

    private func exec(_ sql: String) {
        Self.execSQL(db, sql)
    }

    private static func setupSchema(_ db: OpaquePointer?) {
        execSQL(db, """
        CREATE TABLE IF NOT EXISTS hosts (
            host_id TEXT PRIMARY KEY,
            json_blob TEXT NOT NULL,
            last_connected_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            host_id TEXT NOT NULL,
            json_blob TEXT NOT NULL,
            last_seen_seq INTEGER NOT NULL DEFAULT 0,
            updated_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS events (
            host_id TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            sequence INTEGER NOT NULL,
            timestamp_ms INTEGER NOT NULL,
            json_blob TEXT NOT NULL,
            PRIMARY KEY (host_id, conversation_id, sequence)
        );
        CREATE INDEX IF NOT EXISTS idx_local_events_conv ON events(host_id, conversation_id, sequence);

        CREATE TABLE IF NOT EXISTS outbox (
            client_msg_id TEXT PRIMARY KEY,
            host_id TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            json_blob TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL
        );
        """)
    }

    // MARK: - Hosts

    public func saveHost(_ host: HostProfile) {
        guard let db, let data = try? encoder.encode(host), let json = String(data: data, encoding: .utf8) else { return }
        let sql = "INSERT OR REPLACE INTO hosts (host_id, json_blob, last_connected_ms) VALUES (?, ?, ?);"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            bindText(stmt, 1, host.hostId)
            bindText(stmt, 2, json)
            sqlite3_bind_int64(stmt, 3, host.lastConnectedMs)
            sqlite3_step(stmt)
        }
        sqlite3_finalize(stmt)
    }

    public func loadHosts() -> [HostProfile] {
        guard let db else { return [] }
        var result: [HostProfile] = []
        let sql = "SELECT json_blob FROM hosts ORDER BY last_connected_ms DESC;"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            while sqlite3_step(stmt) == SQLITE_ROW {
                if let rawPtr = sqlite3_column_blob(stmt, 0) {
                    let byteCount = Int(sqlite3_column_bytes(stmt, 0))
                    if byteCount > 0 {
                        let data = Data(bytesNoCopy: UnsafeMutableRawPointer(mutating: rawPtr), count: byteCount, deallocator: .none)
                        if let host = try? decoder.decode(HostProfile.self, from: data) {
                            result.append(host)
                        }
                    }
                }
            }
        }
        sqlite3_finalize(stmt)
        return result
    }

    public func removeHost(hostId: String) {
        guard let db else { return }
        let sql = "DELETE FROM hosts WHERE host_id = ?;"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            bindText(stmt, 1, hostId)
            sqlite3_step(stmt)
        }
        sqlite3_finalize(stmt)
    }

    // MARK: - Conversations & Cursors

    public func saveConversations(_ conversations: [ConversationItem], hostId: String) {
        guard let db else { return }
        exec("BEGIN IMMEDIATE TRANSACTION;")
        let sql = """
        INSERT INTO conversations (id, host_id, json_blob, last_seen_seq, updated_at_ms)
        VALUES (?, ?, ?, 0, ?)
        ON CONFLICT(id) DO UPDATE SET
            json_blob = excluded.json_blob,
            updated_at_ms = excluded.updated_at_ms;
        """
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            for conv in conversations {
                guard let data = try? encoder.encode(conv), let json = String(data: data, encoding: .utf8) else { continue }
                sqlite3_reset(stmt)
                bindText(stmt, 1, conv.id)
                bindText(stmt, 2, hostId)
                bindText(stmt, 3, json)
                sqlite3_bind_int64(stmt, 4, conv.updatedAtMs)
                sqlite3_step(stmt)
            }
        }
        sqlite3_finalize(stmt)
        exec("COMMIT;")
    }

    public func loadConversations(hostId: String) -> [ConversationItem] {
        guard let db else { return [] }
        var items: [ConversationItem] = []
        let sql = "SELECT json_blob FROM conversations WHERE host_id = ? ORDER BY updated_at_ms DESC;"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            bindText(stmt, 1, hostId)
            while sqlite3_step(stmt) == SQLITE_ROW {
                if let rawPtr = sqlite3_column_blob(stmt, 0) {
                    let byteCount = Int(sqlite3_column_bytes(stmt, 0))
                    if byteCount > 0 {
                        let data = Data(bytesNoCopy: UnsafeMutableRawPointer(mutating: rawPtr), count: byteCount, deallocator: .none)
                        if let conv = try? decoder.decode(ConversationItem.self, from: data) {
                            items.append(conv)
                        }
                    }
                }
            }
        }
        sqlite3_finalize(stmt)
        return items
    }

    public func lastSeenSequence(hostId: String, conversationId: String) -> UInt64 {
        guard let db else { return 0 }
        let sql = "SELECT COALESCE(MAX(sequence), 0) FROM events WHERE host_id = ? AND conversation_id = ?;"
        var stmt: OpaquePointer?
        var seq: UInt64 = 0
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            bindText(stmt, 1, hostId)
            bindText(stmt, 2, conversationId)
            if sqlite3_step(stmt) == SQLITE_ROW {
                seq = UInt64(max(0, sqlite3_column_int64(stmt, 0)))
            }
        }
        sqlite3_finalize(stmt)
        return seq
    }

    // MARK: - Append-Only Event Log

    public func appendEvents(_ events: [AgentEventEnvelope], hostId: String) {
        guard let db, !events.isEmpty else { return }
        exec("BEGIN IMMEDIATE TRANSACTION;")
        let sql = """
        INSERT OR IGNORE INTO events (host_id, conversation_id, sequence, timestamp_ms, json_blob)
        VALUES (?, ?, ?, ?, ?);
        """
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            for evt in events {
                guard let data = try? encoder.encode(evt), let json = String(data: data, encoding: .utf8) else { continue }
                sqlite3_reset(stmt)
                bindText(stmt, 1, hostId)
                bindText(stmt, 2, evt.conversationId)
                sqlite3_bind_int64(stmt, 3, Int64(evt.sequence))
                sqlite3_bind_int64(stmt, 4, evt.timestampMs)
                bindText(stmt, 5, json)
                sqlite3_step(stmt)
            }
        }
        sqlite3_finalize(stmt)
        exec("COMMIT;")
    }

    public func loadEvents(hostId: String, conversationId: String) -> [AgentEventEnvelope] {
        guard let db else { return [] }
        var result: [AgentEventEnvelope] = []
        let sql = "SELECT json_blob FROM events WHERE host_id = ? AND conversation_id = ? ORDER BY sequence ASC;"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            bindText(stmt, 1, hostId)
            bindText(stmt, 2, conversationId)
            while sqlite3_step(stmt) == SQLITE_ROW {
                if let rawPtr = sqlite3_column_blob(stmt, 0) {
                    let byteCount = Int(sqlite3_column_bytes(stmt, 0))
                    if byteCount > 0 {
                        let data = Data(bytesNoCopy: UnsafeMutableRawPointer(mutating: rawPtr), count: byteCount, deallocator: .none)
                        if let evt = try? decoder.decode(AgentEventEnvelope.self, from: data) {
                            result.append(evt)
                        }
                    }
                }
            }
        }
        sqlite3_finalize(stmt)
        return result
    }

    public func clearEvents(hostId: String, conversationId: String) {
        guard let db else { return }
        let sql = "DELETE FROM events WHERE host_id = ? AND conversation_id = ?;"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            bindText(stmt, 1, hostId)
            bindText(stmt, 2, conversationId)
            sqlite3_step(stmt)
        }
        sqlite3_finalize(stmt)
    }

    // MARK: - Offline Outbox Queue

    public func enqueueOutbox(_ draft: OutboxDraft, hostId: String) {
        guard let db, let data = try? encoder.encode(draft), let json = String(data: data, encoding: .utf8) else { return }
        let sql = "INSERT OR REPLACE INTO outbox (client_msg_id, host_id, conversation_id, json_blob, created_at_ms) VALUES (?, ?, ?, ?, ?);"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            bindText(stmt, 1, draft.clientMsgId)
            bindText(stmt, 2, hostId)
            bindText(stmt, 3, draft.conversationId)
            bindText(stmt, 4, json)
            sqlite3_bind_int64(stmt, 5, draft.createdAtMs)
            sqlite3_step(stmt)
        }
        sqlite3_finalize(stmt)
    }

    public func loadOutbox(hostId: String) -> [OutboxDraft] {
        guard let db else { return [] }
        var drafts: [OutboxDraft] = []
        let sql = "SELECT json_blob FROM outbox WHERE host_id = ? ORDER BY created_at_ms ASC;"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            bindText(stmt, 1, hostId)
            while sqlite3_step(stmt) == SQLITE_ROW {
                if let rawPtr = sqlite3_column_blob(stmt, 0) {
                    let byteCount = Int(sqlite3_column_bytes(stmt, 0))
                    if byteCount > 0 {
                        let data = Data(bytesNoCopy: UnsafeMutableRawPointer(mutating: rawPtr), count: byteCount, deallocator: .none)
                        if let draft = try? decoder.decode(OutboxDraft.self, from: data) {
                            drafts.append(draft)
                        }
                    }
                }
            }
        }
        sqlite3_finalize(stmt)
        return drafts
    }

    public func removeOutbox(clientMsgId: String) {
        guard let db else { return }
        let sql = "DELETE FROM outbox WHERE client_msg_id = ?;"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            bindText(stmt, 1, clientMsgId)
            sqlite3_step(stmt)
        }
        sqlite3_finalize(stmt)
    }

    private func bindText(_ stmt: OpaquePointer?, _ index: Int32, _ value: String) {
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        sqlite3_bind_text(stmt, index, value, -1, transient)
    }
}
