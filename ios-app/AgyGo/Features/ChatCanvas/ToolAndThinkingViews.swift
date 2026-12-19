import SwiftUI
import UIKit

/// Ultra-clean single-row collapsed disclosure for legacy turns that do not carry chronological `segments`.
public struct ExecutionProcessDisclosureBar: View, Equatable {
    public let thinkingText: String
    public let thinkingCompleted: Bool
    public let tools: [ToolCallRecord]
    public let isRunning: Bool
    public var onOpenFile: ((String) -> Void)? = nil

    @State private var isExpanded = false

    nonisolated public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.isRunning == rhs.isRunning
            && lhs.thinkingCompleted == rhs.thinkingCompleted
            && lhs.thinkingText.utf8.count == rhs.thinkingText.utf8.count
            && lhs.tools.count == rhs.tools.count
            && lhs.tools == rhs.tools
            && lhs.thinkingText == rhs.thinkingText
    }

    private var hasThinkingContent: Bool {
        thinkingText.contains { !$0.isWhitespace && !$0.isNewline }
    }

    private var hasProcessContent: Bool {
        hasThinkingContent || !tools.isEmpty
    }

    private var summaryTitle: String {
        let hasThinking = hasThinkingContent
        let toolCount = tools.count

        if isRunning {
            if let activeTool = tools.last(where: { $0.status == "running" }) ?? tools.last {
                return "正在执行 · \(activeTool.toolName) (\(toolCount) 步)"
            }
            return hasThinking ? "正在深度思考..." : "正在处理..."
        }

        if hasThinking && toolCount > 0 {
            return "已完成推理与 \(toolCount) 步操作"
        } else if toolCount > 0 {
            return "已执行 \(toolCount) 步工作区操作"
        } else {
            return "已完成深度推理"
        }
    }

    private var hasAnyFailure: Bool {
        tools.contains { $0.status == "failed" || $0.status == "rejected" }
    }

    public var body: some View {
        if hasProcessContent {
            VStack(alignment: .leading, spacing: 8) {
                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                        isExpanded.toggle()
                    }
                    AgyHaptics.lightTap()
                } label: {
                    HStack(spacing: 7) {
                        if isRunning {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(AgyTheme.accent)
                        } else if hasAnyFailure {
                            Image(systemName: "exclamationmark.circle.fill")
                                .font(.system(size: 11.5))
                                .foregroundStyle(AgyTheme.warning)
                        } else {
                            Image(systemName: "sparkles")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(AgyTheme.subtleText)
                        }

                        Text(summaryTitle)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(isRunning ? Color.primary.opacity(0.88) : AgyTheme.subtleText)
                            .lineLimit(1)

                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(AgyTheme.subtleText.opacity(0.75))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        AgyTheme.surface.opacity(isExpanded ? 0.95 : 0.65),
                        in: Capsule()
                    )
                    .overlay(
                        Capsule()
                            .strokeBorder(AgyTheme.hairline.opacity(0.85), lineWidth: 0.75)
                    )
                }
                .buttonStyle(.plain)

                if isExpanded {
                    VStack(alignment: .leading, spacing: 8) {
                        if hasThinkingContent {
                            ThinkingDisclosureView(text: thinkingText, isCompleted: thinkingCompleted)
                        }
                        if !tools.isEmpty {
                            ToolTimelineView(tools: tools, onOpenFile: onOpenFile)
                        }
                    }
                    .padding(.top, 2)
                    .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }
        }
    }
}

/// Chronological inline thinking disclosure aligned with Desktop Antigravity's restrained collapsible thought block.
public struct ThinkingDisclosureView: View, Equatable {
    public let text: String
    public let isCompleted: Bool
    @State private var isExpanded = false

    nonisolated public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.isCompleted == rhs.isCompleted
            && lhs.text.utf8.count == rhs.text.utf8.count
            && lhs.text == rhs.text
    }

    public var body: some View {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            VStack(alignment: .leading, spacing: 7) {
                Button {
                    withAnimation(.spring(response: 0.26, dampingFraction: 0.86)) {
                        isExpanded.toggle()
                    }
                    AgyHaptics.lightTap()
                } label: {
                    HStack(spacing: 7) {
                        if isCompleted {
                            Image(systemName: "sparkles")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(AgyTheme.subtleText)
                        } else {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(AgyTheme.accent)
                        }

                        Text(isCompleted ? "思考过程" : "正在思考...")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(isCompleted ? AgyTheme.subtleText : Color.primary.opacity(0.88))

                        if !isExpanded {
                            Text(summarySnippet(trimmed))
                                .font(.system(size: 12))
                                .foregroundStyle(AgyTheme.subtleText.opacity(0.74))
                                .lineLimit(1)
                        }

                        Spacer(minLength: 4)

                        Image(systemName: isExpanded ? "chevron.up" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(AgyTheme.subtleText.opacity(0.65))
                    }
                    .padding(.horizontal, 4)
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if isExpanded {
                    Text(trimmed)
                        .font(.system(size: 13))
                        .lineSpacing(4)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(AgyTheme.codeBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(AgyTheme.hairline, lineWidth: 0.9)
                        )
                        .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }
        }
    }

    private func summarySnippet(_ raw: String) -> String {
        raw.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
    }
}

/// Desktop-aligned chronological tool batch view:
/// - Automatically collapses quiet batches of succeeded read/search calls while keeping edits, commands,
///   and running/failed tools immediately legible.
/// - Displays real duration, exit codes, clickable file previews, and expandable real tool output.
public struct ToolTimelineView: View, Equatable {
    public let tools: [ToolCallRecord]
    public var onOpenFile: ((String) -> Void)? = nil
    @State private var expandedCallIds: Set<String> = []
    @State private var expandAllReadOnly = false
    @State private var copiedCallId: String?

    nonisolated public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.tools == rhs.tools
    }

    public var body: some View {
        let allReadSucceeded = tools.filter { ($0.category == "read" || $0.category == "search") && $0.status == "succeeded" }
        let shouldCollapseReadBatch = allReadSucceeded.count >= 2 && !expandAllReadOnly && allReadSucceeded.count == tools.count

        VStack(alignment: .leading, spacing: 6) {
            if shouldCollapseReadBatch {
                Button {
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.86)) {
                        expandAllReadOnly = true
                    }
                    AgyHaptics.lightTap()
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass")
                            .foregroundStyle(AgyTheme.accent)
                            .font(.system(size: 12, weight: .semibold))
                        Text("已查阅 \(allReadSucceeded.count) 项工作区内容")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(.primary.opacity(0.9))
                        let totalMs = allReadSucceeded.reduce(Int64(0)) { $0 + $1.durationMs }
                        if totalMs > 0 {
                            Text(formatDuration(totalMs))
                                .font(AgyTheme.monoSmall)
                                .monospacedDigit()
                                .foregroundStyle(AgyTheme.subtleText)
                        }
                        Spacer(minLength: 4)
                        Text("展开")
                            .font(.system(size: 11.5))
                            .foregroundStyle(AgyTheme.subtleText)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(AgyTheme.subtleText)
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 8)
                    .background(AgyTheme.surface.opacity(0.8), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .strokeBorder(AgyTheme.hairline, lineWidth: 0.85)
                    )
                }
                .buttonStyle(.plain)
            } else {
                let hasFailed = tools.contains { $0.status == "failed" }
                let hasRunning = tools.contains { $0.status == "running" }
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(tools.enumerated()), id: \.element.id) { index, tool in
                        if index > 0 {
                            Divider()
                                .overlay(AgyTheme.hairline.opacity(0.75))
                                .padding(.leading, 32)
                        }
                        toolRow(tool)
                    }
                }
                .background(AgyTheme.surface.opacity(0.78), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(
                            hasFailed ? AgyTheme.danger.opacity(0.35) :
                            hasRunning ? AgyTheme.accent.opacity(0.32) :
                            AgyTheme.hairline.opacity(0.88),
                            lineWidth: 0.85
                        )
                )
            }
        }
    }

    @ViewBuilder
    private func toolRow(_ tool: ToolCallRecord) -> some View {
        let expanded = expandedCallIds.contains(tool.callId)
        let previewablePath = extractFilePath(from: tool)
        let hasDetails = (!tool.argumentsJson.isEmpty && tool.argumentsJson != "{}") || !tool.outputPreview.isEmpty

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Button {
                    guard hasDetails else { return }
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.86)) {
                        if expanded { expandedCallIds.remove(tool.callId) }
                        else { expandedCallIds.insert(tool.callId) }
                    }
                    AgyHaptics.lightTap()
                } label: {
                    HStack(spacing: 8) {
                        statusIcon(for: tool)

                        Image(systemName: categoryIcon(for: tool.category))
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(categoryTint(for: tool.category))
                            .frame(width: 14)

                        Text(tool.summary.isEmpty ? tool.toolName : tool.summary)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)

                        if tool.summary != tool.toolName && !tool.toolName.isEmpty {
                            Text(shortToolBadge(tool.toolName))
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .foregroundStyle(AgyTheme.subtleText)
                                .lineLimit(1)
                        }

                        Spacer(minLength: 4)

                        if let exitCode = tool.exitCode, exitCode != 0 {
                            Text("exit \(exitCode)")
                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(AgyTheme.danger)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(AgyTheme.danger.opacity(0.14), in: Capsule())
                        }

                        if tool.durationMs > 0 {
                            Text(formatDuration(tool.durationMs))
                                .font(AgyTheme.monoSmall)
                                .monospacedDigit()
                                .foregroundStyle(AgyTheme.subtleText)
                        }

                        if hasDetails {
                            Image(systemName: expanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundStyle(AgyTheme.subtleText.opacity(0.8))
                        }
                    }
                    .padding(.vertical, 8.5)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if let filePath = previewablePath, let onOpenFile {
                    Button {
                        onOpenFile(filePath)
                    } label: {
                        Image(systemName: "doc.text.viewfinder")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(AgyTheme.accent)
                            .frame(width: 26, height: 26)
                            .background(AgyTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("预览文件 \(URL(fileURLWithPath: filePath).lastPathComponent)")
                }
            }
            .padding(.horizontal, 11)

            if expanded && hasDetails {
                Divider().overlay(AgyTheme.hairline)
                VStack(alignment: .leading, spacing: 8) {
                    if !tool.argumentsJson.isEmpty && tool.argumentsJson != "{}" {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("调用参数")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(AgyTheme.subtleText)
                            Text(tool.argumentsJson)
                                .font(AgyTheme.monoSmall)
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                    }
                    if !tool.outputPreview.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text("执行输出")
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(AgyTheme.subtleText)
                                Spacer()
                                Button {
                                    UIPasteboard.general.string = tool.outputPreview
                                    copiedCallId = tool.callId
                                    AgyHaptics.lightTap()
                                    Task {
                                        try? await Task.sleep(for: .seconds(1.5))
                                        if copiedCallId == tool.callId { copiedCallId = nil }
                                    }
                                } label: {
                                    Label(
                                        copiedCallId == tool.callId ? "已复制" : "复制",
                                        systemImage: copiedCallId == tool.callId ? "checkmark" : "doc.on.doc"
                                    )
                                    .font(.system(size: 10.5, weight: .medium))
                                    .foregroundStyle(copiedCallId == tool.callId ? AgyTheme.success : AgyTheme.subtleText)
                                }
                                .buttonStyle(.plain)
                            }
                            ScrollView(.horizontal, showsIndicators: false) {
                                Text(tool.outputPreview)
                                    .font(AgyTheme.monoSmall)
                                    .lineSpacing(3)
                                    .foregroundStyle(.primary)
                                    .textSelection(.enabled)
                            }
                            .frame(maxHeight: 220)
                        }
                    }
                }
                .padding(11)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AgyTheme.codeBackground)
            }
        }
    }

    @ViewBuilder
    private func statusIcon(for tool: ToolCallRecord) -> some View {
        switch tool.status {
        case "running":
            ProgressView().controlSize(.mini).tint(AgyTheme.accent)
        case "succeeded":
            Image(systemName: "checkmark.circle.fill").foregroundStyle(AgyTheme.success).font(.system(size: 12))
        case "failed":
            Image(systemName: "xmark.circle.fill").foregroundStyle(AgyTheme.danger).font(.system(size: 12))
        case "rejected":
            Image(systemName: "nosign").foregroundStyle(AgyTheme.warning).font(.system(size: 11.5))
        default:
            Image(systemName: "circle.fill").foregroundStyle(AgyTheme.subtleText).font(.system(size: 7))
        }
    }

    private func categoryIcon(for category: String) -> String {
        switch category {
        case "read": return "doc.text"
        case "edit": return "pencil.line"
        case "command": return "terminal"
        case "search": return "magnifyingglass"
        case "mcp": return "puzzlepiece.extension"
        default: return "cpu"
        }
    }

    private func categoryTint(for category: String) -> Color {
        switch category {
        case "edit": return AgyTheme.accent
        case "command": return AgyTheme.warning
        case "mcp": return Color.purple
        default: return AgyTheme.subtleText
        }
    }

    private func shortToolBadge(_ name: String) -> String {
        switch name {
        case "run_command": return "shell"
        case "read_file": return "read"
        case "edit_file": return "edit"
        case "write_file": return "write"
        case "call_mcp_tool": return "mcp"
        default: return name
        }
    }

    private func formatDuration(_ ms: Int64) -> String {
        if ms < 1000 { return "\(ms)ms" }
        return String(format: "%.1fs", Double(ms) / 1000.0)
    }

    private func extractFilePath(from tool: ToolCallRecord) -> String? {
        guard let data = tool.argumentsJson.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        for key in ["Path", "AbsolutePath", "TargetFile", "filePath", "path"] {
            if let val = dict[key] as? String {
                let cleaned = val.trimmingCharacters(in: CharacterSet(charactersIn: "\"' \n\t"))
                if !cleaned.isEmpty {
                    return cleaned
                }
            }
        }
        return nil
    }
}

/// Native mobile replica of Desktop Antigravity's live `update_steps` Task Checklist card.
public struct TaskStepsChecklistCard: View, Equatable {
    public let items: [StepChecklistItem]
    @State private var isCollapsed = false

    nonisolated public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.items == rhs.items
    }

    private var completedCount: Int {
        items.filter { $0.status == "done" }.count
    }

    private var progressRatio: Double {
        guard !items.isEmpty else { return 0 }
        return Double(completedCount) / Double(items.count)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Button {
                withAnimation(.spring(response: 0.25, dampingFraction: 0.86)) {
                    isCollapsed.toggle()
                }
                AgyHaptics.lightTap()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "checklist")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(AgyTheme.accent)
                    Text("执行步骤")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.primary)
                    Text("\(completedCount)/\(items.count)")
                        .font(AgyTheme.monoSmall)
                        .monospacedDigit()
                        .foregroundStyle(completedCount == items.count ? AgyTheme.success : AgyTheme.accent)
                        .padding(.horizontal, 6.5)
                        .padding(.vertical, 2)
                        .background(
                            (completedCount == items.count ? AgyTheme.success : AgyTheme.accent).opacity(0.14),
                            in: Capsule()
                        )
                    Spacer()
                    Image(systemName: isCollapsed ? "chevron.down" : "chevron.up")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(AgyTheme.subtleText)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(AgyTheme.hairline)
                    Capsule()
                        .fill(completedCount == items.count ? AgyTheme.success : AgyTheme.accent)
                        .frame(width: max(4, geo.size.width * progressRatio))
                        .animation(.spring(response: 0.3, dampingFraction: 0.85), value: progressRatio)
                }
            }
            .frame(height: 3)

            if !isCollapsed {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        HStack(alignment: .top, spacing: 8) {
                            stepIcon(item.status)
                                .padding(.top, 2)
                            Text(item.title)
                                .font(.system(size: 13, weight: item.status == "in_progress" ? .semibold : .regular))
                                .foregroundStyle(stepTextColor(item.status))
                                .strikethrough(item.status == "skipped", color: AgyTheme.subtleText)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .strokeBorder(AgyTheme.hairline, lineWidth: 0.9)
        )
    }

    @ViewBuilder
    private func stepIcon(_ status: String) -> some View {
        switch status {
        case "done":
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 12.5))
                .foregroundStyle(AgyTheme.success)
        case "in_progress":
            ProgressView()
                .controlSize(.mini)
                .tint(AgyTheme.accent)
                .frame(width: 13, height: 13)
        case "failed":
            Image(systemName: "xmark.circle.fill")
                .font(.system(size: 12.5))
                .foregroundStyle(AgyTheme.danger)
        case "skipped":
            Image(systemName: "minus.circle")
                .font(.system(size: 12.5))
                .foregroundStyle(AgyTheme.subtleText)
        default:
            Image(systemName: "circle")
                .font(.system(size: 12.5))
                .foregroundStyle(AgyTheme.subtleText.opacity(0.65))
        }
    }

    private func stepTextColor(_ status: String) -> Color {
        switch status {
        case "in_progress": return .primary
        case "done": return .primary.opacity(0.76)
        case "failed": return AgyTheme.danger
        default: return AgyTheme.subtleText
        }
    }
}

/// Structured sync/error notice card (replaces raw inline markdown warnings with native interactive controls).
public struct SyncNoticeCard: View, Equatable {
    public let notice: SyncNoticeItem
    public let isHandingOff: Bool
    public var onHandoff: ((String, String) -> Void)? = nil

    nonisolated public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.notice == rhs.notice && lhs.isHandingOff == rhs.isHandingOff
    }

    private var accentColor: Color {
        switch notice.kind {
        case "error": return AgyTheme.danger
        case "desktop_locked_needs_handoff": return AgyTheme.accent
        case "info": return AgyTheme.success
        default: return AgyTheme.warning
        }
    }

    private var iconName: String {
        switch notice.kind {
        case "error": return "exclamationmark.triangle.fill"
        case "desktop_locked_needs_handoff": return "arrow.triangle.2.circlepath.circle.fill"
        case "info": return "checkmark.circle.fill"
        default: return "info.circle.fill"
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: iconName)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(accentColor)
                    .padding(.top, 1)

                VStack(alignment: .leading, spacing: 3) {
                    if !notice.title.isEmpty {
                        Text(notice.title)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(.primary)
                    }
                    Text(notice.message)
                        .font(.system(size: 12.5))
                        .lineSpacing(3)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if notice.kind == "desktop_locked_needs_handoff",
               let prompt = notice.pendingPrompt, !prompt.isEmpty,
               let convId = notice.conversationId, !convId.isEmpty,
               let onHandoff {
                Button {
                    onHandoff(convId, prompt)
                } label: {
                    HStack(spacing: 6) {
                        if isHandingOff {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(.white)
                        } else {
                            Image(systemName: "bolt.horizontal.fill")
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                        Text(isHandingOff ? "正在建立同步接力会话..." : "一键无缝接力继续")
                            .font(.system(size: 13, weight: .semibold))
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9.5)
                    .background(AgyTheme.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(isHandingOff)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(accentColor.opacity(0.09), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .strokeBorder(accentColor.opacity(0.32), lineWidth: 0.9)
        )
    }
}
