import Foundation
import ActivityKit

public struct AgyLiveActivityAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var status: String          // "running" | "approval" | "idle" | "error"
        public var focusText: String       // e.g. "Running swift test · 3/5"
        public var activeToolName: String? // e.g. "run_command"
        public var transportLabel: String  // e.g. "LAN 3ms" | "Tailscale"
        public var pendingApprovalCount: Int
        public var updatedAt: Date

        public init(
            status: String,
            focusText: String,
            activeToolName: String? = nil,
            transportLabel: String = "LAN",
            pendingApprovalCount: Int = 0,
            updatedAt: Date = Date()
        ) {
            self.status = status
            self.focusText = focusText
            self.activeToolName = activeToolName
            self.transportLabel = transportLabel
            self.pendingApprovalCount = pendingApprovalCount
            self.updatedAt = updatedAt
        }
    }

    public var conversationId: String
    public var projectName: String
    public var conversationTitle: String
    public var hostName: String

    public init(conversationId: String, projectName: String, conversationTitle: String, hostName: String) {
        self.conversationId = conversationId
        self.projectName = projectName
        self.conversationTitle = conversationTitle
        self.hostName = hostName
    }
}
