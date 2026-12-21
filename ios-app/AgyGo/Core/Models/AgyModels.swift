import Foundation

public enum TransportTrack: String, Codable, Sendable, CaseIterable {
    case lanBonjour = "Wi-Fi"
    case tailscaleEmbedded = "Tailscale 内置"
    case tailscaleSystem = "Tailscale 官方"
    case e2eeRelay = "Relay"
    case offline = "未连接"

    public var badgeTitle: String { rawValue }

    public var shortBadge: String {
        switch self {
        case .lanBonjour: return "Wi-Fi"
        case .tailscaleEmbedded: return "Tailscale"
        case .tailscaleSystem: return "Tailscale"
        case .e2eeRelay: return "Relay"
        case .offline: return "离线"
        }
    }
}

public enum ConnectionModePreference: String, Codable, CaseIterable, Identifiable, Sendable {
    case auto = "auto"
    case wifiOnly = "wifi"
    case tailscaleOnly = "tailscale"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .auto: return "自动"
        case .wifiOnly: return "局域网 Wi-Fi"
        case .tailscaleOnly: return "Tailscale"
        }
    }
}

public enum TailscaleEngineMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case embedded = "embedded"
    case officialApp = "official"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .embedded: return "内置模式"
        case .officialApp: return "官方 App 模式"
        }
    }
}

public struct HostProfile: Identifiable, Codable, Hashable, Sendable {
    public var id: String { hostId }
    public let hostId: String
    public var hostName: String
    public var lanHost: String
    public var lanPort: Int
    public var tlsEnabled: Bool
    public var spkiSha256: String
    public var authToken: String
    public var hostX25519PubKey: String
    public var tailscaleHostname: String?
    public var relayUrl: String?
    public var relayChannelId: String?
    public var lastConnectedMs: Int64
}

public struct PairingQRPayload: Codable, Sendable {
    public let v: Int
    public let hostId: String
    public let hostName: String
    public let lanHost: String
    public let lanPort: Int
    public let tlsEnabled: Bool
    public let spkiSha256: String
    public let pairingSecret: String
    public let pairingCode: String?
    public let expiresAtMs: Int64?
    public let deepLink: String?
    public let tailscaleHostname: String?
    public let relayUrl: String?
    public let relayChannelId: String?
    public let hostX25519PubKey: String

    public init(
        v: Int = 1,
        hostId: String,
        hostName: String,
        lanHost: String,
        lanPort: Int,
        tlsEnabled: Bool,
        spkiSha256: String,
        pairingSecret: String,
        pairingCode: String? = nil,
        expiresAtMs: Int64? = nil,
        deepLink: String? = nil,
        tailscaleHostname: String? = nil,
        relayUrl: String? = nil,
        relayChannelId: String? = nil,
        hostX25519PubKey: String = ""
    ) {
        self.v = v
        self.hostId = hostId
        self.hostName = hostName
        self.lanHost = lanHost
        self.lanPort = lanPort
        self.tlsEnabled = tlsEnabled
        self.spkiSha256 = spkiSha256
        self.pairingSecret = pairingSecret
        self.pairingCode = pairingCode
        self.expiresAtMs = expiresAtMs
        self.deepLink = deepLink
        self.tailscaleHostname = tailscaleHostname
        self.relayUrl = relayUrl
        self.relayChannelId = relayChannelId
        self.hostX25519PubKey = hostX25519PubKey
    }
}

public enum PairingDeepLinkParser {
    /// Parses either a compact `agygo://pair?...` deep link or a legacy raw JSON pairing payload.
    public static func parse(_ raw: String) -> PairingQRPayload? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if trimmed.lowercased().hasPrefix("agygo://pair"),
           let url = URL(string: trimmed) {
            return parse(url: url)
        }

        if let data = trimmed.data(using: .utf8),
           let decoded = try? JSONDecoder().decode(PairingQRPayload.self, from: data) {
            return decoded
        }
        return nil
    }

    public static func parse(url: URL) -> PairingQRPayload? {
        guard url.scheme?.lowercased() == "agygo",
              url.host?.lowercased() == "pair",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems else {
            return nil
        }

        var map: [String: String] = [:]
        for item in items {
            if let value = item.value, !value.isEmpty {
                map[item.name] = value
            }
        }

        let lanHost = map["h"] ?? ""
        let tsHost = map["t"]
        let secret = map["s"] ?? ""
        let code = map["c"]
        guard (!lanHost.isEmpty || !(tsHost ?? "").isEmpty), (!secret.isEmpty || !(code ?? "").isEmpty) else {
            return nil
        }

        return PairingQRPayload(
            v: Int(map["v"] ?? "1") ?? 1,
            hostId: map["id"] ?? "",
            hostName: (map["n"] ?? "Mac").replacingOccurrences(of: "+", with: " "),
            lanHost: lanHost,
            lanPort: Int(map["p"] ?? "47831") ?? 47831,
            tlsEnabled: map["tls"] == "1",
            spkiSha256: map["pin"] ?? "",
            pairingSecret: secret,
            pairingCode: code,
            deepLink: url.absoluteString,
            tailscaleHostname: tsHost,
            relayUrl: map["r"],
            relayChannelId: map["rc"],
            hostX25519PubKey: map["pk"] ?? ""
        )
    }

    public static func looksLikePairingInput(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("agygo://pair?") { return true }
        if trimmed.hasPrefix("{") && trimmed.contains("pairingSecret") { return true }
        return false
    }
}

public enum RunState: String, Codable, Sendable {
    case idle = "RUN_STATE_IDLE"
    case running = "RUN_STATE_RUNNING"
    case waitingApproval = "RUN_STATE_WAITING_APPROVAL"
    case waitingAnswer = "RUN_STATE_WAITING_ANSWER"
    case cancelling = "RUN_STATE_CANCELLING"
    case error = "RUN_STATE_ERROR"

    public var isActive: Bool {
        self == .running || self == .waitingApproval || self == .waitingAnswer || self == .cancelling
    }

    public var displayText: String {
        switch self {
        case .idle: return "就绪"
        case .running: return "执行中"
        case .waitingApproval: return "待审批"
        case .waitingAnswer: return "待回答"
        case .cancelling: return "中止中"
        case .error: return "异常"
        }
    }
}

public enum RiskLevel: String, Codable, Sendable {
    case low = "RISK_LEVEL_LOW"
    case medium = "RISK_LEVEL_MEDIUM"
    case high = "RISK_LEVEL_HIGH"

    public var label: String {
        switch self {
        case .low: return "低风险"
        case .medium: return "中风险"
        case .high: return "高危操作"
        }
    }
}

public enum ApprovalDecision: String, Codable, Sendable {
    case approveOnce = "APPROVAL_DECISION_APPROVE_ONCE"
    case approveAlways = "APPROVAL_DECISION_APPROVE_ALWAYS"
    case deny = "APPROVAL_DECISION_DENY"
}

public struct ProjectItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let rootPath: String
    public let gitBranch: String
    public let dirtyFileCount: Int
    public let lastActiveMs: Int64
}

public struct ConversationItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let projectId: String
    public var title: String
    public var summary: String
    public var runState: RunState
    public var model: String
    public var effort: String
    public var pinned: Bool
    public var starred: Bool
    public var archived: Bool
    public var tags: [String]
    public var groupId: String
    public var latestSequence: UInt64
    public var createdAtMs: Int64
    public var updatedAtMs: Int64
    public var source: String
    public var desktopLocked: Bool?
    public var desktopRelayActive: Bool?
    public var focusText: String?
}

public struct WorkspaceSnapshotPayload: Codable, Sendable {
    public let timestampMs: Int64
    public let projects: [ProjectItem]
    public let conversations: [ConversationItem]
    public let activeDesktopConversationId: String?
    public let desktopRelayCount: Int?
}

public enum EventStreamFrame: Sendable {
    case event(AgentEventEnvelope)
    case streamReset(reason: String)
    case heartbeat
}

public enum WorkspaceStreamFrame: Sendable {
    case snapshot(WorkspaceSnapshotPayload)
    case heartbeat
}

public struct ContextReference: Identifiable, Codable, Hashable, Sendable {
    public var id: String { "\(kind):\(value)" }
    public let kind: String
    public let value: String
    public let displayLabel: String

    public init(kind: String, value: String, displayLabel: String) {
        self.kind = kind
        self.value = value
        self.displayLabel = displayLabel
    }
}

public struct ContextSearchItem: Identifiable, Codable, Hashable, Sendable {
    public var id: String { "\(kind):\(value)" }
    public let kind: String
    public let value: String
    public let title: String
    public let subtitle: String
}

public struct SlashCommandItem: Identifiable, Codable, Hashable, Sendable {
    public var id: String { command }
    public let command: String
    public let title: String
    public let description: String
    public let category: String
}

public struct ToolCallRecord: Identifiable, Codable, Hashable, Sendable {
    public var id: String { callId }
    public let callId: String
    public let toolName: String
    public let category: String
    public let summary: String
    public let argumentsJson: String
    public let outputPreview: String
    public let status: String
    public let durationMs: Int64
    public let exitCode: Int?
    public let stepIndex: Int?

    public init(
        callId: String,
        toolName: String,
        category: String,
        summary: String,
        argumentsJson: String,
        outputPreview: String,
        status: String,
        durationMs: Int64,
        exitCode: Int? = nil,
        stepIndex: Int? = nil
    ) {
        self.callId = callId
        self.toolName = toolName
        self.category = category
        self.summary = summary
        self.argumentsJson = argumentsJson
        self.outputPreview = outputPreview
        self.status = status
        self.durationMs = durationMs
        self.exitCode = exitCode
        self.stepIndex = stepIndex
    }
}

public struct StepChecklistItem: Identifiable, Codable, Hashable, Sendable {
    public var id: String { title }
    public let title: String
    public let status: String
}

public struct SyncNoticeItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let kind: String
    public let title: String
    public let message: String
    public let pendingPrompt: String?
    public let conversationId: String?
}

public struct ApprovalRequestItem: Identifiable, Codable, Hashable, Sendable {
    public var id: String { approvalId }
    public let approvalId: String
    public let toolName: String
    public let title: String
    public let commandOrTarget: String
    public let rationale: String
    public let riskLevel: RiskLevel
    public let requireBiometric: Bool
}

public struct QuestionOptionItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let recommended: Bool
}

public struct QuestionPromptItem: Identifiable, Codable, Hashable, Sendable {
    public var id: String { questionId }
    public let questionId: String
    public let prompt: String
    public let multiSelect: Bool
    public let options: [QuestionOptionItem]
}

public struct SubagentItem: Identifiable, Codable, Hashable, Sendable {
    public var id: String { agentId }
    public let agentId: String
    public let parentAgentId: String
    public let role: String
    public let status: String
    public let focus: String
    public let updatedAtMs: Int64
}

public struct ArtifactItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let path: String
    public let kind: String
    public let updatedAtMs: Int64
    public let requestsFeedback: Bool
}

public struct DiffFileSummary: Identifiable, Codable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let status: String
    public let insertions: Int
    public let deletions: Int
}

public struct WorkspaceDiffResponse: Codable, Sendable {
    public let branch: String
    public let files: [DiffFileSummary]
    public let totalInsertions: Int
    public let totalDeletions: Int
}

public struct FileDiffResponse: Codable, Sendable {
    public let filePath: String
    public let language: String
    public let unifiedDiff: String
}

public struct TerminalSessionItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let projectId: String
    public let title: String
    public let cwd: String
    public let running: Bool
    public let cols: Int
    public let rows: Int
}

public struct TerminalChunkItem: Codable, Sendable {
    public let terminalId: String
    public let seq: UInt64
    public let dataBase64: String
    public let text: String
    public let exited: Bool
    public let exitCode: Int?
}

public enum DesktopPluginIconStyle: String, CaseIterable, Identifiable, Codable, Sendable {
    case color
    case monochrome
    case dark
    case indigo
    case minimal

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .color: return "彩色"
        case .monochrome: return "黑白"
        case .dark: return "暗夜"
        case .indigo: return "靛蓝"
        case .minimal: return "无底"
        }
    }

    public var subtitle: String {
        switch self {
        case .color: return "陶瓷白底 · 柔彩微 3D"
        case .monochrome: return "深炭黑底 · 银白浮雕"
        case .dark: return "午夜曜石 · 发光柔彩"
        case .indigo: return "冰白底 · 电光蓝玻璃"
        case .minimal: return "透明无框 · 悬浮拱翼"
        }
    }

    public init(rawStyle: String) {
        self = DesktopPluginIconStyle(rawValue: rawStyle.lowercased()) ?? .color
    }
}

public struct HostSettingsModel: Codable, Equatable, Sendable {
    public var toolExecutionPolicy: String
    public var terminalSandboxEnabled: Bool
    public var nonWorkspaceFileAccess: String
    public var internetAccessPolicy: String
    public var keepAwakeOnActiveRun: Bool
    public var commandAllowlist: [String]
    public var commandDenylist: [String]
    public var defaultModel: String
    public var defaultEffort: String
    public var desktopPluginIconStyle: String

    public init(
        toolExecutionPolicy: String,
        terminalSandboxEnabled: Bool,
        nonWorkspaceFileAccess: String,
        internetAccessPolicy: String,
        keepAwakeOnActiveRun: Bool,
        commandAllowlist: [String],
        commandDenylist: [String],
        defaultModel: String,
        defaultEffort: String,
        desktopPluginIconStyle: String = DesktopPluginIconStyle.color.rawValue
    ) {
        self.toolExecutionPolicy = toolExecutionPolicy
        self.terminalSandboxEnabled = terminalSandboxEnabled
        self.nonWorkspaceFileAccess = nonWorkspaceFileAccess
        self.internetAccessPolicy = internetAccessPolicy
        self.keepAwakeOnActiveRun = keepAwakeOnActiveRun
        self.commandAllowlist = commandAllowlist
        self.commandDenylist = commandDenylist
        self.defaultModel = defaultModel
        self.defaultEffort = defaultEffort
        self.desktopPluginIconStyle = desktopPluginIconStyle
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let def = HostSettingsModel.default
        self.toolExecutionPolicy = try c.decodeIfPresent(String.self, forKey: .toolExecutionPolicy) ?? def.toolExecutionPolicy
        self.terminalSandboxEnabled = try c.decodeIfPresent(Bool.self, forKey: .terminalSandboxEnabled) ?? def.terminalSandboxEnabled
        self.nonWorkspaceFileAccess = try c.decodeIfPresent(String.self, forKey: .nonWorkspaceFileAccess) ?? def.nonWorkspaceFileAccess
        self.internetAccessPolicy = try c.decodeIfPresent(String.self, forKey: .internetAccessPolicy) ?? def.internetAccessPolicy
        self.keepAwakeOnActiveRun = try c.decodeIfPresent(Bool.self, forKey: .keepAwakeOnActiveRun) ?? def.keepAwakeOnActiveRun
        self.commandAllowlist = try c.decodeIfPresent([String].self, forKey: .commandAllowlist) ?? def.commandAllowlist
        self.commandDenylist = try c.decodeIfPresent([String].self, forKey: .commandDenylist) ?? def.commandDenylist
        self.defaultModel = try c.decodeIfPresent(String.self, forKey: .defaultModel) ?? def.defaultModel
        self.defaultEffort = try c.decodeIfPresent(String.self, forKey: .defaultEffort) ?? def.defaultEffort
        self.desktopPluginIconStyle = try c.decodeIfPresent(String.self, forKey: .desktopPluginIconStyle) ?? def.desktopPluginIconStyle
    }

    public static let `default` = HostSettingsModel(
        toolExecutionPolicy: "request-review",
        terminalSandboxEnabled: true,
        nonWorkspaceFileAccess: "ask",
        internetAccessPolicy: "ask",
        keepAwakeOnActiveRun: true,
        commandAllowlist: ["git status", "git diff", "swift test"],
        commandDenylist: ["rm -rf /"],
        defaultModel: "Gemini 4 Neon",
        defaultEffort: "high",
        desktopPluginIconStyle: DesktopPluginIconStyle.color.rawValue
    )
}

public struct PairedDeviceSummary: Identifiable, Codable, Hashable, Sendable {
    public var id: String { clientId }
    public let clientId: String
    public let clientName: String
    public let pairedAtMs: Int64
    public let lastSeenMs: Int64
}

public struct HandshakeResponseModel: Codable, Sendable {
    public let hostId: String
    public let hostName: String
    public let protocolVersion: String
    public let agyVersion: String
    public let spkiSha256: String
    public let keepAwakeEnabled: Bool
    public let tailscaleHostname: String
    public let relayChannelId: String
    public let availableModels: [String]
    public let capabilities: [String]
    public let slashCommands: [SlashCommandItem]?
    public let pairedDevices: [PairedDeviceSummary]?
}

public struct AgentEventEnvelope: Identifiable, Codable, Sendable {
    public var id: UInt64 { sequence }
    public let sequence: UInt64
    public let timestampMs: Int64
    public let conversationId: String
    public let turnId: String
    public let payload: AgentEventPayload
}

public struct MessageAttachment: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let fileName: String
    public let mimeType: String
    public let path: String?

    public init(id: String, fileName: String, mimeType: String, path: String? = nil) {
        self.id = id
        self.fileName = fileName
        self.mimeType = mimeType
        self.path = path
    }
}

public struct PendingImageAttachment: Identifiable, Codable, Equatable, Sendable {
    public let id: String
    public let fileName: String
    public let mimeType: String
    public let dataBase64: String

    public init(id: String = UUID().uuidString.lowercased(), fileName: String, mimeType: String, dataBase64: String) {
        self.id = id
        self.fileName = fileName
        self.mimeType = mimeType
        self.dataBase64 = dataBase64
    }

    public var rawData: Data? {
        Data(base64Encoded: dataBase64)
    }
}

public enum AgentEventPayload: Codable, Sendable {
    case userMessage(clientMsgId: String, text: String, references: [ContextReference], attachments: [MessageAttachment] = [])
    case thinkingDelta(delta: String, completed: Bool)
    case textDelta(delta: String, completed: Bool)
    case toolCall(ToolCallRecord)
    case stepsUpdated([StepChecklistItem])
    case syncNotice(kind: String, title: String, message: String, pendingPrompt: String?, conversationId: String?)
    case approvalRequest(ApprovalRequestItem)
    case approvalResolved(approvalId: String, decision: ApprovalDecision, reason: String)
    case questionPrompt(QuestionPromptItem)
    case questionAnswered(questionId: String, selectedOptionIds: [String], customText: String)
    case subagentState(SubagentItem)
    case artifactUpdated(ArtifactItem)
    case diffSummary(projectId: String, filesChanged: Int, insertions: Int, deletions: Int)
    case runStateChanged(state: RunState, focus: String, errorMessage: String?)
    case unknown

    private enum CodingKeys: String, CodingKey {
        case type, clientMsgId, text, references, attachments, delta, completed, toolCall, approval
        case approvalId, decision, reason, question, questionId, selectedOptionIds, customText
        case subagent, artifact, projectId, filesChanged, insertions, deletions, state, focus, errorMessage
        case steps, kind, title, message, pendingPrompt, conversationId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "userMessage":
            self = .userMessage(
                clientMsgId: try c.decodeIfPresent(String.self, forKey: .clientMsgId) ?? "",
                text: try c.decodeIfPresent(String.self, forKey: .text) ?? "",
                references: try c.decodeIfPresent([ContextReference].self, forKey: .references) ?? [],
                attachments: try c.decodeIfPresent([MessageAttachment].self, forKey: .attachments) ?? []
            )
        case "thinkingDelta":
            self = .thinkingDelta(
                delta: try c.decodeIfPresent(String.self, forKey: .delta) ?? "",
                completed: try c.decodeIfPresent(Bool.self, forKey: .completed) ?? false
            )
        case "textDelta":
            self = .textDelta(
                delta: try c.decodeIfPresent(String.self, forKey: .delta) ?? "",
                completed: try c.decodeIfPresent(Bool.self, forKey: .completed) ?? false
            )
        case "toolCall":
            self = .toolCall(try c.decode(ToolCallRecord.self, forKey: .toolCall))
        case "stepsUpdated":
            self = .stepsUpdated(try c.decodeIfPresent([StepChecklistItem].self, forKey: .steps) ?? [])
        case "syncNotice":
            self = .syncNotice(
                kind: try c.decodeIfPresent(String.self, forKey: .kind) ?? "info",
                title: try c.decodeIfPresent(String.self, forKey: .title) ?? "",
                message: try c.decodeIfPresent(String.self, forKey: .message) ?? "",
                pendingPrompt: try c.decodeIfPresent(String.self, forKey: .pendingPrompt),
                conversationId: try c.decodeIfPresent(String.self, forKey: .conversationId)
            )
        case "approvalRequest":
            self = .approvalRequest(try c.decode(ApprovalRequestItem.self, forKey: .approval))
        case "approvalResolved":
            self = .approvalResolved(
                approvalId: try c.decode(String.self, forKey: .approvalId),
                decision: try c.decode(ApprovalDecision.self, forKey: .decision),
                reason: try c.decodeIfPresent(String.self, forKey: .reason) ?? ""
            )
        case "questionPrompt":
            self = .questionPrompt(try c.decode(QuestionPromptItem.self, forKey: .question))
        case "questionAnswered":
            self = .questionAnswered(
                questionId: try c.decode(String.self, forKey: .questionId),
                selectedOptionIds: try c.decodeIfPresent([String].self, forKey: .selectedOptionIds) ?? [],
                customText: try c.decodeIfPresent(String.self, forKey: .customText) ?? ""
            )
        case "subagentState":
            self = .subagentState(try c.decode(SubagentItem.self, forKey: .subagent))
        case "artifactUpdated":
            self = .artifactUpdated(try c.decode(ArtifactItem.self, forKey: .artifact))
        case "diffSummary":
            self = .diffSummary(
                projectId: try c.decodeIfPresent(String.self, forKey: .projectId) ?? "",
                filesChanged: try c.decodeIfPresent(Int.self, forKey: .filesChanged) ?? 0,
                insertions: try c.decodeIfPresent(Int.self, forKey: .insertions) ?? 0,
                deletions: try c.decodeIfPresent(Int.self, forKey: .deletions) ?? 0
            )
        case "runStateChanged":
            self = .runStateChanged(
                state: try c.decode(RunState.self, forKey: .state),
                focus: try c.decodeIfPresent(String.self, forKey: .focus) ?? "",
                errorMessage: try c.decodeIfPresent(String.self, forKey: .errorMessage)
            )
        default:
            self = .unknown
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .userMessage(clientMsgId, text, references, attachments):
            try c.encode("userMessage", forKey: .type)
            try c.encode(clientMsgId, forKey: .clientMsgId)
            try c.encode(text, forKey: .text)
            try c.encode(references, forKey: .references)
            if !attachments.isEmpty {
                try c.encode(attachments, forKey: .attachments)
            }
        case let .thinkingDelta(delta, completed):
            try c.encode("thinkingDelta", forKey: .type)
            try c.encode(delta, forKey: .delta)
            try c.encode(completed, forKey: .completed)
        case let .textDelta(delta, completed):
            try c.encode("textDelta", forKey: .type)
            try c.encode(delta, forKey: .delta)
            try c.encode(completed, forKey: .completed)
        case let .toolCall(record):
            try c.encode("toolCall", forKey: .type)
            try c.encode(record, forKey: .toolCall)
        case let .stepsUpdated(steps):
            try c.encode("stepsUpdated", forKey: .type)
            try c.encode(steps, forKey: .steps)
        case let .syncNotice(kind, title, message, pendingPrompt, conversationId):
            try c.encode("syncNotice", forKey: .type)
            try c.encode(kind, forKey: .kind)
            try c.encode(title, forKey: .title)
            try c.encode(message, forKey: .message)
            try c.encodeIfPresent(pendingPrompt, forKey: .pendingPrompt)
            try c.encodeIfPresent(conversationId, forKey: .conversationId)
        case let .approvalRequest(req):
            try c.encode("approvalRequest", forKey: .type)
            try c.encode(req, forKey: .approval)
        case let .approvalResolved(approvalId, decision, reason):
            try c.encode("approvalResolved", forKey: .type)
            try c.encode(approvalId, forKey: .approvalId)
            try c.encode(decision, forKey: .decision)
            try c.encode(reason, forKey: .reason)
        case let .questionPrompt(q):
            try c.encode("questionPrompt", forKey: .type)
            try c.encode(q, forKey: .question)
        case let .questionAnswered(qId, ids, text):
            try c.encode("questionAnswered", forKey: .type)
            try c.encode(qId, forKey: .questionId)
            try c.encode(ids, forKey: .selectedOptionIds)
            try c.encode(text, forKey: .customText)
        case let .subagentState(sub):
            try c.encode("subagentState", forKey: .type)
            try c.encode(sub, forKey: .subagent)
        case let .artifactUpdated(art):
            try c.encode("artifactUpdated", forKey: .type)
            try c.encode(art, forKey: .artifact)
        case let .diffSummary(projectId, filesChanged, insertions, deletions):
            try c.encode("diffSummary", forKey: .type)
            try c.encode(projectId, forKey: .projectId)
            try c.encode(filesChanged, forKey: .filesChanged)
            try c.encode(insertions, forKey: .insertions)
            try c.encode(deletions, forKey: .deletions)
        case let .runStateChanged(state, focus, err):
            try c.encode("runStateChanged", forKey: .type)
            try c.encode(state, forKey: .state)
            try c.encode(focus, forKey: .focus)
            try c.encodeIfPresent(err, forKey: .errorMessage)
        case .unknown:
            try c.encode("unknown", forKey: .type)
        }
    }
}

/// Chronological segment inside an assistant turn — faithfully mirrors Desktop Antigravity's
/// interleaved timeline (thinking -> tool batch -> prose -> checklist -> tool batch -> final answer).
public enum AssistantSegment: Identifiable, Equatable, Sendable {
    case thinking(id: String, turnKey: String, text: String, completed: Bool)
    case toolGroup(id: String, turnKey: String, tools: [ToolCallRecord])
    case markdown(id: String, turnKey: String, text: String, completed: Bool)
    case steps(id: String, items: [StepChecklistItem])
    case notice(id: String, notice: SyncNoticeItem)

    public var id: String {
        switch self {
        case let .thinking(id, _, _, _): return id
        case let .toolGroup(id, _, _): return id
        case let .markdown(id, _, _, _): return id
        case let .steps(id, _): return id
        case let .notice(id, _): return id
        }
    }
}

/// View-ready aggregated turn representation built incrementally from Append-only Event Logs.
/// Carries a monotonic `revision` counter so SwiftUI `Equatable` diffs skip unchanged historical turns in O(1).
public struct ChatTurn: Identifiable, Equatable, Sendable {
    public let id: String
    public var role: Role
    public var userText: String = "" {
        didSet {
            if oldValue != userText {
                userLineCount = Self.countLines(in: userText)
                revision &+= 1
            }
        }
    }
    public private(set) var userLineCount: Int = 1
    public var references: [ContextReference] = [] {
        didSet { revision &+= 1 }
    }
    public var attachments: [MessageAttachment] = [] {
        didSet { revision &+= 1 }
    }
    public var localPreviewImages: [PendingImageAttachment] = [] {
        didSet { revision &+= 1 }
    }
    /// Chronological ordered blocks matching Desktop Antigravity's exact flow.
    public var segments: [AssistantSegment] = [] {
        didSet { revision &+= 1 }
    }
    public var thinkingText: String = "" {
        didSet { revision &+= 1 }
    }
    public var thinkingCompleted: Bool = false {
        didSet { if oldValue != thinkingCompleted { revision &+= 1 } }
    }
    public var toolCalls: [ToolCallRecord] = [] {
        didSet { revision &+= 1 }
    }
    public var assistantMarkdown: String = "" {
        didSet { revision &+= 1 }
    }
    public var assistantCompleted: Bool = false {
        didSet { if oldValue != assistantCompleted { revision &+= 1 } }
    }
    public var timestampMs: Int64
    public var isPendingOutbox: Bool = false {
        didSet { if oldValue != isPendingOutbox { revision &+= 1 } }
    }
    public var revision: UInt64 = 0

    public init(id: String, role: Role, timestampMs: Int64) {
        self.id = id
        self.role = role
        self.timestampMs = timestampMs
    }

    public var isLongUserMessage: Bool {
        userText.utf8.count > 260 || userLineCount > 6
    }

    public static func == (lhs: ChatTurn, rhs: ChatTurn) -> Bool {
        lhs.id == rhs.id && lhs.revision == rhs.revision && lhs.role == rhs.role
    }

    private static func countLines(in text: String) -> Int {
        guard !text.isEmpty else { return 1 }
        var lines = 1
        for b in text.utf8 where b == 10 {
            lines += 1
        }
        return lines
    }

    public enum Role: String, Equatable, Sendable {
        case user
        case assistant
    }
}

public struct OutboxDraft: Identifiable, Codable, Sendable {
    public var id: String { clientMsgId }
    public let clientMsgId: String
    public let conversationId: String
    public let text: String
    public let references: [ContextReference]
    public let attachments: [PendingImageAttachment]
    public let createdAtMs: Int64

    public init(
        clientMsgId: String,
        conversationId: String,
        text: String,
        references: [ContextReference],
        attachments: [PendingImageAttachment] = [],
        createdAtMs: Int64
    ) {
        self.clientMsgId = clientMsgId
        self.conversationId = conversationId
        self.text = text
        self.references = references
        self.attachments = attachments
        self.createdAtMs = createdAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case clientMsgId, conversationId, text, references, attachments, createdAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        clientMsgId = try c.decode(String.self, forKey: .clientMsgId)
        conversationId = try c.decode(String.self, forKey: .conversationId)
        text = try c.decode(String.self, forKey: .text)
        references = try c.decodeIfPresent([ContextReference].self, forKey: .references) ?? []
        attachments = try c.decodeIfPresent([PendingImageAttachment].self, forKey: .attachments) ?? []
        createdAtMs = try c.decode(Int64.self, forKey: .createdAtMs)
    }
}

// MARK: - Workspace File Browser & Universal Preview Models

public enum FilePreviewCategory: String, Codable, Hashable, Sendable {
    case code
    case markdown
    case image
    case html
    case svg
    case pdf
    case binary
}

public struct WorkspaceFileEntry: Identifiable, Codable, Hashable, Sendable {
    public var id: String { relativePath }
    public let name: String
    public let relativePath: String
    public let absolutePath: String
    public let isDirectory: Bool
    public let sizeBytes: Int64
    public let modifiedAtMs: Int64
    public let `extension`: String
    public let language: String
    public let category: FilePreviewCategory
    public let gitStatus: String?

    public var formattedSize: String {
        if isDirectory { return "" }
        if sizeBytes < 1024 { return "\(sizeBytes) B" }
        let kb = Double(sizeBytes) / 1024.0
        if kb < 1024 { return String(format: "%.1f KB", kb) }
        return String(format: "%.1f MB", kb / 1024.0)
    }
}

public struct FilePreviewPayload: Codable, Sendable {
    public let fileName: String
    public let relativePath: String
    public let absolutePath: String
    public let projectId: String
    public let mimeType: String
    public let language: String
    public let category: FilePreviewCategory
    public let sizeBytes: Int64
    public let lineCount: Int
    public let truncated: Bool
    public let textContent: String?
    public let base64Content: String?
}

public struct FilePreviewRequest: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let path: String
    public let displayTitle: String?
    public let highlightStartLine: Int?
    public let highlightEndLine: Int?

    public init(
        id: UUID = UUID(),
        path: String,
        displayTitle: String? = nil,
        highlightStartLine: Int? = nil,
        highlightEndLine: Int? = nil
    ) {
        self.id = id
        self.path = path
        self.displayTitle = displayTitle
        self.highlightStartLine = highlightStartLine
        self.highlightEndLine = highlightEndLine
    }

    public static func from(url: URL) -> FilePreviewRequest? {
        if url.scheme == "file" {
            let path = url.path
            guard !path.isEmpty else { return nil }
            let (startLine, endLine) = parseLineFragment(url.fragment)
            return FilePreviewRequest(
                path: path,
                displayTitle: URL(fileURLWithPath: path).lastPathComponent,
                highlightStartLine: startLine,
                highlightEndLine: endLine
            )
        }
        if url.scheme == "agyfile" {
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            guard let rawPath = comps?.queryItems?.first(where: { $0.name == "path" })?.value,
                  !rawPath.isEmpty else {
                return nil
            }
            let (startLine, endLine) = parseLineFragment(comps?.queryItems?.first(where: { $0.name == "lines" })?.value ?? url.fragment)
            let cleaned = stripLineAnchor(from: rawPath)
            let (inlineStart, inlineEnd) = parseLineSuffix(from: rawPath)
            return FilePreviewRequest(
                path: cleaned,
                displayTitle: URL(fileURLWithPath: cleaned).lastPathComponent,
                highlightStartLine: startLine ?? inlineStart,
                highlightEndLine: endLine ?? inlineEnd
            )
        }
        return nil
    }

    private static func parseLineFragment(_ fragment: String?) -> (Int?, Int?) {
        guard let fragment, !fragment.isEmpty else { return (nil, nil) }
        let cleaned = fragment.uppercased().replacingOccurrences(of: "L", with: "")
        let parts = cleaned.split(separator: "-")
        if parts.count == 2, let s = Int(parts[0]), let e = Int(parts[1]) {
            return (min(s, e), max(s, e))
        }
        if let s = Int(cleaned) {
            return (s, s)
        }
        return (nil, nil)
    }

    private static func parseLineSuffix(from raw: String) -> (Int?, Int?) {
        guard let hashIdx = raw.lastIndex(of: "#") else { return (nil, nil) }
        let frag = String(raw[raw.index(after: hashIdx)...])
        return parseLineFragment(frag)
    }

    private static func stripLineAnchor(from raw: String) -> String {
        if let hashIdx = raw.lastIndex(of: "#") {
            return String(raw[..<hashIdx])
        }
        return raw
    }
}

// MARK: - Account Quota Models

public struct QuotaBucketItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let description: String?
    public let window: String
    public let remainingFraction: Double
    public let resetTime: String?

    public init(
        id: String,
        name: String,
        description: String? = nil,
        window: String,
        remainingFraction: Double,
        resetTime: String? = nil
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.window = window
        self.remainingFraction = max(0, min(1, remainingFraction))
        self.resetTime = resetTime
    }

    public var clampedFraction: Double {
        max(0, min(1, remainingFraction))
    }

    public var remainingPercent: Int {
        Int((clampedFraction * 100.0).rounded())
    }

    public var isWeekly: Bool {
        window.lowercased() == "weekly" || id.lowercased().contains("week")
    }

    public var isFiveHour: Bool {
        window.lowercased() == "5h" || id.lowercased().contains("5h")
    }

    public var resetDate: Date? {
        guard let resetTime, !resetTime.isEmpty else { return nil }
        let isoFrac = ISO8601DateFormatter()
        isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = isoFrac.date(from: resetTime) { return d }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]
        return iso.date(from: resetTime)
    }

    public func compactResetLabel(now: Date = Date()) -> String {
        guard let date = resetDate else {
            return remainingPercent >= 100 ? "已满额" : "滚动重置"
        }
        let sec = Int(date.timeIntervalSince(now))
        if sec <= 60 { return "即将重置" }
        let days = sec / 86_400
        let hours = (sec % 86_400) / 3_600
        let mins = (sec % 3_600) / 60
        if days > 0 {
            return hours > 0 ? "\(days)d \(hours)h" : "\(days)d"
        }
        if hours > 0 {
            return mins > 0 ? "\(hours)h \(mins)m" : "\(hours)h"
        }
        return "\(max(1, mins))m"
    }

    public func localizedResetTimestamp() -> String? {
        guard let date = resetDate else { return nil }
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "zh_CN")
        fmt.dateFormat = "MM月dd日 HH:mm"
        return fmt.string(from: date)
    }
}

public struct QuotaGroupItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let description: String?
    public let buckets: [QuotaBucketItem]

    public var shortTitle: String {
        let lower = name.lowercased()
        if lower.contains("gemini") { return "Gemini" }
        if lower.contains("claude") || lower.contains("gpt") { return "Claude/GPT" }
        return name
    }

    public var cleanDescription: String? {
        guard let description, !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let trimmed = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefixes = ["Models within this group: ", "Models in this group: "]
        for prefix in prefixes {
            if trimmed.lowercased().hasPrefix(prefix.lowercased()) {
                return String(trimmed.dropFirst(prefix.count))
            }
        }
        return trimmed
    }

    public var weeklyBucket: QuotaBucketItem? {
        buckets.first(where: \.isWeekly)
    }

    public var fiveHourBucket: QuotaBucketItem? {
        buckets.first(where: \.isFiveHour)
    }

    public func matches(modelName: String) -> Bool {
        let m = modelName.lowercased()
        let g = name.lowercased()
        if m.contains("claude") || m.contains("gpt") || m.contains("sonnet") || m.contains("opus") {
            return id == "third_party" || g.contains("claude") || g.contains("gpt")
        }
        if m.contains("gemini") || m.contains("orchestrator") {
            return id == "gemini" || g.contains("gemini")
        }
        return false
    }
}

public struct AccountQuotaSummary: Codable, Hashable, Sendable {
    public let planName: String?
    public let accountName: String?
    public let maskedEmail: String?
    public let description: String?
    public let source: String
    public let fetchedAtMs: Int64
    public var stale: Bool
    public let groups: [QuotaGroupItem]

    public var sourceBadgeTitle: String {
        switch source {
        case "desktop_ls": return "桌面实时"
        case "agy_cli": return "CLI 查询"
        case "demo": return "演示数据"
        default: return "宿主机"
        }
    }

    public func preferredGroup(selectedId: String?, activeModel: String) -> QuotaGroupItem? {
        if let selectedId, let matched = groups.first(where: { $0.id == selectedId }) {
            return matched
        }
        if let matchedModel = groups.first(where: { $0.matches(modelName: activeModel) }) {
            return matchedModel
        }
        return groups.first
    }
}
