import SwiftUI

/// Production-grade workspace file explorer with breadcrumb navigation, instant fuzzy search,
/// semantic file icons, Git change badges, and one-tap universal preview.
public struct FileBrowserView: View {
    @Bindable var store: AgyAppStore
    public var onSelectFile: ((FilePreviewRequest) -> Void)? = nil

    @State private var currentPath: String = ""
    @State private var entries: [WorkspaceFileEntry] = []
    @State private var searchQuery: String = ""
    @State private var searchResults: [WorkspaceFileEntry] = []
    @State private var showHiddenFiles: Bool = false
    @State private var isLoading: Bool = false
    @State private var searchTask: Task<Void, Never>?

    private var displayedEntries: [WorkspaceFileEntry] {
        searchQuery.trimmingCharacters(in: .whitespaces).isEmpty ? entries : searchResults
    }

    private var pathSegments: [(name: String, path: String)] {
        var result: [(String, String)] = [(store.activeProject?.name ?? "根目录", "")]
        let parts = currentPath.split(separator: "/").map(String.init)
        var acc = ""
        for p in parts {
            acc = acc.isEmpty ? p : "\(acc)/\(p)"
            result.append((p, acc))
        }
        return result
    }

    public var body: some View {
        VStack(spacing: 0) {
            // Search + Hidden Toggle Bar
            HStack(spacing: 8) {
                HStack(spacing: 7) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 13))
                        .foregroundStyle(AgyTheme.subtleText)
                    TextField("搜索工作区文件...", text: $searchQuery)
                        .font(.system(size: 14))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if !searchQuery.isEmpty {
                        Button {
                            searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(AgyTheme.subtleText)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .strokeBorder(AgyTheme.hairline, lineWidth: 0.8)
                )

                Button {
                    showHiddenFiles.toggle()
                    AgyHaptics.lightTap()
                    Task { await loadCurrentDirectory() }
                } label: {
                    Image(systemName: showHiddenFiles ? "eye.fill" : "eye.slash")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(showHiddenFiles ? AgyTheme.accent : AgyTheme.subtleText)
                        .frame(width: 34, height: 34)
                        .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(showHiddenFiles ? "隐藏点文件" : "显示隐藏文件")
            }
            .padding(.horizontal, 14)
            .padding(.top, 10)
            .padding(.bottom, 8)

            // Breadcrumb navigation bar
            if searchQuery.trimmingCharacters(in: .whitespaces).isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        ForEach(Array(pathSegments.enumerated()), id: \.offset) { idx, seg in
                            if idx > 0 {
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(AgyTheme.subtleText.opacity(0.6))
                            }
                            Button {
                                guard currentPath != seg.path else { return }
                                currentPath = seg.path
                                AgyHaptics.selection()
                                Task { await loadCurrentDirectory() }
                            } label: {
                                HStack(spacing: 4) {
                                    if idx == 0 {
                                        Image(systemName: "folder.fill")
                                            .font(.system(size: 10.5))
                                    }
                                    Text(seg.name)
                                        .font(.system(size: 12, weight: idx == pathSegments.count - 1 ? .semibold : .medium))
                                }
                                .foregroundStyle(idx == pathSegments.count - 1 ? .primary : AgyTheme.subtleText)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4.5)
                                .background(
                                    idx == pathSegments.count - 1 ? AgyTheme.elevatedSurface : Color.clear,
                                    in: Capsule()
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                }
                .padding(.bottom, 8)
            }

            Divider().overlay(AgyTheme.hairline)

            // Directory / Search Results List
            if isLoading && displayedEntries.isEmpty {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("正在读取目录...")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if displayedEntries.isEmpty {
                ContentUnavailableView(
                    searchQuery.isEmpty ? "目录为空" : "未找到匹配文件",
                    systemImage: searchQuery.isEmpty ? "folder" : "doc.text.magnifyingglass",
                    description: Text(searchQuery.isEmpty ? "当前项目目录下暂无可显示的文件。" : "尝试输入文件名或路径片段。")
                )
            } else {
                List {
                    if !currentPath.isEmpty && searchQuery.isEmpty {
                        Button {
                            navigateUp()
                        } label: {
                            HStack(spacing: 11) {
                                Image(systemName: "arrow.turn.up.left")
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(AgyTheme.accent)
                                    .frame(width: 24)
                                Text("返回上一级")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(AgyTheme.accent)
                                Spacer()
                            }
                            .padding(.vertical, 2)
                        }
                    }

                    ForEach(displayedEntries) { entry in
                        Button {
                            handleTap(entry)
                        } label: {
                            fileRow(entry)
                        }
                    }
                }
                .listStyle(.plain)
                .refreshable {
                    await loadCurrentDirectory()
                }
            }
        }
        .background(AgyTheme.canvas)
        .task(id: store.activeProjectId) {
            currentPath = ""
            await loadCurrentDirectory()
        }
        .onChange(of: searchQuery) { _, newVal in
            searchTask?.cancel()
            let trimmed = newVal.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty else {
                searchResults = []
                return
            }
            searchTask = Task {
                try? await Task.sleep(for: .milliseconds(180))
                guard !Task.isCancelled else { return }
                let found = await store.searchFiles(query: trimmed)
                if !Task.isCancelled {
                    searchResults = found
                }
            }
        }
    }

    private func fileRow(_ entry: WorkspaceFileEntry) -> some View {
        HStack(spacing: 11) {
            Image(systemName: FileIconStyle.symbol(for: entry))
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(FileIconStyle.color(for: entry))
                .frame(width: 24)

            VStack(alignment: .leading, spacing: 2.5) {
                Text(entry.name)
                    .font(.system(size: 14.5, weight: entry.isDirectory ? .semibold : .regular))
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                if !searchQuery.isEmpty {
                    Text(entry.relativePath)
                        .font(AgyTheme.monoSmall)
                        .foregroundStyle(AgyTheme.subtleText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                } else if !entry.isDirectory {
                    HStack(spacing: 6) {
                        if !entry.language.isEmpty && entry.language != "plaintext" {
                            Text(entry.language.uppercased())
                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                .foregroundStyle(FileIconStyle.color(for: entry).opacity(0.9))
                        }
                        Text(entry.formattedSize)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(AgyTheme.subtleText)
                    }
                }
            }

            Spacer(minLength: 6)

            if let gitStatus = entry.gitStatus, !gitStatus.isEmpty {
                Text(gitStatus)
                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(gitStatusColor(gitStatus))
                    .frame(width: 20, height: 20)
                    .background(gitStatusColor(gitStatus).opacity(0.14), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            }

            Image(systemName: entry.isDirectory ? "chevron.right" : "eye")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(AgyTheme.subtleText.opacity(0.75))
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
    }

    private func handleTap(_ entry: WorkspaceFileEntry) {
        if entry.isDirectory {
            currentPath = entry.relativePath
            AgyHaptics.selection()
            Task { await loadCurrentDirectory() }
        } else {
            let req = FilePreviewRequest(path: entry.relativePath, displayTitle: entry.name)
            if let onSelectFile {
                AgyHaptics.lightTap()
                onSelectFile(req)
            } else {
                store.openFilePreview(path: entry.relativePath, title: entry.name)
            }
        }
    }

    private func navigateUp() {
        guard !currentPath.isEmpty else { return }
        if let lastSlash = currentPath.lastIndex(of: "/") {
            currentPath = String(currentPath[..<lastSlash])
        } else {
            currentPath = ""
        }
        AgyHaptics.selection()
        Task { await loadCurrentDirectory() }
    }

    private func loadCurrentDirectory() async {
        isLoading = true
        entries = await store.listDirectory(relativePath: currentPath, includeHidden: showHiddenFiles)
        isLoading = false
    }

    private func gitStatusColor(_ status: String) -> Color {
        switch status {
        case "A", "?": return AgyTheme.success
        case "D": return AgyTheme.danger
        default: return AgyTheme.warning
        }
    }
}

public enum FileIconStyle {
    public static func symbol(for entry: WorkspaceFileEntry) -> String {
        if entry.isDirectory { return "folder.fill" }
        switch entry.category {
        case .markdown: return "doc.richtext.fill"
        case .html: return "globe"
        case .image, .svg: return "photo.fill"
        case .pdf: return "doc.text.fill"
        case .binary: return "shippingbox.fill"
        case .code:
            switch entry.extension {
            case ".swift": return "swift"
            case ".json", ".yaml", ".yml", ".toml", ".plist": return "curlybraces"
            case ".sh", ".zsh", ".bash": return "terminal.fill"
            case ".css", ".scss": return "paintbrush.fill"
            default: return "chevron.left.forwardslash.chevron.right"
            }
        }
    }

    public static func color(for entry: WorkspaceFileEntry) -> Color {
        if entry.isDirectory { return Color(red: 0.42, green: 0.62, blue: 1.0) }
        switch entry.category {
        case .markdown: return AgyTheme.accent
        case .html: return Color(red: 0.96, green: 0.46, blue: 0.30)
        case .image, .svg: return AgyTheme.success
        case .pdf: return AgyTheme.danger
        case .binary: return .secondary
        case .code:
            switch entry.extension {
            case ".swift": return Color(red: 0.98, green: 0.45, blue: 0.25)
            case ".ts", ".tsx": return Color(red: 0.28, green: 0.60, blue: 0.98)
            case ".js", ".jsx": return Color(red: 0.95, green: 0.78, blue: 0.24)
            case ".go": return Color(red: 0.22, green: 0.78, blue: 0.88)
            case ".py": return Color(red: 0.34, green: 0.72, blue: 0.96)
            case ".rs": return Color(red: 0.90, green: 0.50, blue: 0.32)
            case ".json", ".yaml", ".yml", ".toml": return AgyTheme.warning
            case ".css", ".scss": return Color(red: 0.74, green: 0.48, blue: 0.98)
            default: return .primary.opacity(0.75)
            }
        }
    }
}
