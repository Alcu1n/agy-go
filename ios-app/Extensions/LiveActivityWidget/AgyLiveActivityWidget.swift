import ActivityKit
import WidgetKit
import SwiftUI

struct AgyLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgyLiveActivityAttributes.self) { context in
            // Lock Screen / Notification Banner Live Activity
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Circle()
                        .fill(statusColor(context.state.status))
                        .frame(width: 9, height: 9)
                    Text(context.attributes.projectName)
                        .font(.subheadline.weight(.semibold))
                    Text("· \(context.attributes.hostName)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Text(context.state.transportLabel)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                }

                Text(context.state.focusText)
                    .font(.subheadline)
                    .lineLimit(1)

                HStack {
                    if let tool = context.state.activeToolName {
                        Label(tool, systemImage: "terminal")
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if context.state.pendingApprovalCount > 0 {
                        Text("需要审批")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.black)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Color.yellow, in: Capsule())
                    }
                }
            }
            .padding(14)
            .widgetURL(URL(string: "agygo://conversation/\(context.attributes.conversationId)"))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(statusColor(context.state.status))
                            .frame(width: 8, height: 8)
                        Text(context.attributes.projectName)
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.state.transportLabel)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack {
                        Text(context.state.focusText)
                            .font(.caption)
                            .lineLimit(1)
                        Spacer()
                        if context.state.pendingApprovalCount > 0 {
                            Label("审批", systemImage: "exclamationmark.shield.fill")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.yellow)
                        }
                    }
                }
            } compactLeading: {
                Image(systemName: context.state.status == "approval" ? "exclamationmark.shield.fill" : "sparkles")
                    .foregroundStyle(statusColor(context.state.status))
            } compactTrailing: {
                Text(context.state.status == "approval" ? "审批" : "运行")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(statusColor(context.state.status))
            } minimal: {
                Image(systemName: "sparkles")
                    .foregroundStyle(statusColor(context.state.status))
            }
            .widgetURL(URL(string: "agygo://conversation/\(context.attributes.conversationId)"))
        }
    }

    private func statusColor(_ status: String) -> Color {
        switch status {
        case "approval": return .yellow
        case "error": return .red
        case "running": return Color(red: 0.42, green: 0.54, blue: 1.0)
        default: return .green
        }
    }
}

@main
struct AgyLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        AgyLiveActivityWidget()
    }
}
