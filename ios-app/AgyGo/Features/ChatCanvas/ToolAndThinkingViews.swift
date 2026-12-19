import SwiftUI

/// Ultra-clean single-row collapsed disclosure for an entire assistant turn's intermediate work
/// (thinking + tool calls + file operations). Stays collapsed by default so the final answer dominates the screen.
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

public struct ThinkingDisclosureView: View {
    public let text: String
    public let isCompleted: Bool
    @State private var isExpanded = false

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy(duration: 0.24)) {
                    isExpanded.toggle()
                }
                AgyHaptics.lightTap()
            } label: {
                HStack(spacing: 8) {
                    if isCompleted {
                        Image(systemName: "sparkles")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(AgyTheme.accent)
                    } else {
                        ProgressView()
                            .controlSize(.mini)
                    }

                    Text(isCompleted ? "已完成深度推理" : "正在推理中...")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.primary)

                    if !isExpanded {
                        Text(summarySnippet)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 4)

                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(AgyTheme.hairline, lineWidth: 1)
                )
            }
            .buttonStyle(.plain)

            if isExpanded {
                Text(text)
                    .font(.system(size: 13.5))
                    .lineSpacing(4)
                    .foregroundStyle(.secondary)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(AgyTheme.codeBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(AgyTheme.hairline, lineWidth: 1)
                    )
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
    }

    private var summarySnippet: String {
        text.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
    }
}

public struct ToolTimelineView: View {
    public let tools: [ToolCallRecord]
    public var onOpenFile: ((String) -> Void)? = nil
    @State private var expandedCallIds: Set<String> = []
    @State private var expandAllReadOnly = false

    public var body: some View {
        let readTools = tools.filter { $0.category == "read" || $0.category == "search" }
        let actionTools = tools.filter { $0.category != "read" && $0.category != "search" }

        VStack(alignment: .leading, spacing: 6) {
            if readTools.count >= 2 && !expandAllReadOnly {
                Button {
                    withAnimation(.snappy(duration: 0.22)) { expandAllReadOnly = true }
                    AgyHaptics.lightTap()
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass.circle.fill")
                            .foregroundStyle(AgyTheme.accent)
                            .font(.subheadline)
                        Text("已执行 \(readTools.count) 次工作区只读检索")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.primary)
                        let totalMs = readTools.reduce(0) { $0 + $1.durationMs }
                        if totalMs > 0 {
                            Text("\(totalMs)ms")
                                .font(AgyTheme.monoSmall)
                                .monospacedDigit()
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Text("展开")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Image(systemName: "chevron.down")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .strokeBorder(AgyTheme.hairline, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
            } else {
                ForEach(readTools) { tool in
                    toolRow(tool)
                }
            }

            ForEach(actionTools) { tool in
                toolRow(tool)
            }
        }
    }

    @ViewBuilder
    private func toolRow(_ tool: ToolCallRecord) -> some View {
        let expanded = expandedCallIds.contains(tool.callId)
        let previewablePath = extractFilePath(from: tool)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Button {
                    withAnimation(.snappy(duration: 0.2)) {
                        if expanded { expandedCallIds.remove(tool.callId) }
                        else { expandedCallIds.insert(tool.callId) }
                    }
                    AgyHaptics.lightTap()
                } label: {
                    HStack(spacing: 8) {
                        statusIcon(for: tool.status)
                        Text(tool.toolName)
                            .font(AgyTheme.monoSmall)
                            .foregroundStyle(.secondary)
                        Text(tool.summary)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if tool.durationMs > 0 {
                            Text("\(tool.durationMs)ms")
                                .font(AgyTheme.monoSmall)
                                .monospacedDigit()
                                .foregroundStyle(.secondary)
                        }
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 8)
                }
                .buttonStyle(.plain)

                if let filePath = previewablePath, let onOpenFile {
                    Button {
                        onOpenFile(filePath)
                    } label: {
                        Image(systemName: "doc.text.viewfinder")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(AgyTheme.accent)
                            .frame(width: 26, height: 26)
                            .background(AgyTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("预览文件 \(URL(fileURLWithPath: filePath).lastPathComponent)")
                }
            }
            .padding(.horizontal, 11)

            if expanded {
                Divider().overlay(AgyTheme.hairline)
                VStack(alignment: .leading, spacing: 6) {
                    if !tool.argumentsJson.isEmpty && tool.argumentsJson != "{}" {
                        Text("参数")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(tool.argumentsJson)
                            .font(AgyTheme.monoSmall)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    if !tool.outputPreview.isEmpty {
                        Text("输出摘要")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(tool.outputPreview)
                            .font(AgyTheme.monoSmall)
                            .foregroundStyle(.primary)
                            .textSelection(.enabled)
                    }
                }
                .padding(11)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AgyTheme.codeBackground)
            }
        }
        .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .strokeBorder(AgyTheme.hairline, lineWidth: 1)
        )
    }

    @ViewBuilder
    private func statusIcon(for status: String) -> some View {
        switch status {
        case "running":
            ProgressView().controlSize(.mini)
        case "succeeded":
            Image(systemName: "checkmark.circle.fill").foregroundStyle(AgyTheme.success).font(.caption)
        case "rejected", "failed":
            Image(systemName: "xmark.circle.fill").foregroundStyle(AgyTheme.danger).font(.caption)
        default:
            Image(systemName: "wrench.and.screwdriver").foregroundStyle(.secondary).font(.caption)
        }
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
