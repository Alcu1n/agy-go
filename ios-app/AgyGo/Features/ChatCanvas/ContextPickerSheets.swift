import SwiftUI

public struct ContextMentionSheet: View {
    @Bindable var store: AgyAppStore
    let onSelect: (ContextReference) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var query = ""
    @State private var category = "all"
    @State private var results: [ContextSearchItem] = []
    @State private var isLoading = false

    private let categories: [(id: String, title: String)] = [
        ("all", "全部"),
        ("file", "文件"),
        ("conversation", "会话"),
        ("terminal", "终端"),
        ("rule", "规则"),
        ("mcp", "MCP")
    ]

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(categories, id: \.id) { cat in
                            Button {
                                category = cat.id
                                Task { await runSearch() }
                            } label: {
                                Text(cat.title)
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .foregroundStyle(category == cat.id ? .white : .primary)
                                    .background(
                                        category == cat.id ? AgyTheme.accent : AgyTheme.elevatedSurface,
                                        in: Capsule()
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                }

                List {
                    if isLoading && results.isEmpty {
                        HStack {
                            ProgressView()
                            Text("检索工作区上下文...").font(.subheadline).foregroundStyle(.secondary)
                        }
                    } else if results.isEmpty {
                        ContentUnavailableView("无匹配上下文", systemImage: "magnifyingglass", description: Text("尝试输入文件名、会话标题或 MCP 服务名"))
                    } else {
                        ForEach(results) { item in
                            Button {
                                onSelect(ContextReference(
                                    kind: item.kind,
                                    value: item.value,
                                    displayLabel: "@\(item.title)"
                                ))
                                dismiss()
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: iconForKind(item.kind))
                                        .foregroundStyle(AgyTheme.accent)
                                        .frame(width: 24)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(item.title)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(.primary)
                                        Text(item.subtitle)
                                            .font(AgyTheme.monoSmall)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                    Spacer()
                                }
                            }
                        }
                    }
                }
                .listStyle(.plain)
            }
            .navigationTitle("附加 @ 上下文")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "搜索文件、会话、终端、MCP...")
            .onChange(of: query) { _, _ in
                Task { await runSearch() }
            }
            .task { await runSearch() }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func runSearch() async {
        isLoading = true
        results = await store.searchContext(query: query, category: category)
        isLoading = false
    }

    private func iconForKind(_ kind: String) -> String {
        switch kind {
        case "file": return "doc.text"
        case "folder": return "folder"
        case "conversation": return "bubble.left.and.bubble.right"
        case "terminal": return "terminal"
        case "rule": return "checklist"
        case "mcp": return "puzzlepiece.extension"
        default: return "at"
        }
    }
}

/// Inline Liquid Glass Slash Command & Skill Picker that pops right above the composer when user types "/".
public struct InlineSlashCommandOverlay: View {
    public let query: String
    public let commands: [SlashCommandItem]
    public let onSelect: (SlashCommandItem) -> Void
    public let onDismiss: () -> Void

    private var filtered: [SlashCommandItem] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let source = commands.isEmpty ? SlashCommandCatalog.fallback : commands
        if q.isEmpty {
            return Array(source.prefix(28))
        }
        return Array(
            source.filter { item in
                item.command.lowercased().contains(q)
                    || item.title.lowercased().contains(q)
                    || item.description.lowercased().contains(q)
            }
            .sorted { lhs, rhs in
                let lPrefix = lhs.title.lowercased().hasPrefix(q) || lhs.command.lowercased().hasPrefix("/" + q)
                let rPrefix = rhs.title.lowercased().hasPrefix(q) || rhs.command.lowercased().hasPrefix("/" + q)
                if lPrefix != rPrefix { return lPrefix }
                return lhs.title < rhs.title
            }
            .prefix(24)
        )
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "wand.and.stars")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(AgyTheme.accent)
                Text(query.isEmpty ? "Skills 与 Slash 命令" : "匹配 \"/\(query)\"")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.primary)
                Text("\(filtered.count)")
                    .font(AgyTheme.monoSmall)
                    .monospacedDigit()
                    .foregroundStyle(AgyTheme.subtleText)
                Spacer()
                Button {
                    onDismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10.5, weight: .bold))
                        .foregroundStyle(AgyTheme.subtleText)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 9)

            Divider().overlay(AgyTheme.hairline)

            if filtered.isEmpty {
                Text("未找到匹配的 Skill 或命令")
                    .font(.caption)
                    .foregroundStyle(AgyTheme.subtleText)
                    .padding(14)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(filtered) { cmd in
                            Button {
                                onSelect(cmd)
                                AgyHaptics.selection()
                            } label: {
                                HStack(alignment: .top, spacing: 10) {
                                    Text(cmd.command)
                                        .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(cmd.category == "Skill" ? AgyTheme.accent : AgyTheme.success)
                                        .lineLimit(1)

                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(cmd.category == "Skill" ? "SKILL" : cmd.category.uppercased())
                                                .font(.system(size: 9, weight: .bold, design: .monospaced))
                                                .foregroundStyle(cmd.category == "Skill" ? AgyTheme.accent : AgyTheme.subtleText)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1.5)
                                                .background(
                                                    (cmd.category == "Skill" ? AgyTheme.accent : Color.secondary).opacity(0.14),
                                                    in: Capsule()
                                                )
                                            if cmd.title != cmd.command.dropFirst() {
                                                Text(cmd.title)
                                                    .font(.system(size: 12, weight: .medium))
                                                    .foregroundStyle(.primary)
                                                    .lineLimit(1)
                                            }
                                        }
                                        if !cmd.description.isEmpty {
                                            Text(cmd.description)
                                                .font(.system(size: 11.5))
                                                .foregroundStyle(AgyTheme.subtleText)
                                                .lineLimit(2)
                                        }
                                    }
                                    Spacer(minLength: 4)
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8.5)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .frame(maxHeight: 230)
            }
        }
        .background(AgyTheme.surface.opacity(0.96), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(AgyTheme.hairline, lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.24), radius: 18, y: -4)
    }
}

public enum SlashCommandCatalog {
    public static let fallback: [SlashCommandItem] = [
        SlashCommandItem(command: "/plan", title: "制定方案", description: "先做系统分析与分步计划再实施", category: "Workflow"),
        SlashCommandItem(command: "/goal", title: "长时自主目标", description: "持续执行并自检直到目标达成", category: "Workflow"),
        SlashCommandItem(command: "/boost", title: "深度思考与验证", description: "高推理深度、多角度审查与严格验证", category: "Workflow"),
        SlashCommandItem(command: "/review", title: "审阅当前 Diff", description: "分析工作区未提交变更并指出风险", category: "Code"),
        SlashCommandItem(command: "/test", title: "运行测试并修复", description: "执行测试套件并自动排查失败用例", category: "Code"),
        SlashCommandItem(command: "/compact", title: "压缩上下文", description: "总结当前会话以释放上下文窗口", category: "Session")
    ]
}

public struct SlashCommandSheet: View {
    let commands: [SlashCommandItem]
    let onSelect: (SlashCommandItem) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var searchQuery = ""
    @State private var filterSegment = "all"

    private var effectiveCommands: [SlashCommandItem] {
        let base = commands.isEmpty ? SlashCommandCatalog.fallback : commands
        return base.filter { cmd in
            if filterSegment == "skill" && cmd.category != "Skill" { return false }
            if filterSegment == "builtin" && cmd.category == "Skill" { return false }
            if searchQuery.trimmingCharacters(in: .whitespaces).isEmpty { return true }
            let q = searchQuery.lowercased()
            return cmd.command.lowercased().contains(q)
                || cmd.title.lowercased().contains(q)
                || cmd.description.lowercased().contains(q)
        }
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("分类", selection: $filterSegment) {
                    Text("全部").tag("all")
                    Text("Skills").tag("skill")
                    Text("内置命令").tag("builtin")
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)

                List(effectiveCommands) { cmd in
                    Button {
                        onSelect(cmd)
                        dismiss()
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                Text(cmd.command)
                                    .font(AgyTheme.monoFont.weight(.semibold))
                                    .foregroundStyle(cmd.category == "Skill" ? AgyTheme.accent : AgyTheme.success)
                                Spacer()
                                Text(cmd.category == "Skill" ? "SKILL" : cmd.category)
                                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(AgyTheme.subtleText)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(AgyTheme.elevatedSurface, in: Capsule())
                            }
                            if !cmd.description.isEmpty {
                                Text(cmd.description)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                        }
                        .padding(.vertical, 3)
                    }
                }
                .listStyle(.plain)
            }
            .navigationTitle("Skills & Slash Commands")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $searchQuery, prompt: "搜索 Skill 名称或用途...")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
