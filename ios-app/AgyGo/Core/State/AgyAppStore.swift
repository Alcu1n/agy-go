import Foundation
import os
import SwiftUI
import LocalAuthentication
import ActivityKit
import Speech
import AVFoundation
import UserNotifications

/// Coalesces high-frequency streaming chunks off the main thread before delivering batched updates to SwiftUI.
/// Emits the very first token after idle immediately (0ms perceived TTFT), then coalesces sustained bursts at 30Hz.
public actor StreamCoalescerActor {
    private var buffer: [AgentEventEnvelope] = []
    private var flushTask: Task<Void, Never>?
    private var lastFlushUptime: ContinuousClock.Instant = .now - .seconds(10)
    private let onBatch: @Sendable ([AgentEventEnvelope]) async -> Void

    public init(onBatch: @escaping @Sendable ([AgentEventEnvelope]) async -> Void) {
        self.onBatch = onBatch
    }

    public func enqueue(_ envelope: AgentEventEnvelope) {
        buffer.append(envelope)
        let isUrgent: Bool
        switch envelope.payload {
        case .approvalRequest, .questionPrompt, .runStateChanged, .userMessage, .stepsUpdated, .syncNotice:
            isUrgent = true
        default:
            isUrgent = false
        }
        let now = ContinuousClock.now
        let isFirstAfterIdle = buffer.count == 1 && (now - lastFlushUptime) > .milliseconds(120)
        if isUrgent || isFirstAfterIdle {
            flushNow()
            return
        }
        if flushTask == nil {
            flushTask = Task {
                try? await Task.sleep(for: .milliseconds(33))
                self.flushNow()
            }
        }
    }

    private func flushNow() {
        flushTask?.cancel()
        flushTask = nil
        guard !buffer.isEmpty else { return }
        lastFlushUptime = .now
        let batch = buffer
        buffer.removeAll(keepingCapacity: true)
        Task { await onBatch(batch) }
    }
}

/// Pure, side-effect-free turn fold result constructed off the main thread for instant conversation switching.
public struct BuiltConversationSnapshot: Sendable {
    public var turns: [ChatTurn]
    public var pendingApproval: ApprovalRequestItem?
    public var pendingQuestion: QuestionPromptItem?
    public var subagents: [SubagentItem]
    public var lastSequence: UInt64
    public var runState: RunState?
    public var focusText: String?
}

public enum ChatTurnReducer {
    /// Applies a single event envelope into a `ChatTurn` array using Desktop Antigravity's
    /// chronological segment model (shared by both cold-load and live streaming).
    public static func foldEvent(
        _ evt: AgentEventEnvelope,
        into turns: inout [ChatTurn]
    ) {
        @inline(__always)
        func ensureAssistant(turnId: String, timestampMs: Int64) -> Int {
            if let lastIdx = turns.indices.last, turns[lastIdx].role == .assistant {
                return lastIdx
            }
            turns.append(ChatTurn(id: "asst_\(turnId)_\(evt.sequence)", role: .assistant, timestampMs: timestampMs))
            return turns.count - 1
        }

        switch evt.payload {
        case let .userMessage(clientMsgId, text, refs, attachments):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if let idx = turns.firstIndex(where: { $0.id == clientMsgId || $0.id == "user_\(evt.turnId)" }) {
                turns[idx].isPendingOutbox = false
                if !attachments.isEmpty {
                    let existingIds = Set(turns[idx].attachments.map(\.id))
                    let fresh = attachments.filter { !existingIds.contains($0.id) }
                    if !fresh.isEmpty { turns[idx].attachments.append(contentsOf: fresh) }
                }
                return
            }
            // Deduplicate immediate echo when mobile outbox / PreInvocation hook & desktop transcript meet within 25s
            if let last = turns.indices.last,
               turns[last].role == .user,
               turns[last].userText.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed,
               abs(evt.timestampMs - turns[last].timestampMs) < 25_000 {
                turns[last].isPendingOutbox = false
                if !attachments.isEmpty {
                    let existingPaths = Set(turns[last].attachments.compactMap(\.path))
                    let existingIds = Set(turns[last].attachments.map(\.id))
                    let fresh = attachments.filter { att in
                        if existingIds.contains(att.id) { return false }
                        if let p = att.path, existingPaths.contains(p) { return false }
                        return true
                    }
                    if !fresh.isEmpty { turns[last].attachments.append(contentsOf: fresh) }
                }
                return
            }
            var turn = ChatTurn(id: clientMsgId.isEmpty ? "user_\(evt.sequence)" : clientMsgId, role: .user, timestampMs: evt.timestampMs)
            turn.userText = text
            turn.references = refs
            turn.attachments = attachments
            turns.append(turn)

        case let .thinkingDelta(delta, completed):
            let idx = ensureAssistant(turnId: evt.turnId, timestampMs: evt.timestampMs)
            if !delta.isEmpty {
                turns[idx].thinkingText += delta
            }
            if completed { turns[idx].thinkingCompleted = true }

            if let segIdx = turns[idx].segments.indices.last,
               case let .thinking(segId, segKey, segText, segDone) = turns[idx].segments[segIdx],
               (segKey == evt.turnId || !segDone) {
                turns[idx].segments[segIdx] = .thinking(
                    id: segId,
                    turnKey: segKey,
                    text: segText + delta,
                    completed: segDone || completed
                )
            } else if !delta.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                turns[idx].segments.append(
                    .thinking(
                        id: "think_\(evt.turnId)_\(evt.sequence)",
                        turnKey: evt.turnId,
                        text: delta,
                        completed: completed
                    )
                )
            }

        case let .textDelta(delta, completed):
            let idx = ensureAssistant(turnId: evt.turnId, timestampMs: evt.timestampMs)
            if !delta.isEmpty {
                if !turns[idx].assistantMarkdown.isEmpty && !turns[idx].assistantMarkdown.hasSuffix("\n") && turns[idx].assistantCompleted {
                    turns[idx].assistantMarkdown += "\n\n"
                }
                turns[idx].assistantMarkdown += delta
            }
            if completed { turns[idx].assistantCompleted = true }

            if let segIdx = turns[idx].segments.indices.last,
               case let .markdown(segId, segKey, segText, segDone) = turns[idx].segments[segIdx],
               (segKey == evt.turnId || !segDone) {
                turns[idx].segments[segIdx] = .markdown(
                    id: segId,
                    turnKey: segKey,
                    text: segText + delta,
                    completed: segDone || completed
                )
            } else if !delta.isEmpty {
                turns[idx].segments.append(
                    .markdown(
                        id: "md_\(evt.turnId)_\(evt.sequence)",
                        turnKey: evt.turnId,
                        text: delta,
                        completed: completed
                    )
                )
            }

        case let .toolCall(record):
            let idx = ensureAssistant(turnId: evt.turnId, timestampMs: evt.timestampMs)
            if let existing = turns[idx].toolCalls.firstIndex(where: { $0.callId == record.callId }) {
                turns[idx].toolCalls[existing] = record
            } else {
                turns[idx].toolCalls.append(record)
            }

            // Update existing tool record in-place across any toolGroup in this turn (PreToolUse -> GENERIC)
            var updatedInPlace = false
            for sIdx in turns[idx].segments.indices.reversed() {
                if case .toolGroup(let gId, let gKey, var gTools) = turns[idx].segments[sIdx],
                   let tIdx = gTools.firstIndex(where: { $0.callId == record.callId }) {
                    gTools[tIdx] = record
                    turns[idx].segments[sIdx] = .toolGroup(id: gId, turnKey: gKey, tools: gTools)
                    updatedInPlace = true
                    break
                }
            }
            if !updatedInPlace {
                if let lastSegIdx = turns[idx].segments.indices.last,
                   case .toolGroup(let gId, let gKey, var gTools) = turns[idx].segments[lastSegIdx] {
                    gTools.append(record)
                    turns[idx].segments[lastSegIdx] = .toolGroup(id: gId, turnKey: gKey, tools: gTools)
                } else {
                    turns[idx].segments.append(
                        .toolGroup(
                            id: "tools_\(evt.turnId)_\(evt.sequence)",
                            turnKey: evt.turnId,
                            tools: [record]
                        )
                    )
                }
            }

        case let .stepsUpdated(steps):
            guard !steps.isEmpty else { return }
            let idx = ensureAssistant(turnId: evt.turnId, timestampMs: evt.timestampMs)
            var existingId = "steps_\(evt.turnId)_\(evt.sequence)"
            if let sIdx = turns[idx].segments.lastIndex(where: {
                if case .steps = $0 { return true }
                return false
            }), case let .steps(prevId, _) = turns[idx].segments[sIdx] {
                existingId = prevId
                turns[idx].segments.remove(at: sIdx)
            }
            // Keep the live checklist anchored at the latest frontier of the turn (just like Desktop Antigravity)
            turns[idx].segments.append(.steps(id: existingId, items: steps))

        case let .syncNotice(kind, title, message, pendingPrompt, conversationId):
            let idx = ensureAssistant(turnId: evt.turnId, timestampMs: evt.timestampMs)
            let notice = SyncNoticeItem(
                id: "notice_\(evt.sequence)",
                kind: kind,
                title: title,
                message: message,
                pendingPrompt: pendingPrompt,
                conversationId: conversationId
            )
            turns[idx].segments.append(.notice(id: notice.id, notice: notice))

        default:
            break
        }
    }

    /// Deterministically settles every unfinished `"running"` tool call and open `.thinking` segment
    /// whenever a turn stops, is aborted, or transitions back to `.idle`/`.error`.
    public static func settleActiveItems(in turns: inout [ChatTurn], aborted: Bool) {
        let finalStatus = aborted ? "rejected" : "succeeded"
        func settled(_ record: ToolCallRecord) -> ToolCallRecord {
            ToolCallRecord(
                callId: record.callId,
                toolName: record.toolName,
                category: record.category,
                summary: record.summary,
                argumentsJson: record.argumentsJson,
                outputPreview: (aborted && record.outputPreview.isEmpty) ? "任务已中止" : record.outputPreview,
                status: finalStatus,
                durationMs: record.durationMs,
                exitCode: record.exitCode,
                stepIndex: record.stepIndex
            )
        }

        for i in turns.indices {
            if turns[i].role == .assistant {
                if !turns[i].thinkingText.isEmpty && !turns[i].thinkingCompleted {
                    turns[i].thinkingCompleted = true
                }
                if !turns[i].assistantMarkdown.isEmpty && !turns[i].assistantCompleted {
                    turns[i].assistantCompleted = true
                }
            }
            for tIdx in turns[i].toolCalls.indices where turns[i].toolCalls[tIdx].status == "running" {
                turns[i].toolCalls[tIdx] = settled(turns[i].toolCalls[tIdx])
            }
            for sIdx in turns[i].segments.indices {
                switch turns[i].segments[sIdx] {
                case .toolGroup(let gId, let gKey, var gTools):
                    var changed = false
                    for tIdx in gTools.indices where gTools[tIdx].status == "running" {
                        gTools[tIdx] = settled(gTools[tIdx])
                        changed = true
                    }
                    if changed {
                        turns[i].segments[sIdx] = .toolGroup(id: gId, turnKey: gKey, tools: gTools)
                    }
                case let .thinking(segId, segKey, segText, segDone) where !segDone:
                    turns[i].segments[sIdx] = .thinking(id: segId, turnKey: segKey, text: segText, completed: true)
                case let .markdown(segId, segKey, segText, segDone) where !segDone:
                    turns[i].segments[sIdx] = .markdown(id: segId, turnKey: segKey, text: segText, completed: true)
                default:
                    break
                }
            }
        }
    }

    /// Folds raw event envelopes into coalesced `ChatTurn` view models off the main thread
    /// with zero UI mutations, zero haptics, and zero redundant RPC triggers.
    public static func build(from events: [AgentEventEnvelope], prewarmMarkdown: Bool = true) -> BuiltConversationSnapshot {
        var turns: [ChatTurn] = []
        turns.reserveCapacity(max(8, events.count / 4))
        var pendingApproval: ApprovalRequestItem?
        var pendingQuestion: QuestionPromptItem?
        var subagents: [SubagentItem] = []
        var lastSeq: UInt64 = 0
        var runState: RunState?
        var focusText: String?

        for evt in events {
            // Strictly deduplicate overlapping event batches by monotonic sequence number
            if evt.sequence > 0 && evt.sequence <= lastSeq { continue }
            if evt.sequence > lastSeq { lastSeq = evt.sequence }
            switch evt.payload {
            case .userMessage, .thinkingDelta, .textDelta, .toolCall, .stepsUpdated, .syncNotice:
                foldEvent(evt, into: &turns)

            case let .approvalRequest(req):
                pendingApproval = req
                runState = .waitingApproval
                focusText = "等待审批: \(req.toolName)"

            case let .approvalResolved(approvalId, _, _):
                if pendingApproval?.approvalId == approvalId {
                    pendingApproval = nil
                }

            case let .questionPrompt(q):
                pendingQuestion = q
                runState = .waitingAnswer

            case let .questionAnswered(qId, _, _):
                if pendingQuestion?.questionId == qId {
                    pendingQuestion = nil
                }

            case let .subagentState(sub):
                if let idx = subagents.firstIndex(where: { $0.agentId == sub.agentId }) {
                    subagents[idx] = sub
                } else {
                    subagents.append(sub)
                }

            case let .runStateChanged(state, focus, _):
                runState = state
                focusText = focus.isEmpty ? state.displayText : focus
                if state == .idle || state == .error {
                    let wasAborted = state == .error || focus.contains("中止") || focus.contains("取消") || focus.contains("终止")
                    settleActiveItems(in: &turns, aborted: wasAborted)
                }

            case .artifactUpdated, .diffSummary, .unknown:
                break
            }
        }

        if prewarmMarkdown {
            let recentAssistantTurns = turns.reversed().filter { $0.role == .assistant }.prefix(6)
            for t in recentAssistantTurns {
                for seg in t.segments {
                    if case let .markdown(segId, _, text, _) = seg, !text.isEmpty {
                        MarkdownRenderCache.shared.prewarm(markdown: text, turnPrefix: segId)
                    }
                }
            }
        }

        return BuiltConversationSnapshot(
            turns: turns,
            pendingApproval: pendingApproval,
            pendingQuestion: pendingQuestion,
            subagents: subagents,
            lastSequence: lastSeq,
            runState: runState,
            focusText: focusText
        )
    }
}

public enum AuxWorkbenchTab: String, CaseIterable, Identifiable {
    case files = "文件"
    case diff = "Diff"
    case terminal = "终端"
    case artifacts = "Artifacts"
    case agents = "Agents"

    public var id: String { rawValue }
    public var systemImage: String {
        switch self {
        case .files: return "folder.fill"
        case .diff: return "doc.text.magnifyingglass"
        case .terminal: return "terminal"
        case .artifacts: return "doc.richtext"
        case .agents: return "cpu"
        }
    }
}

@MainActor
@Observable
public final class AgyAppStore {
    // Subsystems
    public let transport = MultipathTransport()
    public let api = AgyAPIClient()
    public let localStore = LocalEventStore()

    // Hosts & Connection
    public var hosts: [HostProfile] = []
    public var activeHost: HostProfile?
    public var handshake: HandshakeResponseModel?
    public var isConnecting = false
    public var bannerError: String?

    // Projects & Conversations
    public var projects: [ProjectItem] = []
    public var activeProjectId: String?
    public var conversations: [ConversationItem] = [] {
        didSet { rebuildSidebarIndex() }
    }
    public var activeConversationId: String?
    public var activeDesktopConversationId: String?
    public var desktopRelayCount: Int = 0
    public var isHandingOffConversation: Bool = false
    public var searchQuery: String = "" {
        didSet { if oldValue != searchQuery { rebuildSidebarIndex() } }
    }
    public var filterRunningOnly: Bool = false {
        didSet { if oldValue != filterRunningOnly { rebuildSidebarIndex() } }
    }
    private var conversationsByProjectCache: [String: [ConversationItem]] = [:]
    private var archivedConversationsCache: [ConversationItem] = []

    // Active Chat Stream State (fine-grained for 120Hz scrolling)
    public var turns: [ChatTurn] = []
    public var pendingApproval: ApprovalRequestItem?
    public var pendingQuestion: QuestionPromptItem?
    public var subagents: [SubagentItem] = []
    public var activeFocusText: String = "就绪"
    public var activeRunState: RunState = .idle
    public var activeRunStartedAt: Date?
    public var selectedModel: String = "Gemini 4 Neon"
    public var selectedEffort: String = "high"
    public var availableModels: [String] = ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Gemini Helium"]
    public var slashCommands: [SlashCommandItem] = []
    public var contextReferences: [ContextReference] = []
    public var pendingAttachments: [PendingImageAttachment] = []
    public var composerText: String = ""
    public var pendingOutboxCount: Int = 0
    public var expandedProjectIds: Set<String> = []
    private var initializedProjectExpansionHostId: String?

    // Aux Workbench State
    public var isShowingAuxSheet = false
    public var activeAuxTab: AuxWorkbenchTab = .files
    public var previewFileRequest: FilePreviewRequest?
    public var workspaceDiff: WorkspaceDiffResponse?
    public var selectedDiffFile: FileDiffResponse?
    public var artifacts: [ArtifactItem] = []
    public var selectedArtifactContent: (item: ArtifactItem, text: String)?
    public var terminals: [TerminalSessionItem] = []
    public var activeTerminalId: String?
    public var terminalOutputLog: String = ""

    // Settings & Modals
    public var hostSettings: HostSettingsModel = .default
    public var keepAwakeActive: Bool = false
    public var accountQuota: AccountQuotaSummary?
    public var isLoadingQuota: Bool = false
    public var quotaError: String?
    public var selectedQuotaGroupId: String?
    private var lastQuotaFetchAt: Date = .distantPast
    public var isShowingPairingSheet = false
    public var isShowingSettingsSheet = false
    public var isShowingSidebarDrawer = false

    // Voice input
    public var isRecordingVoice = false
    private var audioEngine: AVAudioEngine?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?

    // Internal Tasks & High-Speed Caches
    private var eventStreamTask: Task<Void, Never>?
    private var workspaceStreamTask: Task<Void, Never>?
    private var terminalStreamTask: Task<Void, Never>?
    private var lastSeenSeqByConv: [String: UInt64] = [:]
    private var lastLocalPromptSentAt: Date = .distantPast
    private var snapshotCacheByConv: [String: BuiltConversationSnapshot] = [:]
    private var snapshotCacheOrder: [String] = []
    private var selectionGeneration: UInt64 = 0
    private var lastLiveActivityUpdate: ContinuousClock.Instant = .now - .seconds(10)
    private var liveActivity: Activity<AgyLiveActivityAttributes>?

    public var activeDesktopConversation: ConversationItem? {
        guard let id = activeDesktopConversationId else { return nil }
        return conversations.first { $0.id == id }
    }

    public var activeProject: ProjectItem? {
        projects.first { $0.id == activeProjectId } ?? projects.first
    }

    public var activeConversation: ConversationItem? {
        conversations.first { $0.id == activeConversationId }
    }

    private func rebuildSidebarIndex() {
        let trimmedQuery = searchQuery.trimmingCharacters(in: .whitespaces).lowercased()
        let hasQuery = !trimmedQuery.isEmpty
        var grouped: [String: [ConversationItem]] = [:]
        var archived: [ConversationItem] = []

        for conv in conversations {
            if hasQuery {
                let matches = conv.title.lowercased().contains(trimmedQuery)
                    || conv.summary.lowercased().contains(trimmedQuery)
                if !matches { continue }
            }
            if conv.archived {
                archived.append(conv)
            } else {
                if filterRunningOnly && !conv.runState.isActive { continue }
                grouped[conv.projectId, default: []].append(conv)
            }
        }
        conversationsByProjectCache = grouped
        archivedConversationsCache = archived
    }

    public func conversations(in projectId: String) -> [ConversationItem] {
        conversationsByProjectCache[projectId] ?? []
    }

    public var archivedConversations: [ConversationItem] {
        archivedConversationsCache
    }

    public func toggleProjectExpanded(_ projectId: String) {
        if initializedProjectExpansionHostId == nil {
            initializedProjectExpansionHostId = activeHost?.hostId ?? "__user__"
        }
        if expandedProjectIds.contains(projectId) {
            expandedProjectIds.remove(projectId)
        } else {
            expandedProjectIds.insert(projectId)
        }
        AgyHaptics.selection()
    }

    internal func applyProjectsList(_ incoming: [ProjectItem], hostId: String) {
        self.projects = incoming
        if activeProjectId == nil {
            activeProjectId = incoming.first?.id
        }
        // Only apply default expansion once per host bootstrap. Never re-expand when the user
        // intentionally collapses all folders (`expandedProjectIds.isEmpty`).
        if initializedProjectExpansionHostId != hostId, !incoming.isEmpty {
            initializedProjectExpansionHostId = hostId
            if expandedProjectIds.isEmpty {
                for p in incoming.prefix(3) {
                    expandedProjectIds.insert(p.id)
                }
            }
        }
    }

    public var filteredConversations: [ConversationItem] {
        conversations.filter { conv in
            if let pid = activeProjectId, !pid.isEmpty, conv.projectId != pid {
                return false
            }
            if filterRunningOnly && !conv.runState.isActive {
                return false
            }
            if !searchQuery.trimmingCharacters(in: .whitespaces).isEmpty {
                let q = searchQuery.lowercased()
                return conv.title.lowercased().contains(q) || conv.summary.lowercased().contains(q)
            }
            return true
        }
    }

    public init() {
        transport.setPathRecoveryHandler { [weak self] in
            await self?.handleNetworkPathRecovered()
        }
        Task { await bootstrap() }
    }

    public func bootstrap() async {
        transport.startBonjourDiscovery()
        Task { await transport.embeddedTailscale.autoStartIfEnabled() }
        hosts = await localStore.loadHosts()

        if let first = hosts.first {
            activeHost = first
            conversations = await localStore.loadConversations(hostId: first.hostId)
            if let firstConv = conversations.first {
                await selectConversation(firstConv.id, startStream: false)
            }
            await connect(to: first)
        } else {
            #if targetEnvironment(simulator)
            // Seamless simulator developer bootstrap: auto-connect to local agy-bridge if running on :47831
            if await tryAutoConnectLocalBridge() {
                return
            }
            #endif
            isShowingPairingSheet = true
        }
    }

    public func handleSceneDidBecomeActive() async {
        await transport.embeddedTailscale.handleSceneDidBecomeActive()
        guard let host = activeHost else { return }
        if !transport.status.isConnected {
            await connect(to: host)
        } else {
            // Unconditionally revive both SSE streams after iOS background suspension
            // so silently-stalled TCP sockets never leave desktop/mobile out of sync!
            startWorkspaceSubscription()
            if let convId = activeConversationId {
                startEventSubscription(conversationId: convId)
            }
            await refreshConversations()
            await flushOutbox()
            Task { await refreshAccountQuota(force: false) }
        }
    }

    @discardableResult
    public func tryAutoConnectLocalBridge(
        host: String = "127.0.0.1",
        port: Int = 47831,
        preferEmbeddedTailscale: Bool = false
    ) async -> Bool {
        let trimmedHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let shouldUseTailscale = preferEmbeddedTailscale
            || (transport.embeddedTailscale.isRunning && (trimmedHost.hasSuffix(".ts.net") || trimmedHost.hasPrefix("100.")))

        if shouldUseTailscale, let tsSession = transport.makeEmbeddedTailscaleSession(timeout: 8) {
            if let qr = try? await api.fetchLocalQRPayload(host: trimmedHost, port: port, session: tsSession),
               let profile = try? await api.pair(
                   qr: qr,
                   clientId: "ios_\(UUID().uuidString.prefix(8))",
                   clientName: UIDevice.current.name,
                   overrideHost: trimmedHost,
                   sessionOverride: transport.makeEmbeddedTailscaleSession(pinnedSpkiSha256: qr.spkiSha256, timeout: 8)
               ) {
                await saveAndConnectHost(profile)
                return true
            }
        }

        do {
            let qr = try await api.fetchLocalQRPayload(host: trimmedHost, port: port)
            let profile = try await api.pair(
                qr: qr,
                clientId: "ios_sim_\(UIDevice.current.name)",
                clientName: UIDevice.current.name,
                overrideHost: trimmedHost
            )
            await saveAndConnectHost(profile)
            return true
        } catch {
            // Fallback: if direct LAN failed but embedded Tailscale is running, retry via userspace proxy
            if !shouldUseTailscale, let tsSession = transport.makeEmbeddedTailscaleSession(timeout: 8),
               let qr = try? await api.fetchLocalQRPayload(host: trimmedHost, port: port, session: tsSession),
               let profile = try? await api.pair(
                   qr: qr,
                   clientId: "ios_\(UUID().uuidString.prefix(8))",
                   clientName: UIDevice.current.name,
                   overrideHost: trimmedHost,
                   sessionOverride: transport.makeEmbeddedTailscaleSession(pinnedSpkiSha256: qr.spkiSha256, timeout: 8)
               ) {
                await saveAndConnectHost(profile)
                return true
            }
            return false
        }
    }

    public func pairWithQRString(_ raw: String, dismissSheet: Bool = true) async throws {
        guard let qr = PairingDeepLinkParser.parse(raw) else {
            throw AgyAPIError.decodingError("未识别到有效的配对二维码或链接")
        }
        try await pair(with: qr, dismissSheet: dismissSheet)
    }

    public func pair(with qr: PairingQRPayload, dismissSheet: Bool = true) async throws {
        do {
            let profile = try await api.pair(
                qr: qr,
                clientId: "ios_\(UUID().uuidString.prefix(8))",
                clientName: UIDevice.current.name
            )
            await saveAndConnectHost(profile)
        } catch {
            // If direct LAN pairing fails while away from home, automatically retry through embedded TailscaleKit
            if let tsSession = transport.makeEmbeddedTailscaleSession(
                pinnedSpkiSha256: qr.spkiSha256.isEmpty ? nil : qr.spkiSha256,
                timeout: 8
            ) {
                let profile = try await api.pair(
                    qr: qr,
                    clientId: "ios_\(UUID().uuidString.prefix(8))",
                    clientName: UIDevice.current.name,
                    overrideHost: qr.tailscaleHostname,
                    sessionOverride: tsSession
                )
                await saveAndConnectHost(profile)
            } else {
                throw error
            }
        }
        if dismissSheet {
            isShowingPairingSheet = false
        }
        AgyHaptics.success()
    }

    public func pairWithCode(
        host: String,
        port: Int = 47831,
        tlsEnabled: Bool = false,
        code: String,
        preferEmbeddedTailscale: Bool = false,
        dismissSheet: Bool = true
    ) async throws {
        let cleanedCode = code.filter(\.isNumber)
        guard cleanedCode.count == 6 else {
            throw AgyAPIError.decodingError("请输入完整的 6 位数字配对码")
        }
        let trimmedHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHost.isEmpty else {
            throw AgyAPIError.decodingError("请先选择或填写你的 Mac 地址")
        }
        let qr = PairingQRPayload(
            hostId: "",
            hostName: "Mac",
            lanHost: trimmedHost,
            lanPort: port,
            tlsEnabled: tlsEnabled,
            spkiSha256: "",
            pairingSecret: "",
            pairingCode: cleanedCode,
            tailscaleHostname: (trimmedHost.hasPrefix("100.") || trimmedHost.hasSuffix(".ts.net")) ? trimmedHost : nil
        )
        if preferEmbeddedTailscale, let tsSession = transport.makeEmbeddedTailscaleSession(timeout: 8) {
            let profile = try await api.pair(
                qr: qr,
                clientId: "ios_\(UUID().uuidString.prefix(8))",
                clientName: UIDevice.current.name,
                overrideHost: trimmedHost,
                sessionOverride: tsSession
            )
            await saveAndConnectHost(profile)
            if dismissSheet {
                isShowingPairingSheet = false
            }
            AgyHaptics.success()
            return
        }
        try await pair(with: qr, dismissSheet: dismissSheet)
    }

    public func handlePairingDeepLink(_ url: URL) async {
        guard let qr = PairingDeepLinkParser.parse(url: url) else {
            bannerError = "配对链接无效或已过期"
            isShowingPairingSheet = true
            return
        }
        isConnecting = true
        bannerError = nil
        do {
            try await pair(with: qr)
        } catch {
            bannerError = error.localizedDescription
            isShowingPairingSheet = true
            AgyHaptics.error()
        }
        isConnecting = false
    }

    public func switchConnectionMode(_ mode: ConnectionModePreference) async {
        transport.connectionMode = mode
        if let host = activeHost {
            await connect(to: host)
        }
    }

    public func switchTailscaleEngine(_ engine: TailscaleEngineMode) async {
        transport.tailscaleEngine = engine
        if let host = activeHost,
           transport.connectionMode == .tailscaleOnly || !transport.status.isConnected {
            await connect(to: host)
        }
    }

    public func saveAndConnectHost(_ profile: HostProfile) async {
        await localStore.saveHost(profile)
        hosts = await localStore.loadHosts()
        activeHost = profile
        await connect(to: profile)
    }

    public func removeHost(_ profile: HostProfile) async {
        await localStore.removeHost(hostId: profile.hostId)
        hosts = await localStore.loadHosts()
        if activeHost?.hostId == profile.hostId {
            activeHost = hosts.first
            if let next = activeHost {
                await connect(to: next)
            } else {
                eventStreamTask?.cancel()
                workspaceStreamTask?.cancel()
                projects = []
                expandedProjectIds = []
                initializedProjectExpansionHostId = nil
                conversations = []
                turns = []
                accountQuota = nil
                quotaError = nil
            }
        }
    }

    public func connect(to host: HostProfile) async {
        isConnecting = true
        bannerError = nil
        activeHost = host
        let status = await transport.selectBestTrack(for: host)
        isConnecting = false

        guard status.isConnected, let baseURL = transport.activeBaseURL else {
            bannerError = status.lastError
            return
        }

        let session = transport.makePinnedSession(for: host)
        do {
            let hs: HandshakeResponseModel = try await api.rpc(
                method: "Handshake",
                body: ["clientId": host.hostId, "clientName": UIDevice.current.name, "protocolVersion": "1.0.0"],
                host: host,
                baseURL: baseURL,
                usingRelay: transport.usingE2EERelay,
                session: session
            )
            self.handshake = hs
            self.keepAwakeActive = hs.keepAwakeEnabled
            if !hs.availableModels.isEmpty { self.availableModels = hs.availableModels }
            if let cmds = hs.slashCommands { self.slashCommands = cmds }

            // Automatically persist the host's latest Tailscale 100.x IP discovered over Wi-Fi
            // so switching to 5G/Tailscale later works immediately with zero manual IP entry!
            if !hs.tailscaleHostname.isEmpty && host.tailscaleHostname != hs.tailscaleHostname {
                var updatedHost = host
                updatedHost.tailscaleHostname = hs.tailscaleHostname
                self.activeHost = updatedHost
                await localStore.saveHost(updatedHost)
                self.hosts = await localStore.loadHosts()
            }

            // Parallelize post-handshake bootstrap RPCs so first paint is 3-5x faster on Tailscale/5G
            struct ProjectsResp: Decodable { let projects: [ProjectItem] }
            async let projFetch: ProjectsResp = api.rpc(
                method: "ListProjects",
                host: host,
                baseURL: baseURL,
                usingRelay: transport.usingE2EERelay,
                session: session
            )
            async let convsTask: Void = refreshConversations()
            async let settingsTask: Void = refreshHostSettings()
            async let diffTask: Void = refreshWorkspaceDiff()
            async let quotaTask: Void = refreshAccountQuota(force: true)

            let projResp = try await projFetch
            applyProjectsList(projResp.projects, hostId: host.hostId)

            await convsTask

            // Launch global real-time workspace SSE so desktop new sessions/titles/run states appear instantaneously
            startWorkspaceSubscription()

            if let targetConv = activeConversationId ?? activeDesktopConversationId ?? conversations.first?.id {
                await selectConversation(targetConv, startStream: true, expandProject: false)
            }

            // Finish secondary workspace metadata and outbox without blocking chat canvas display
            await settingsTask
            await diffTask
            await quotaTask
            await flushOutbox()
        } catch AgyAPIError.unauthorized {
            // Seamlessly re-authenticate on trusted LAN if bridge was reset
            if transport.status.track == .lanBonjour,
               let refreshed = try? await api.fetchLocalQRPayload(host: host.lanHost, port: host.lanPort),
               let newProfile = try? await api.pair(qr: refreshed, clientId: "ios_\(UIDevice.current.name)", clientName: UIDevice.current.name) {
                await localStore.saveHost(newProfile)
                hosts = await localStore.loadHosts()
                activeHost = newProfile
                await connect(to: newProfile)
                return
            }
            bannerError = AgyAPIError.unauthorized.localizedDescription
        } catch {
            bannerError = error.localizedDescription
        }
    }

    private func handleNetworkPathRecovered() async {
        startWorkspaceSubscription()
        guard let convId = activeConversationId else { return }
        await flushOutbox()
        startEventSubscription(conversationId: convId)
    }

    public func followDesktopActiveConversation() async {
        guard let desktopId = activeDesktopConversationId else { return }
        await selectConversation(desktopId, startStream: true)
        AgyHaptics.selection()
    }

    public func handoffLockedConversation(sourceConversationId: String, pendingPrompt: String) async {
        guard !isHandingOffConversation,
              let host = activeHost,
              let baseURL = transport.activeBaseURL else { return }
        isHandingOffConversation = true
        bannerError = nil
        defer { isHandingOffConversation = false }

        let session = transport.makePinnedSession(for: host)
        struct HandoffResp: Decodable { let conversation: ConversationItem }
        do {
            let resp: HandoffResp = try await api.rpc(
                method: "HandoffConversation",
                body: [
                    "sourceConversationId": sourceConversationId,
                    "pendingPrompt": pendingPrompt,
                    "model": selectedModel,
                    "effort": selectedEffort
                ],
                host: host,
                baseURL: baseURL,
                usingRelay: transport.usingE2EERelay,
                session: session
            )
            conversations.removeAll { $0.id == resp.conversation.id }
            conversations.insert(resp.conversation, at: 0)
            await localStore.saveConversations(conversations, hostId: host.hostId)
            await selectConversation(resp.conversation.id, startStream: true)
            AgyHaptics.success()
        } catch {
            bannerError = "接力创建失败：\(error.localizedDescription)"
            AgyHaptics.error()
        }
    }

    private func startWorkspaceSubscription() {
        workspaceStreamTask?.cancel()
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }

        workspaceStreamTask = Task { [weak self] in
            guard let self else { return }
            var backoffSec: Double = 1.0
            while !Task.isCancelled {
                let session = self.transport.makePinnedSession(for: host)
                if self.transport.usingE2EERelay {
                    await self.refreshConversations()
                    try? await Task.sleep(for: .seconds(3.5))
                    continue
                }

                do {
                    let stream = self.api.subscribeWorkspace(host: host, baseURL: baseURL, session: session)
                    backoffSec = 1.0
                    let streamTask = Task {
                        for try await frame in stream {
                            if Task.isCancelled { break }
                            switch frame {
                            case let .snapshot(snap):
                                await self.applyWorkspaceSnapshot(snap, hostId: host.hostId)
                            case .heartbeat:
                                break
                            }
                        }
                    }
                    try await streamTask.value
                    if !Task.isCancelled {
                        try? await Task.sleep(for: .milliseconds(800))
                    }
                } catch {
                    if Task.isCancelled { break }
                    try? await Task.sleep(for: .seconds(min(backoffSec, 8)))
                    backoffSec = min(backoffSec * 1.5, 8)
                }
            }
        }
    }

    internal func applyWorkspaceSnapshot(_ snap: WorkspaceSnapshotPayload, hostId: String) async {
        if !snap.projects.isEmpty {
            applyProjectsList(snap.projects, hostId: hostId)
        }
        self.conversations = snap.conversations
        self.activeDesktopConversationId = snap.activeDesktopConversationId
        self.desktopRelayCount = snap.desktopRelayCount ?? 0

        // Sync active conversation's runState & focusText from authoritative host snapshot
        if let activeId = self.activeConversationId,
           let liveConv = snap.conversations.first(where: { $0.id == activeId }) {
            let withinOptimisticGrace = Date().timeIntervalSince(lastLocalPromptSentAt) < 2.5
            if !withinOptimisticGrace {
                if self.activeRunState != liveConv.runState && self.pendingApproval == nil && self.pendingQuestion == nil {
                    self.activeRunState = liveConv.runState
                    if liveConv.runState == .running {
                        if self.activeRunStartedAt == nil { self.activeRunStartedAt = Date() }
                    } else if liveConv.runState == .idle || liveConv.runState == .error {
                        self.activeRunStartedAt = nil
                    }
                }
                if let focus = liveConv.focusText, !focus.isEmpty {
                    self.activeFocusText = focus
                }
            }
        }

        let storeRef = self.localStore
        let convsCopy = snap.conversations
        Task.detached(priority: .utility) {
            await storeRef.saveConversations(convsCopy, hostId: hostId)
        }
    }

    public func refreshConversations() async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct ConvListResp: Decodable {
            let conversations: [ConversationItem]
            let activeDesktopConversationId: String?
            let desktopRelayCount: Int?
        }
        do {
            let resp: ConvListResp = try await api.rpc(
                method: "ListConversations",
                body: ["includeArchived": true],
                host: host,
                baseURL: baseURL,
                usingRelay: transport.usingE2EERelay,
                session: session
            )
            self.conversations = resp.conversations
            if let desktopId = resp.activeDesktopConversationId {
                self.activeDesktopConversationId = desktopId
            }
            if let relayCount = resp.desktopRelayCount {
                self.desktopRelayCount = relayCount
            }
            await localStore.saveConversations(resp.conversations, hostId: host.hostId)
        } catch AgyAPIError.unauthorized {
            // Seamlessly re-authenticate on trusted LAN if bridge was reset
            if transport.status.track == .lanBonjour,
               let refreshed = try? await api.fetchLocalQRPayload(host: host.lanHost, port: host.lanPort),
               let newProfile = try? await api.pair(qr: refreshed, clientId: "ios_\(UIDevice.current.name)", clientName: UIDevice.current.name) {
                await localStore.saveHost(newProfile)
                hosts = await localStore.loadHosts()
                activeHost = newProfile
                await connect(to: newProfile)
                return
            }
            bannerError = AgyAPIError.unauthorized.localizedDescription
        } catch {
            bannerError = error.localizedDescription
        }
    }

    /// Opens an instant zero-latency draft canvas inside `projectId` without creating empty
    /// "未命名对话" shells on the host. Sending the first prompt creates & starts the conversation
    /// natively inside that exact Desktop Antigravity project folder in one atomic call.
    public func beginNewConversationDraft(in projectId: String? = nil) {
        let targetProjectId = projectId ?? activeProjectId ?? projects.first?.id ?? "outside-of-project"
        eventStreamTask?.cancel()
        activeProjectId = targetProjectId
        expandedProjectIds.insert(targetProjectId)
        activeConversationId = nil
        turns = []
        pendingApproval = nil
        pendingQuestion = nil
        subagents = []
        activeRunState = .idle
        activeRunStartedAt = nil
        activeFocusText = "准备在 \(projects.first(where: { $0.id == targetProjectId })?.name ?? "当前项目") 新建对话"
        bannerError = nil
        isShowingSidebarDrawer = false
        AgyHaptics.lightTap()
    }

    @discardableResult
    public func createConversation(
        in projectId: String? = nil,
        title: String = "新对话",
        initialPrompt: String = "",
        attachments: [PendingImageAttachment] = []
    ) async -> ConversationItem? {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return nil }
        let targetProjectId = projectId ?? activeProjectId ?? projects.first?.id ?? "outside-of-project"
        activeProjectId = targetProjectId
        expandedProjectIds.insert(targetProjectId)

        let session = transport.makePinnedSession(for: host)
        struct CreateResp: Decodable { let conversation: ConversationItem }
        do {
            var body: [String: Any] = [
                "projectId": targetProjectId,
                "title": title,
                "model": selectedModel,
                "effort": selectedEffort,
                "initialPrompt": initialPrompt
            ]
            if !attachments.isEmpty {
                body["attachments"] = attachments.map { [
                    "id": $0.id,
                    "fileName": $0.fileName,
                    "mimeType": $0.mimeType,
                    "dataBase64": $0.dataBase64
                ] }
            }
            let resp: CreateResp = try await api.rpc(
                method: "CreateConversation",
                body: body,
                host: host,
                baseURL: baseURL,
                usingRelay: transport.usingE2EERelay,
                session: session
            )
            conversations.removeAll { $0.id == resp.conversation.id }
            conversations.insert(resp.conversation, at: 0)
            await localStore.saveConversations(conversations, hostId: host.hostId)
            await selectConversation(resp.conversation.id, startStream: true)
            AgyHaptics.lightTap()
            return resp.conversation
        } catch AgyAPIError.unauthorized {
            // Seamlessly re-authenticate on trusted LAN if bridge was reset
            if transport.status.track == .lanBonjour,
               let refreshed = try? await api.fetchLocalQRPayload(host: host.lanHost, port: host.lanPort),
               let newProfile = try? await api.pair(qr: refreshed, clientId: "ios_\(UIDevice.current.name)", clientName: UIDevice.current.name) {
                await localStore.saveHost(newProfile)
                hosts = await localStore.loadHosts()
                activeHost = newProfile
                await connect(to: newProfile)
                return nil
            }
            bannerError = AgyAPIError.unauthorized.localizedDescription
            return nil
        } catch {
            bannerError = error.localizedDescription
            return nil
        }
    }

    public func togglePinConversation(_ conv: ConversationItem) async {
        await updateConversation(conv.id, fields: ["pinned": !conv.pinned])
    }

    public func toggleStarConversation(_ conv: ConversationItem) async {
        await updateConversation(conv.id, fields: ["starred": !conv.starred])
    }

    public func toggleArchiveConversation(_ conv: ConversationItem) async {
        let nextArchived = !conv.archived
        // Optimistic update for snappy tactile feedback
        if let idx = conversations.firstIndex(where: { $0.id == conv.id }) {
            conversations[idx].archived = nextArchived
        }
        AgyHaptics.lightTap()
        await updateConversation(conv.id, fields: ["archived": nextArchived])
        if let host = activeHost {
            await localStore.saveConversations(conversations, hostId: host.hostId)
        }
        if nextArchived && activeConversationId == conv.id {
            if let nextActive = conversations.first(where: { !$0.archived }) {
                await selectConversation(nextActive.id, startStream: true)
            } else {
                activeConversationId = nil
                turns = []
            }
        }
    }

    public func deleteConversation(_ conv: ConversationItem) async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct DelResp: Decodable { let deleted: Bool }
        _ = try? await api.rpc(
            method: "DeleteConversation",
            body: ["conversationId": conv.id],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) as DelResp
        conversations.removeAll { $0.id == conv.id }
        if activeConversationId == conv.id, let next = conversations.first {
            await selectConversation(next.id, startStream: true)
        }
    }

    private func updateConversation(_ conversationId: String, fields: [String: Any]) async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        var body = fields
        body["conversationId"] = conversationId
        guard let bodyData = try? JSONSerialization.data(withJSONObject: body) else { return }
        struct UpdateResp: Decodable { let conversation: ConversationItem }
        if let resp: UpdateResp = try? await api.rpcData(
            method: "UpdateConversation",
            bodyData: bodyData,
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            if let idx = conversations.firstIndex(where: { $0.id == conversationId }) {
                conversations[idx] = resp.conversation
            }
        }
    }

    public func selectConversation(_ conversationId: String, startStream: Bool = true, expandProject: Bool = false) async {
        selectionGeneration &+= 1
        let expectedGen = selectionGeneration

        activeConversationId = conversationId
        isShowingSidebarDrawer = false

        if let conv = conversations.first(where: { $0.id == conversationId }) {
            activeProjectId = conv.projectId
            if expandProject {
                expandedProjectIds.insert(conv.projectId)
            }
            selectedModel = conv.model
            selectedEffort = conv.effort
            activeRunState = conv.runState
            activeFocusText = conv.runState.displayText
            activeRunStartedAt = conv.runState.isActive ? Date() : nil
        }

        // 1. Hot in-memory LRU hit: 0ms instant switch with zero SQLite / JSON / Markdown work
        if let hot = snapshotCacheByConv[conversationId] {
            turns = hot.turns
            pendingApproval = hot.pendingApproval
            pendingQuestion = hot.pendingQuestion
            subagents = hot.subagents
            lastSeenSeqByConv[conversationId] = max(lastSeenSeqByConv[conversationId] ?? 0, hot.lastSequence)
            touchSnapshotLRU(conversationId)
            if startStream {
                startEventSubscription(conversationId: conversationId)
                Task { await self.refreshArtifacts() }
            }
            return
        }

        // 2. Cold open: load SQLite + fold turns + prewarm Markdown/syntax caches off the main thread
        pendingApproval = nil
        pendingQuestion = nil
        subagents = []

        if let host = activeHost {
            let storeRef = self.localStore
            let hostId = host.hostId
            let snapshot: BuiltConversationSnapshot = await Task.detached(priority: .userInitiated) {
                let cached = await storeRef.loadEvents(hostId: hostId, conversationId: conversationId)
                return ChatTurnReducer.build(from: cached, prewarmMarkdown: true)
            }.value

            // Guard against rapid user switching while background load was running
            guard selectionGeneration == expectedGen, activeConversationId == conversationId else {
                return
            }

            turns = snapshot.turns
            pendingApproval = snapshot.pendingApproval
            pendingQuestion = snapshot.pendingQuestion
            subagents = snapshot.subagents
            lastSeenSeqByConv[conversationId] = snapshot.lastSequence
            storeSnapshotInLRU(conversationId: conversationId, snapshot: snapshot)
        } else {
            turns = []
        }

        if startStream {
            startEventSubscription(conversationId: conversationId)
            Task { await self.refreshArtifacts() }
        }
    }

    private func touchSnapshotLRU(_ conversationId: String) {
        snapshotCacheOrder.removeAll { $0 == conversationId }
        snapshotCacheOrder.append(conversationId)
    }

    private func storeSnapshotInLRU(conversationId: String, snapshot: BuiltConversationSnapshot) {
        snapshotCacheByConv[conversationId] = snapshot
        touchSnapshotLRU(conversationId)
        while snapshotCacheOrder.count > 12 {
            let evicted = snapshotCacheOrder.removeFirst()
            if evicted != activeConversationId {
                snapshotCacheByConv.removeValue(forKey: evicted)
            }
        }
    }

    private func handleStreamReset(hostId: String, conversationId: String) async {
        await localStore.clearEvents(hostId: hostId, conversationId: conversationId)
        lastSeenSeqByConv[conversationId] = 0
        snapshotCacheByConv.removeValue(forKey: conversationId)
        if activeConversationId == conversationId {
            turns = []
            pendingApproval = nil
            pendingQuestion = nil
            subagents = []
        }
    }

    private func startEventSubscription(conversationId: String) {
        eventStreamTask?.cancel()
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }

        let coalescer = StreamCoalescerActor { [weak self] batch in
            await self?.ingestEventBatch(batch, hostId: host.hostId, expectedConvId: conversationId)
        }

        eventStreamTask = Task { [weak self] in
            guard let self else { return }
            var backoffSec: Double = 0.8
            var streamCursor: UInt64 = self.lastSeenSeqByConv[conversationId] ?? 0

            while !Task.isCancelled {
                streamCursor = max(streamCursor, self.lastSeenSeqByConv[conversationId] ?? 0)
                let session = self.transport.makePinnedSession(for: host)

                if self.transport.usingE2EERelay {
                    struct EventsResp: Decodable { let events: [AgentEventEnvelope] }
                    do {
                        let resp: EventsResp = try await self.api.rpc(
                            method: "GetEvents",
                            body: ["conversationId": conversationId, "afterSequence": streamCursor],
                            host: host,
                            baseURL: baseURL,
                            usingRelay: true,
                            session: session
                        )
                        for evt in resp.events {
                            if evt.sequence > streamCursor { streamCursor = evt.sequence }
                            await coalescer.enqueue(evt)
                        }
                        try? await Task.sleep(for: .milliseconds(650))
                    } catch {
                        try? await Task.sleep(for: .seconds(min(backoffSec, 6)))
                        backoffSec = min(backoffSec * 1.5, 6)
                    }
                    continue
                }

                // Heartbeat-guarded SSE session: detects silently stalled iOS background sockets in <= 22s
                let lastActivity = OSAllocatedUnfairLock(initialState: ContinuousClock.now)
                let stream = self.api.subscribeEvents(
                    conversationId: conversationId,
                    afterSequence: streamCursor,
                    host: host,
                    baseURL: baseURL,
                    session: session
                )

                let readerTask = Task {
                    for try await frame in stream {
                        if Task.isCancelled { break }
                        lastActivity.withLock { $0 = ContinuousClock.now }
                        switch frame {
                        case .heartbeat:
                            break
                        case .streamReset:
                            streamCursor = 0
                            await self.handleStreamReset(hostId: host.hostId, conversationId: conversationId)
                        case let .event(envelope):
                            if envelope.sequence > streamCursor {
                                streamCursor = envelope.sequence
                            }
                            await coalescer.enqueue(envelope)
                        }
                    }
                }

                let watchdogTask = Task {
                    while !Task.isCancelled {
                        try? await Task.sleep(for: .seconds(5))
                        if Task.isCancelled { break }
                        let idleFor = ContinuousClock.now - lastActivity.withLock { $0 }
                        if idleFor > .seconds(22) {
                            readerTask.cancel()
                            break
                        }
                    }
                }

                do {
                    try await readerTask.value
                    watchdogTask.cancel()
                    backoffSec = 0.8
                    // Avoid tight 0ms reconnect spin on clean EOF
                    if !Task.isCancelled {
                        try? await Task.sleep(for: .milliseconds(600))
                    }
                } catch {
                    watchdogTask.cancel()
                    if Task.isCancelled { break }
                    try? await Task.sleep(for: .seconds(min(backoffSec, 8)))
                    backoffSec = min(backoffSec * 1.6, 8)
                }
            }
        }
    }

    private func ingestEventBatch(_ batch: [AgentEventEnvelope], hostId: String, expectedConvId: String) async {
        guard !batch.isEmpty else { return }

        // Persist to SQLite WAL off the UI critical path so streaming text paints at 0ms disk wait
        let storeRef = self.localStore
        Task.detached(priority: .utility) {
            await storeRef.appendEvents(batch, hostId: hostId)
        }

        guard activeConversationId == expectedConvId else { return }

        // Fold entire batch into a local copy so SwiftUI observes ONE atomic mutation instead of N
        var workingTurns = self.turns
        var shouldRefreshArtifacts = false
        var shouldRefreshDiff = false
        var shouldRefreshConversations = false
        var urgentLiveActivityUpdate = false
        var maxSeq = lastSeenSeqByConv[expectedConvId] ?? 0
        var appliedAny = false

        for evt in batch {
            // Strictly drop already-applied sequence envelopes across SSE reconnects / network switches
            if evt.sequence > 0 && evt.sequence <= maxSeq { continue }
            if evt.sequence > maxSeq { maxSeq = evt.sequence }
            appliedAny = true
            applySingleEvent(
                evt,
                into: &workingTurns,
                shouldRefreshArtifacts: &shouldRefreshArtifacts,
                shouldRefreshDiff: &shouldRefreshDiff,
                shouldRefreshConversations: &shouldRefreshConversations,
                urgentLiveActivityUpdate: &urgentLiveActivityUpdate
            )
        }
        guard appliedAny else { return }

        lastSeenSeqByConv[expectedConvId] = maxSeq
        self.turns = workingTurns

        storeSnapshotInLRU(
            conversationId: expectedConvId,
            snapshot: BuiltConversationSnapshot(
                turns: workingTurns,
                pendingApproval: pendingApproval,
                pendingQuestion: pendingQuestion,
                subagents: subagents,
                lastSequence: maxSeq,
                runState: activeRunState,
                focusText: activeFocusText
            )
        )

        if shouldRefreshArtifacts { Task { await self.refreshArtifacts() } }
        if shouldRefreshDiff { Task { await self.refreshWorkspaceDiff() } }
        if shouldRefreshConversations { Task { await self.refreshConversations() } }

        syncLiveActivityIfNeeded(force: urgentLiveActivityUpdate)
    }

    private func applySingleEvent(
        _ evt: AgentEventEnvelope,
        into workingTurns: inout [ChatTurn],
        shouldRefreshArtifacts: inout Bool,
        shouldRefreshDiff: inout Bool,
        shouldRefreshConversations: inout Bool,
        urgentLiveActivityUpdate: inout Bool
    ) {
        switch evt.payload {
        case .userMessage, .thinkingDelta, .textDelta, .toolCall, .stepsUpdated, .syncNotice:
            ChatTurnReducer.foldEvent(evt, into: &workingTurns)

        case let .approvalRequest(req):
            pendingApproval = req
            activeRunState = .waitingApproval
            activeFocusText = "等待审批: \(req.toolName)"
            urgentLiveActivityUpdate = true
            AgyHaptics.warning()

        case let .approvalResolved(approvalId, _, _):
            if pendingApproval?.approvalId == approvalId {
                pendingApproval = nil
                urgentLiveActivityUpdate = true
            }

        case let .questionPrompt(q):
            pendingQuestion = q
            activeRunState = .waitingAnswer
            urgentLiveActivityUpdate = true
            AgyHaptics.warning()

        case let .questionAnswered(qId, _, _):
            if pendingQuestion?.questionId == qId {
                pendingQuestion = nil
                urgentLiveActivityUpdate = true
            }

        case let .subagentState(sub):
            if let idx = subagents.firstIndex(where: { $0.agentId == sub.agentId }) {
                subagents[idx] = sub
            } else {
                subagents.append(sub)
            }

        case .artifactUpdated:
            shouldRefreshArtifacts = true

        case .diffSummary:
            shouldRefreshDiff = true

        case let .runStateChanged(state, focus, errMsg):
            activeRunState = state
            activeFocusText = focus.isEmpty ? state.displayText : focus
            urgentLiveActivityUpdate = true
            if state == .running {
                if activeRunStartedAt == nil { activeRunStartedAt = Date() }
            } else if state == .idle || state == .error {
                activeRunStartedAt = nil
                pendingApproval = nil
                pendingQuestion = nil
                let wasAborted = state == .error || focus.contains("中止") || focus.contains("取消") || focus.contains("终止")
                ChatTurnReducer.settleActiveItems(in: &workingTurns, aborted: wasAborted)
            }
            if let idx = conversations.firstIndex(where: { $0.id == evt.conversationId }) {
                conversations[idx].runState = state
                conversations[idx].updatedAtMs = evt.timestampMs
            }
            if state == .idle {
                AgyHaptics.success()
                shouldRefreshConversations = true
            } else if let errMsg, !errMsg.isEmpty {
                bannerError = errMsg
                AgyHaptics.error()
            }

        case .unknown:
            break
        }
    }

    // MARK: - User Actions

    public func addPendingImage(data: Data, suggestedName: String? = nil) {
        let processed = Self.compressImageForTransfer(data)
        let id = "img_\(UUID().uuidString.prefix(8).lowercased())"
        let ext = processed.mimeType == "image/png" ? "png" : "jpg"
        let fileName = suggestedName ?? "photo_\(Int(Date().timeIntervalSince1970))_\(id.suffix(4)).\(ext)"
        let item = PendingImageAttachment(
            id: id,
            fileName: fileName,
            mimeType: processed.mimeType,
            dataBase64: processed.data.base64EncodedString()
        )
        pendingAttachments.append(item)
        AgyHaptics.lightTap()
    }

    public func removePendingAttachment(id: String) {
        pendingAttachments.removeAll { $0.id == id }
    }

    private nonisolated static func compressImageForTransfer(_ rawData: Data) -> (data: Data, mimeType: String) {
        guard let img = UIImage(data: rawData) else {
            return (rawData, "image/jpeg")
        }
        let maxEdge: CGFloat = 1920
        let size = img.size
        let longest = max(size.width, size.height)
        let targetImg: UIImage
        if longest > maxEdge, longest > 0 {
            let scale = maxEdge / longest
            let newSize = CGSize(width: floor(size.width * scale), height: floor(size.height * scale))
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1.0
            let renderer = UIGraphicsImageRenderer(size: newSize, format: format)
            targetImg = renderer.image { _ in
                img.draw(in: CGRect(origin: .zero, size: newSize))
            }
        } else {
            targetImg = img
        }
        let isPngHeader = rawData.count >= 4 && rawData[0] == 0x89 && rawData[1] == 0x50
        if isPngHeader && rawData.count < 800_000 && longest <= maxEdge {
            return (rawData, "image/png")
        }
        if let jpeg = targetImg.jpegData(compressionQuality: 0.84) {
            return (jpeg, "image/jpeg")
        }
        return (rawData, "image/jpeg")
    }

    public func sendCurrentPrompt() async {
        let trimmed = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        let attached = pendingAttachments
        guard !trimmed.isEmpty || !attached.isEmpty else { return }

        // Draft mode: atomically create & launch the conversation directly inside the target Desktop
        // Antigravity project folder via ConversationService.CreateConversation(projectId, prompt)!
        if activeConversationId == nil {
            let refs = contextReferences
            let refPrefix = refs.isEmpty
                ? ""
                : "参考上下文：\n" + refs.map { "- \($0.displayLabel) (\($0.value))" }.joined(separator: "\n") + "\n\n"
            let fullPrompt = trimmed.isEmpty ? "" : "\(refPrefix)\(trimmed)"
            let draftTitle = trimmed.isEmpty ? "图片对话" : String(trimmed.prefix(34))

            composerText = ""
            contextReferences = []
            pendingAttachments = []
            bannerError = nil
            lastLocalPromptSentAt = Date()
            activeRunState = .running
            activeRunStartedAt = Date()
            activeFocusText = "正在桌面端创建并启动对话..."
            AgyHaptics.mediumTap()

            var optimistic = ChatTurn(id: "draft_\(UUID().uuidString.lowercased())", role: .user, timestampMs: Int64(Date().timeIntervalSince1970 * 1000))
            optimistic.userText = fullPrompt
            optimistic.references = refs
            optimistic.localPreviewImages = attached
            turns = [optimistic]

            if let created = await createConversation(in: activeProjectId, title: draftTitle, initialPrompt: fullPrompt, attachments: attached) {
                if turns.isEmpty {
                    turns = [optimistic]
                } else if !attached.isEmpty, let firstUserIdx = turns.firstIndex(where: { $0.role == .user }), turns[firstUserIdx].localPreviewImages.isEmpty {
                    turns[firstUserIdx].localPreviewImages = attached
                }
                if activeRunState == .idle && created.runState == .running {
                    activeRunState = .running
                }
                return
            } else {
                // Restore composer text & attachments if creation failed (e.g. offline)
                composerText = trimmed
                contextReferences = refs
                pendingAttachments = attached
                activeRunState = .idle
                activeRunStartedAt = nil
                turns = []
                return
            }
        }

        guard let convId = activeConversationId, let host = activeHost else { return }

        let clientMsgId = "msg_\(UUID().uuidString.lowercased())"
        let refs = contextReferences
        composerText = ""
        contextReferences = []
        pendingAttachments = []
        bannerError = nil
        AgyHaptics.mediumTap()

        // Immediate tactile & visual feedback: show Live Execution Pulse at 0ms
        lastLocalPromptSentAt = Date()
        activeRunState = .running
        activeRunStartedAt = Date()
        activeFocusText = "正在派发至 \(selectedModel)..."
        if let idx = conversations.firstIndex(where: { $0.id == convId }) {
            conversations[idx].runState = .running
            if conversations[idx].title == "新对话" {
                conversations[idx].title = trimmed.isEmpty ? "图片对话" : String(trimmed.prefix(34))
            }
        }

        // Optimistic render + Outbox persistence
        let draft = OutboxDraft(
            clientMsgId: clientMsgId,
            conversationId: convId,
            text: trimmed,
            references: refs,
            attachments: attached,
            createdAtMs: Int64(Date().timeIntervalSince1970 * 1000)
        )
        var optimistic = ChatTurn(id: clientMsgId, role: .user, timestampMs: draft.createdAtMs)
        optimistic.userText = trimmed
        optimistic.references = refs
        optimistic.localPreviewImages = attached
        optimistic.isPendingOutbox = true
        turns.append(optimistic)

        await localStore.enqueueOutbox(draft, hostId: host.hostId)
        await flushOutbox()
    }

    public func flushOutbox() async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL, transport.status.isConnected else {
            if let host = activeHost {
                pendingOutboxCount = await localStore.loadOutbox(hostId: host.hostId).count
            }
            return
        }
        let drafts = await localStore.loadOutbox(hostId: host.hostId)
        pendingOutboxCount = drafts.count
        let session = transport.makePinnedSession(for: host)
        struct SendResp: Decodable {
            let accepted: Bool
            let redirectedConversationId: String?
            let autoHandedOff: Bool?
        }

        for draft in drafts {
            do {
                let refDicts = draft.references.map { [
                    "kind": $0.kind,
                    "value": $0.value,
                    "displayLabel": $0.displayLabel
                ] }
                let attDicts = draft.attachments.map { [
                    "id": $0.id,
                    "fileName": $0.fileName,
                    "mimeType": $0.mimeType,
                    "dataBase64": $0.dataBase64
                ] }
                var body: [String: Any] = [
                    "conversationId": draft.conversationId,
                    "clientMsgId": draft.clientMsgId,
                    "text": draft.text,
                    "model": selectedModel,
                    "effort": selectedEffort,
                    "references": refDicts
                ]
                if !attDicts.isEmpty {
                    body["attachments"] = attDicts
                }
                let resp: SendResp = try await api.rpc(
                    method: "SendPrompt",
                    body: body,
                    host: host,
                    baseURL: baseURL,
                    usingRelay: transport.usingE2EERelay,
                    session: session
                )
                await localStore.removeOutbox(clientMsgId: draft.clientMsgId)
                if let redirected = resp.redirectedConversationId, !redirected.isEmpty, redirected != draft.conversationId {
                    // Clean up the optimistic draft bubble & running state on the source conversation
                    // before seamlessly following the live Desktop-synced continuation session.
                    if activeConversationId == draft.conversationId {
                        turns.removeAll { $0.id == draft.clientMsgId }
                    }
                    snapshotCacheByConv.removeValue(forKey: draft.conversationId)
                    if let srcIdx = conversations.firstIndex(where: { $0.id == draft.conversationId }) {
                        conversations[srcIdx].runState = .idle
                    }
                    lastLocalPromptSentAt = Date()
                    await refreshConversations()
                    await selectConversation(redirected, startStream: true)
                    if activeRunState == .idle {
                        activeRunState = .running
                        activeRunStartedAt = activeRunStartedAt ?? Date()
                    }
                    if resp.autoHandedOff == true {
                        activeFocusText = "已实时同步至桌面端继续执行..."
                    }
                    if !draft.attachments.isEmpty {
                        if let uIdx = turns.lastIndex(where: { $0.role == .user }), turns[uIdx].localPreviewImages.isEmpty {
                            turns[uIdx].localPreviewImages = draft.attachments
                        }
                    }
                    AgyHaptics.lightTap()
                } else if let idx = turns.firstIndex(where: { $0.id == draft.clientMsgId }) {
                    turns[idx].isPendingOutbox = false
                }
            } catch {
                bannerError = "离线队列待重试：\(error.localizedDescription)"
                break
            }
        }
        pendingOutboxCount = await localStore.loadOutbox(hostId: host.hostId).count
    }

    public func cancelActiveRun() async {
        guard let convId = activeConversationId, let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        // Immediate optimistic local stop: clear spinners, approvals, and button state at 0ms
        var settledTurns = self.turns
        ChatTurnReducer.settleActiveItems(in: &settledTurns, aborted: true)
        self.turns = settledTurns
        self.activeRunState = .idle
        self.activeFocusText = "已中止"
        self.activeRunStartedAt = nil
        self.pendingApproval = nil
        self.pendingQuestion = nil
        if let idx = conversations.firstIndex(where: { $0.id == convId }) {
            conversations[idx].runState = .idle
        }
        syncLiveActivityIfNeeded(force: true)
        AgyHaptics.mediumTap()

        let session = transport.makePinnedSession(for: host)
        struct CancelResp: Decodable { let cancelled: Bool }
        _ = try? await api.rpc(
            method: "CancelRun",
            body: ["conversationId": convId],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) as CancelResp
    }

    public func submitApproval(decision: ApprovalDecision, reason: String = "") async {
        guard let approval = pendingApproval,
              let convId = activeConversationId,
              let host = activeHost,
              let baseURL = transport.activeBaseURL else { return }

        var biometricOK = false
        if approval.requireBiometric && decision != .deny {
            biometricOK = await authenticateBiometrics(reason: "确认高危操作：\(approval.commandOrTarget.prefix(64))")
            guard biometricOK else {
                bannerError = "生物识别验证未通过，已取消批准"
                AgyHaptics.error()
                return
            }
        }

        let session = transport.makePinnedSession(for: host)
        struct ApprovalResp: Decodable { let accepted: Bool }
        do {
            let _: ApprovalResp = try await api.rpc(
                method: "SubmitApproval",
                body: [
                    "conversationId": convId,
                    "approvalId": approval.approvalId,
                    "decision": decision.rawValue,
                    "reason": reason,
                    "biometricVerified": biometricOK
                ],
                host: host,
                baseURL: baseURL,
                usingRelay: transport.usingE2EERelay,
                session: session
            )
            pendingApproval = nil
            AgyHaptics.success()
        } catch AgyAPIError.unauthorized {
            // Seamlessly re-authenticate on trusted LAN if bridge was reset
            if transport.status.track == .lanBonjour,
               let refreshed = try? await api.fetchLocalQRPayload(host: host.lanHost, port: host.lanPort),
               let newProfile = try? await api.pair(qr: refreshed, clientId: "ios_\(UIDevice.current.name)", clientName: UIDevice.current.name) {
                await localStore.saveHost(newProfile)
                hosts = await localStore.loadHosts()
                activeHost = newProfile
                await connect(to: newProfile)
                return
            }
            bannerError = AgyAPIError.unauthorized.localizedDescription
        } catch {
            bannerError = error.localizedDescription
        }
    }

    public func answerQuestion(selectedIds: [String], customText: String) async {
        guard let question = pendingQuestion,
              let convId = activeConversationId,
              let host = activeHost,
              let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct AnsResp: Decodable { let accepted: Bool }
        _ = try? await api.rpc(
            method: "AnswerQuestion",
            body: [
                "conversationId": convId,
                "questionId": question.questionId,
                "selectedOptionIds": selectedIds,
                "customText": customText
            ],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) as AnsResp
        pendingQuestion = nil
        AgyHaptics.success()
    }

    private func authenticateBiometrics(reason: String) async -> Bool {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            return true // Simulator without enrolled biometrics
        }
        return await withCheckedContinuation { continuation in
            context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, _ in
                continuation.resume(returning: success)
            }
        }
    }

    // MARK: - Auxiliary Workbench (Diff / Terminal / Artifacts / Context Search)

    public func refreshWorkspaceDiff() async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        if let diff: WorkspaceDiffResponse = try? await api.rpc(
            method: "GetWorkspaceDiff",
            body: ["projectId": activeProjectId ?? projects.first?.id ?? ""],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            self.workspaceDiff = diff
        }
    }

    public func loadFileDiff(path: String) async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        if let resp: FileDiffResponse = try? await api.rpc(
            method: "GetFileDiff",
            body: ["projectId": activeProjectId ?? projects.first?.id ?? "", "filePath": path],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            self.selectedDiffFile = resp
        }
    }

    public func quoteDiffLineToComposer(filePath: String, lineNumber: Int) {
        let ref = ContextReference(kind: "file", value: "\(filePath):L\(lineNumber)", displayLabel: "@\(URL(fileURLWithPath: filePath).lastPathComponent):L\(lineNumber)")
        if !contextReferences.contains(ref) {
            contextReferences.append(ref)
        }
        isShowingAuxSheet = false
        AgyHaptics.lightTap()
    }

    public func searchContext(query: String, category: String = "all") async -> [ContextSearchItem] {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return [] }
        let session = transport.makePinnedSession(for: host)
        struct SearchResp: Decodable { let items: [ContextSearchItem] }
        let resp: SearchResp? = try? await api.rpc(
            method: "SearchWorkspaceContext",
            body: [
                "projectId": activeProjectId ?? projects.first?.id ?? "",
                "query": query,
                "category": category
            ],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        )
        return resp?.items ?? []
    }

    public func refreshArtifacts() async {
        guard let convId = activeConversationId, let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct ArtResp: Decodable { let artifacts: [ArtifactItem] }
        if let resp: ArtResp = try? await api.rpc(
            method: "ListArtifacts",
            body: ["conversationId": convId],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            self.artifacts = resp.artifacts
        }
    }

    public func openArtifact(_ item: ArtifactItem) async {
        guard let convId = activeConversationId, let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct ReadResp: Decodable { let artifact: ArtifactItem; let contentUtf8: String }
        if let resp: ReadResp = try? await api.rpc(
            method: "ReadArtifact",
            body: ["conversationId": convId, "artifactId": item.id],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            self.selectedArtifactContent = (resp.artifact, resp.contentUtf8)
        }
    }

    public func loadTerminals() async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct TermResp: Decodable { let terminals: [TerminalSessionItem] }
        if let resp: TermResp = try? await api.rpc(
            method: "ListTerminals",
            body: ["projectId": activeProjectId ?? projects.first?.id ?? ""],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            self.terminals = resp.terminals
            if let first = resp.terminals.first, activeTerminalId == nil {
                attachTerminal(first.id)
            }
        }
    }

    public func createTerminal() async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct CreateTermResp: Decodable { let terminal: TerminalSessionItem }
        if let resp: CreateTermResp = try? await api.rpc(
            method: "CreateTerminal",
            body: ["projectId": activeProjectId ?? projects.first?.id ?? "", "cols": 72, "rows": 24],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            terminals.append(resp.terminal)
            attachTerminal(resp.terminal.id)
        }
    }

    public func attachTerminal(_ terminalId: String) {
        activeTerminalId = terminalId
        terminalOutputLog = ""
        terminalStreamTask?.cancel()
        guard let host = activeHost, let baseURL = transport.activeBaseURL, !transport.usingE2EERelay else { return }
        let session = transport.makePinnedSession(for: host)
        terminalStreamTask = Task { [weak self] in
            guard let self else { return }
            let stream = self.api.subscribeTerminal(terminalId: terminalId, afterSeq: 0, host: host, baseURL: baseURL, session: session)
            do {
                for try await chunk in stream {
                    if Task.isCancelled { break }
                    self.terminalOutputLog += chunk.text
                    if self.terminalOutputLog.count > 40_000 {
                        self.terminalOutputLog = String(self.terminalOutputLog.suffix(30_000))
                    }
                }
            } catch {
                // ignore cancellation
            }
        }
    }

    public func sendTerminalInput(_ text: String) async {
        guard let termId = activeTerminalId, let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct OkResp: Decodable { let ok: Bool }
        _ = try? await api.rpc(
            method: "WriteTerminal",
            body: ["terminalId": termId, "data": text],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) as OkResp
    }

    public func sendTerminalSignal(_ signal: String) async {
        guard let termId = activeTerminalId, let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct OkResp: Decodable { let ok: Bool }
        _ = try? await api.rpc(
            method: "SignalTerminal",
            body: ["terminalId": termId, "signal": signal],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) as OkResp
    }

    // MARK: - Workspace File Browser & Universal Preview

    public func openFilePreview(
        path: String,
        title: String? = nil,
        startLine: Int? = nil,
        endLine: Int? = nil
    ) {
        let cleaned = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        previewFileRequest = FilePreviewRequest(
            path: cleaned,
            displayTitle: title ?? URL(fileURLWithPath: cleaned).lastPathComponent,
            highlightStartLine: startLine,
            highlightEndLine: endLine
        )
        AgyHaptics.lightTap()
    }

    @discardableResult
    public func handleFilePreviewURL(_ url: URL) -> Bool {
        guard let req = FilePreviewRequest.from(url: url) else { return false }
        previewFileRequest = req
        AgyHaptics.lightTap()
        return true
    }

    public func listDirectory(relativePath: String = "", includeHidden: Bool = false) async -> [WorkspaceFileEntry] {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return [] }
        let session = transport.makePinnedSession(for: host)
        struct DirResp: Decodable { let entries: [WorkspaceFileEntry] }
        let projectId = activeProjectId ?? projects.first?.id ?? ""
        if let resp: DirResp = try? await api.rpc(
            method: "ListDirectory",
            body: [
                "projectId": projectId,
                "relativePath": relativePath,
                "includeHidden": includeHidden
            ],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            return resp.entries
        }
        return []
    }

    public func searchFiles(query: String) async -> [WorkspaceFileEntry] {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return [] }
        let session = transport.makePinnedSession(for: host)
        struct SearchResp: Decodable { let entries: [WorkspaceFileEntry] }
        let projectId = activeProjectId ?? projects.first?.id ?? ""
        if let resp: SearchResp = try? await api.rpc(
            method: "SearchFiles",
            body: ["projectId": projectId, "query": query],
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            return resp.entries
        }
        return []
    }

    public func readFilePreview(path: String) async throws -> FilePreviewPayload {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else {
            throw AgyAPIError.notConnected
        }
        let session = transport.makePinnedSession(for: host)
        let projectId = activeProjectId ?? projects.first?.id ?? ""
        var body: [String: Any] = ["projectId": projectId, "filePath": path]
        if let convId = activeConversationId {
            body["conversationId"] = convId
        }
        return try await api.rpc(
            method: "ReadFile",
            body: body,
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        )
    }

    private let chatImageCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 48
        return c
    }()

    /// Loads & caches a chat image attachment (from desktop `.user_uploaded/` or mobile `attachments/`)
    /// over the active authenticated transport (LAN SPKI / Tailscale / E2EE Relay).
    public func loadChatAttachmentImage(path: String) async -> UIImage? {
        let key = path as NSString
        if let cached = chatImageCache.object(forKey: key) {
            return cached
        }
        guard let (data, _) = try? await fetchRawFileData(path: path),
              let image = UIImage(data: data) else {
            return nil
        }
        chatImageCache.setObject(image, forKey: key)
        return image
    }

    /// Fetches raw file bytes + MIME type through the active Multipath transport (supports LAN SPKI & embedded TailscaleKit).
    /// Used by `LiveHTMLWebView`'s custom `WKURLSchemeHandler` so HTML pages load relative CSS/JS/images seamlessly.
    public func fetchRawFileData(path: String, projectId: String? = nil) async throws -> (Data, String) {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else {
            throw AgyAPIError.notConnected
        }
        let effectiveProject = projectId ?? activeProjectId ?? projects.first?.id ?? ""

        if transport.usingE2EERelay {
            // E2EE Relay mode falls back to encrypted ReadFile RPC
            let preview = try await readFilePreview(path: path)
            if let b64 = preview.base64Content, let data = Data(base64Encoded: b64) {
                return (data, preview.mimeType)
            }
            return (Data((preview.textContent ?? "").utf8), preview.mimeType)
        }

        var comps = URLComponents(url: baseURL.appendingPathComponent("v1/files/raw"), resolvingAgainstBaseURL: false)
        var items = [
            URLQueryItem(name: "projectId", value: effectiveProject),
            URLQueryItem(name: "path", value: path)
        ]
        if let convId = activeConversationId {
            items.append(URLQueryItem(name: "conversationId", value: convId))
        }
        comps?.queryItems = items
        guard let url = comps?.url else { throw AgyAPIError.notConnected }

        var req = URLRequest(url: url)
        req.setValue("Bearer \(host.authToken)", forHTTPHeaderField: "Authorization")
        let session = transport.makePinnedSession(for: host)
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw AgyAPIError.serverError("无法加载资源：\(path)")
        }
        let mime = http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
        return (data, mime)
    }

    // MARK: - Host Settings

    public func refreshHostSettings() async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        struct SettingsResp: Decodable { let settings: HostSettingsModel; let keepAwakeActive: Bool }
        if let resp: SettingsResp = try? await api.rpc(
            method: "GetHostSettings",
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            self.hostSettings = resp.settings
            self.keepAwakeActive = resp.keepAwakeActive
        }
    }

    public func saveHostSettings(forceKeepAwake: Bool? = nil) async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        let session = transport.makePinnedSession(for: host)
        guard let data = try? JSONEncoder().encode(hostSettings),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        var body: [String: Any] = ["settings": dict]
        if let forceKeepAwake { body["forceKeepAwake"] = forceKeepAwake }
        guard let bodyData = try? JSONSerialization.data(withJSONObject: body) else { return }
        struct SettingsResp: Decodable { let settings: HostSettingsModel; let keepAwakeActive: Bool }
        if let resp: SettingsResp = try? await api.rpcData(
            method: "UpdateHostSettings",
            bodyData: bodyData,
            host: host,
            baseURL: baseURL,
            usingRelay: transport.usingE2EERelay,
            session: session
        ) {
            self.hostSettings = resp.settings
            self.keepAwakeActive = resp.keepAwakeActive
        }
    }

    public func refreshAccountQuota(force: Bool = false) async {
        guard let host = activeHost, let baseURL = transport.activeBaseURL else { return }
        if isLoadingQuota { return }
        let elapsed = Date().timeIntervalSince(lastQuotaFetchAt)
        if !force && accountQuota != nil && elapsed < 45 { return }
        if force && accountQuota != nil && elapsed < 4 { return }

        isLoadingQuota = true
        defer { isLoadingQuota = false }

        let session = transport.makePinnedSession(for: host)
        struct QuotaResp: Decodable { let quota: AccountQuotaSummary? }
        do {
            let resp: QuotaResp = try await api.rpc(
                method: "GetAccountQuota",
                body: ["forceRefresh": force],
                host: host,
                baseURL: baseURL,
                usingRelay: transport.usingE2EERelay,
                session: session
            )
            lastQuotaFetchAt = Date()
            if let q = resp.quota, !q.groups.isEmpty {
                accountQuota = q
                quotaError = nil
            } else if accountQuota != nil {
                accountQuota?.stale = true
            } else {
                quotaError = "暂未获取账号配额"
            }
        } catch {
            if accountQuota != nil {
                accountQuota?.stale = true
            } else {
                quotaError = "配额读取失败"
            }
        }
    }

    // MARK: - Live Activities & Voice Input

    private func syncLiveActivityIfNeeded(force: Bool = false) {
        let now = ContinuousClock.now
        if !force && (now - lastLiveActivityUpdate) < .milliseconds(1200) {
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled,
              let conv = activeConversation,
              let host = activeHost else { return }
        lastLiveActivityUpdate = now

        let state = AgyLiveActivityAttributes.ContentState(
            status: pendingApproval != nil ? "approval" : (activeRunState.isActive ? "running" : "idle"),
            focusText: activeFocusText,
            activeToolName: turns.last?.toolCalls.last?.toolName,
            transportLabel: transport.status.rttMs.map { "\(transport.status.track.badgeTitle) \($0)ms" } ?? transport.status.track.badgeTitle,
            pendingApprovalCount: pendingApproval != nil ? 1 : 0,
            updatedAt: Date()
        )

        let existingId = liveActivity?.id
        if activeRunState.isActive || pendingApproval != nil {
            if let existingId {
                Task.detached {
                    if let target = Activity<AgyLiveActivityAttributes>.activities.first(where: { $0.id == existingId }) {
                        await target.update(ActivityContent(state: state, staleDate: nil))
                    }
                }
            } else {
                let attrs = AgyLiveActivityAttributes(
                    conversationId: conv.id,
                    projectName: activeProject?.name ?? "Workspace",
                    conversationTitle: conv.title,
                    hostName: host.hostName
                )
                liveActivity = try? Activity.request(
                    attributes: attrs,
                    content: ActivityContent(state: state, staleDate: nil)
                )
            }
        } else if let existingId {
            Task.detached {
                if let target = Activity<AgyLiveActivityAttributes>.activities.first(where: { $0.id == existingId }) {
                    await target.update(ActivityContent(state: state, staleDate: Date().addingTimeInterval(120)))
                }
            }
        }
    }

    public func toggleVoiceDictation() {
        if isRecordingVoice {
            stopVoiceDictation()
            return
        }
        SFSpeechRecognizer.requestAuthorization { [weak self] auth in
            Task { @MainActor [weak self] in
                guard let self, auth == .authorized else {
                    self?.bannerError = "请在系统设置中授权语音识别权限"
                    return
                }
                self.startVoiceDictation()
            }
        }
    }

    private func startVoiceDictation() {
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer()
        guard let recognizer, recognizer.isAvailable else { return }
        let engine = AVAudioEngine()
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        self.audioEngine = engine
        self.recognitionRequest = request

        let audioSession = AVAudioSession.sharedInstance()
        try? audioSession.setCategory(.record, mode: .measurement, options: .duckOthers)
        try? audioSession.setActive(true, options: .notifyOthersOnDeactivation)

        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }
        engine.prepare()
        do {
            try engine.start()
            isRecordingVoice = true
            AgyHaptics.mediumTap()
            recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if let result {
                        self.composerText = result.bestTranscription.formattedString
                    }
                    if error != nil || (result?.isFinal ?? false) {
                        self.stopVoiceDictation()
                    }
                }
            }
        } catch {
            stopVoiceDictation()
        }
    }

    public func stopVoiceDictation() {
        audioEngine?.stop()
        audioEngine?.inputNode.removeTap(onBus: 0)
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        audioEngine = nil
        recognitionRequest = nil
        recognitionTask = nil
        isRecordingVoice = false
    }
}
