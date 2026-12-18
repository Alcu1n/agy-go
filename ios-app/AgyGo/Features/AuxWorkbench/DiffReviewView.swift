import SwiftUI

public struct DiffLine: Identifiable, Sendable {
    public let id: Int
    public let oldNumber: Int?
    public let newNumber: Int?
    public let kind: Kind
    public let text: String

    public enum Kind: Sendable {
        case hunkHeader
        case added
        case removed
        case context
    }
}

public enum UnifiedDiffParser {
    public static func parse(_ raw: String) -> [DiffLine] {
        let lines = raw.components(separatedBy: "\n")
        var result: [DiffLine] = []
        var oldLine = 0
        var newLine = 0
        var idx = 0

        for line in lines {
            if line.hasPrefix("---") || line.hasPrefix("+++") || line.hasPrefix("diff --git") || line.hasPrefix("index ") {
                continue
            }
            if line.hasPrefix("@@") {
                let nums = extractHunkStarts(line)
                oldLine = nums.oldStart
                newLine = nums.newStart
                result.append(DiffLine(id: idx, oldNumber: nil, newNumber: nil, kind: .hunkHeader, text: line))
            } else if line.hasPrefix("+") {
                result.append(DiffLine(id: idx, oldNumber: nil, newNumber: newLine, kind: .added, text: String(line.dropFirst())))
                newLine += 1
            } else if line.hasPrefix("-") {
                result.append(DiffLine(id: idx, oldNumber: oldLine, newNumber: nil, kind: .removed, text: String(line.dropFirst())))
                oldLine += 1
            } else if !line.isEmpty {
                let text = line.hasPrefix(" ") ? String(line.dropFirst()) : line
                result.append(DiffLine(id: idx, oldNumber: oldLine, newNumber: newLine, kind: .context, text: text))
                oldLine += 1
                newLine += 1
            }
            idx += 1
        }
        return result
    }

    private static func extractHunkStarts(_ header: String) -> (oldStart: Int, newStart: Int) {
        // Parse "@@ -12,7 +14,9 @@"
        var oldStart = 1
        var newStart = 1
        let tokens = header.split(separator: " ")
        for tok in tokens {
            if tok.hasPrefix("-") {
                let numPart = tok.dropFirst().split(separator: ",").first ?? "1"
                oldStart = Int(numPart) ?? 1
            } else if tok.hasPrefix("+") {
                let numPart = tok.dropFirst().split(separator: ",").first ?? "1"
                newStart = Int(numPart) ?? 1
            }
        }
        return (oldStart, newStart)
    }
}

public struct DiffReviewView: View {
    @Bindable var store: AgyAppStore
    @State private var viewingFilePath: String?

    public var body: some View {
        if let fileDiff = store.selectedDiffFile, viewingFilePath != nil {
            fileDiffDetail(fileDiff)
        } else {
            fileListView
        }
    }

    private var fileListView: some View {
        VStack(spacing: 0) {
            if let diff = store.workspaceDiff {
                HStack(spacing: 12) {
                    Label(diff.branch, systemImage: "arrow.triangle.branch")
                        .font(AgyTheme.monoSmall)
                        .foregroundStyle(.primary)
                    Spacer()
                    Text("+\(diff.totalInsertions)")
                        .font(AgyTheme.monoSmall)
                        .monospacedDigit()
                        .foregroundStyle(AgyTheme.success)
                    Text("-\(diff.totalDeletions)")
                        .font(AgyTheme.monoSmall)
                        .monospacedDigit()
                        .foregroundStyle(AgyTheme.danger)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(AgyTheme.surface)

                Divider().overlay(AgyTheme.hairline)

                if diff.files.isEmpty {
                    ContentUnavailableView("工作区干净", systemImage: "checkmark.seal", description: Text("当前分支暂无未提交的文件变更"))
                } else {
                    List(diff.files) { file in
                        Button {
                            viewingFilePath = file.path
                            Task { await store.loadFileDiff(path: file.path) }
                        } label: {
                            HStack(spacing: 10) {
                                Text(file.status)
                                    .font(AgyTheme.monoSmall.weight(.bold))
                                    .foregroundStyle(statusColor(file.status))
                                    .frame(width: 22, height: 22)
                                    .background(statusColor(file.status).opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(URL(fileURLWithPath: file.path).lastPathComponent)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(.primary)
                                    Text(file.path)
                                        .font(AgyTheme.monoSmall)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }

                                Spacer()

                                HStack(spacing: 6) {
                                    if file.insertions > 0 {
                                        Text("+\(file.insertions)")
                                            .font(AgyTheme.monoSmall)
                                            .foregroundStyle(AgyTheme.success)
                                    }
                                    if file.deletions > 0 {
                                        Text("-\(file.deletions)")
                                            .font(AgyTheme.monoSmall)
                                            .foregroundStyle(AgyTheme.danger)
                                    }
                                }
                                .monospacedDigit()
                            }
                            .padding(.vertical, 2)
                        }
                    }
                    .listStyle(.plain)
                    .refreshable { await store.refreshWorkspaceDiff() }
                }
            } else {
                ProgressView("加载工作区 Diff...")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private func fileDiffDetail(_ fileDiff: FileDiffResponse) -> some View {
        let parsedLines = UnifiedDiffParser.parse(fileDiff.unifiedDiff)
        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    viewingFilePath = nil
                    store.selectedDiffFile = nil
                } label: {
                    Label("返回列表", systemImage: "chevron.left")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(AgyTheme.accent)
                }
                .buttonStyle(.plain)

                Spacer()

                Text(URL(fileURLWithPath: fileDiff.filePath).lastPathComponent)
                    .font(AgyTheme.monoSmall.weight(.semibold))
                    .lineLimit(1)

                Spacer()

                Text("点选行可引用")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(AgyTheme.surface)

            Divider().overlay(AgyTheme.hairline)

            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(parsedLines) { line in
                        diffLineRow(line, filePath: fileDiff.filePath, language: fileDiff.language)
                    }
                }
                .padding(.vertical, 6)
            }
            .background(AgyTheme.codeBackground)
        }
    }

    private func diffLineRow(_ line: DiffLine, filePath: String, language: String) -> some View {
        let bg: Color = {
            switch line.kind {
            case .added: return AgyTheme.diffAddedBg
            case .removed: return AgyTheme.diffRemovedBg
            case .hunkHeader: return AgyTheme.accent.opacity(0.12)
            case .context: return .clear
            }
        }()

        let marker: String = {
            switch line.kind {
            case .added: return "+"
            case .removed: return "-"
            case .hunkHeader: return "@@"
            case .context: return " "
            }
        }()

        return Button {
            if let num = line.newNumber ?? line.oldNumber {
                store.quoteDiffLineToComposer(filePath: filePath, lineNumber: num)
            }
        } label: {
            HStack(spacing: 8) {
                Text(line.newNumber.map(String.init) ?? line.oldNumber.map(String.init) ?? "")
                    .font(AgyTheme.monoSmall)
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .frame(width: 34, alignment: .trailing)

                Text(marker)
                    .font(AgyTheme.monoSmall.weight(.bold))
                    .foregroundStyle(line.kind == .added ? AgyTheme.success : (line.kind == .removed ? AgyTheme.danger : AgyTheme.accent))
                    .frame(width: 16, alignment: .center)

                if line.kind == .hunkHeader {
                    Text(line.text)
                        .font(AgyTheme.monoSmall)
                        .foregroundStyle(AgyTheme.accent)
                } else {
                    Text(SyntaxHighlighter.highlight(line.text, language: language))
                        .font(AgyTheme.monoFont)
                        .foregroundStyle(.primary)
                }
                Spacer(minLength: 24)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 2.5)
            .background(bg)
        }
        .buttonStyle(.plain)
    }

    private func statusColor(_ status: String) -> Color {
        switch status {
        case "A", "?": return AgyTheme.success
        case "D": return AgyTheme.danger
        default: return AgyTheme.warning
        }
    }
}
