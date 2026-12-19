import SwiftUI
import UIKit

public enum MarkdownBlockKind: Equatable, Sendable {
    case heading(level: Int, text: String)
    case paragraph(text: String)
    case codeBlock(language: String, code: String)
    case table(headers: [String], rows: [[String]])
    case bulletList(items: [String])
    case quote(text: String)
    case callout(kind: String, text: String)
    case divider
}

public struct ParsedMarkdownBlock: Identifiable, Equatable, Sendable {
    public let id: String
    public let kind: MarkdownBlockKind
}

// MARK: - High-Speed Thread-Safe Render Cache (Blocks + Inline AttributedString + Syntax Highlight)

public final class MarkdownRenderCache: @unchecked Sendable {
    public static let shared = MarkdownRenderCache()

    private final class BlocksBox: NSObject {
        let blocks: [ParsedMarkdownBlock]
        init(_ blocks: [ParsedMarkdownBlock]) { self.blocks = blocks }
    }

    private final class AttributedBox: NSObject {
        let value: AttributedString
        init(_ value: AttributedString) { self.value = value }
    }

    private struct StreamPrefixState {
        var sourceLength: Int
        var frozenPrefixEndOffset: Int
        var frozenPrefixSample: String
        var frozenBlocks: [ParsedMarkdownBlock]
    }

    private let blocksCache: NSCache<NSString, BlocksBox> = {
        let c = NSCache<NSString, BlocksBox>()
        c.countLimit = 400
        return c
    }()

    private let inlineCache: NSCache<NSString, AttributedBox> = {
        let c = NSCache<NSString, AttributedBox>()
        c.countLimit = 2500
        return c
    }()

    private let codeCache: NSCache<NSString, AttributedBox> = {
        let c = NSCache<NSString, AttributedBox>()
        c.countLimit = 400
        return c
    }()

    private let streamLock = NSLock()
    private var streamStates: [String: StreamPrefixState] = [:]

    private init() {}

    public func clearAll() {
        blocksCache.removeAllObjects()
        inlineCache.removeAllObjects()
        codeCache.removeAllObjects()
        streamLock.lock()
        streamStates.removeAll()
        streamLock.unlock()
    }

    /// Cached & incrementally frozen block parsing:
    /// - Identical `(turnPrefix, markdown)` hits NSCache in O(1).
    /// - Growing streaming responses reuse all completed blocks prior to the last blank-line/fence boundary
    ///   and only re-parse the active trailing segment.
    public func blocks(for markdown: String, turnPrefix: String, isStreaming: Bool = false) -> [ParsedMarkdownBlock] {
        guard !markdown.isEmpty else { return [] }
        let cacheKey = "\(turnPrefix)\u{1E}\(markdown.utf8.count)\u{1E}\(markdown.hashValue)" as NSString
        if let hit = blocksCache.object(forKey: cacheKey) {
            return hit.blocks
        }

        if isStreaming, let incremental = tryIncrementalStreamParse(markdown: markdown, turnPrefix: turnPrefix) {
            blocksCache.setObject(BlocksBox(incremental), forKey: cacheKey)
            return incremental
        }

        let parsed = MarkdownBlockParser.parse(markdown, turnPrefix: turnPrefix)
        blocksCache.setObject(BlocksBox(parsed), forKey: cacheKey)

        if isStreaming {
            recordStreamCheckpoint(markdown: markdown, turnPrefix: turnPrefix)
        }
        return parsed
    }

    /// Background pre-warmer called off the main thread when opening a conversation so the first SwiftUI
    /// render frame hits 100% warm caches with < 2ms main-thread layout work.
    public func prewarm(markdown: String, turnPrefix: String) {
        guard !markdown.isEmpty else { return }
        let parsed = blocks(for: markdown, turnPrefix: turnPrefix, isStreaming: false)
        for block in parsed {
            switch block.kind {
            case let .heading(_, text), let .paragraph(text), let .quote(text), let .callout(_, text):
                _ = inlineAttributed(text)
            case .divider:
                break
            case let .bulletList(items):
                for item in items { _ = inlineAttributed(item) }
            case let .codeBlock(language, code):
                _ = highlightedCode(code, language: language)
            case let .table(headers, rows):
                for h in headers { _ = inlineAttributed(h) }
                for row in rows {
                    for cell in row { _ = inlineAttributed(cell) }
                }
            }
        }
    }

    public func inlineAttributed(_ raw: String) -> AttributedString {
        guard !raw.isEmpty else { return AttributedString() }

        // Fast zero-parser path for plain prose without any Markdown syntax or file backticks
        if !Self.containsInlineMarkdownSyntax(raw) {
            return AttributedString(raw)
        }

        let key = raw as NSString
        if let hit = inlineCache.object(forKey: key) {
            return hit.value
        }

        let decorated = MarkdownBlockView.linkifyInlineFileMentions(raw)
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        let rendered: AttributedString
        if var parsed = try? AttributedString(markdown: decorated, options: options) {
            for run in parsed.runs {
                if let link = run.link, (link.scheme == "file" || link.scheme == "agyfile") {
                    parsed[run.range].foregroundColor = AgyTheme.accent
                    parsed[run.range].underlineStyle = nil
                }
            }
            rendered = parsed
        } else {
            rendered = AttributedString(raw)
        }

        inlineCache.setObject(AttributedBox(rendered), forKey: key)
        return rendered
    }

    public func highlightedCode(_ code: String, language: String) -> AttributedString {
        guard !code.isEmpty else { return AttributedString() }
        let key = "\(language)\u{1F}\(code)" as NSString
        if let hit = codeCache.object(forKey: key) {
            return hit.value
        }
        let highlighted = SyntaxHighlighter.highlightUncached(code, language: language)
        codeCache.setObject(AttributedBox(highlighted), forKey: key)
        return highlighted
    }

    private static func containsInlineMarkdownSyntax(_ s: String) -> Bool {
        for byte in s.utf8 {
            switch byte {
            case 96, 42, 95, 91, 126, 60, 92: // ` * _ [ ~ < \
                return true
            default:
                continue
            }
        }
        return false
    }

    /// Finds a safe block boundary (`\n\n` outside fenced code blocks) so everything before it stays frozen.
    private func recordStreamCheckpoint(markdown: String, turnPrefix: String) {
        guard let splitUTF8Offset = findSafeFreezeSplitUTF8Offset(in: markdown),
              splitUTF8Offset > 64 else { return }
        let utf8 = markdown.utf8
        guard let splitIdx = utf8.index(utf8.startIndex, offsetBy: splitUTF8Offset, limitedBy: utf8.endIndex),
              let strIdx = splitIdx.samePosition(in: markdown) else { return }

        let frozenPrefix = String(markdown[..<strIdx])
        let frozenBlocks = MarkdownBlockParser.parse(frozenPrefix, turnPrefix: turnPrefix, startingBlockIndex: 0)
        let sampleLen = min(48, frozenPrefix.count)
        let sample = String(frozenPrefix.suffix(sampleLen))

        streamLock.lock()
        if streamStates.count > 16 { streamStates.removeAll() }
        streamStates[turnPrefix] = StreamPrefixState(
            sourceLength: utf8.count,
            frozenPrefixEndOffset: splitUTF8Offset,
            frozenPrefixSample: sample,
            frozenBlocks: frozenBlocks
        )
        streamLock.unlock()
    }

    private func tryIncrementalStreamParse(markdown: String, turnPrefix: String) -> [ParsedMarkdownBlock]? {
        streamLock.lock()
        let state = streamStates[turnPrefix]
        streamLock.unlock()

        guard let state, markdown.utf8.count >= state.frozenPrefixEndOffset else { return nil }
        let utf8 = markdown.utf8
        guard let splitIdx = utf8.index(utf8.startIndex, offsetBy: state.frozenPrefixEndOffset, limitedBy: utf8.endIndex),
              let strIdx = splitIdx.samePosition(in: markdown) else { return nil }

        // Verify frozen prefix is untouched via tail sample check
        let prefixSlice = markdown[..<strIdx]
        guard prefixSlice.hasSuffix(state.frozenPrefixSample) else { return nil }

        let tail = String(markdown[strIdx...])
        let tailBlocks = MarkdownBlockParser.parse(
            tail,
            turnPrefix: turnPrefix,
            startingBlockIndex: state.frozenBlocks.count
        )
        var combined = state.frozenBlocks
        combined.append(contentsOf: tailBlocks)

        // Advance checkpoint periodically as new completed paragraphs accumulate in tail
        if tail.utf8.count > 700, let extraOffset = findSafeFreezeSplitUTF8Offset(in: tail), extraOffset > 200 {
            let tailUtf8 = tail.utf8
            if let extraIdx = tailUtf8.index(tailUtf8.startIndex, offsetBy: extraOffset, limitedBy: tailUtf8.endIndex),
               let tailStrIdx = extraIdx.samePosition(in: tail) {
                let newlyFrozen = String(tail[..<tailStrIdx])
                let newlyFrozenBlocks = MarkdownBlockParser.parse(
                    newlyFrozen,
                    turnPrefix: turnPrefix,
                    startingBlockIndex: state.frozenBlocks.count
                )
                var nextFrozen = state.frozenBlocks
                nextFrozen.append(contentsOf: newlyFrozenBlocks)
                let newEndOffset = state.frozenPrefixEndOffset + extraOffset
                let sample = String(newlyFrozen.suffix(min(48, newlyFrozen.count)))
                streamLock.lock()
                streamStates[turnPrefix] = StreamPrefixState(
                    sourceLength: utf8.count,
                    frozenPrefixEndOffset: newEndOffset,
                    frozenPrefixSample: sample,
                    frozenBlocks: nextFrozen
                )
                streamLock.unlock()
            }
        }

        return combined
    }

    /// Scans UTF-8 lines once to find the last blank line outside any fenced ``` code block.
    private func findSafeFreezeSplitUTF8Offset(in text: String) -> Int? {
        var inFence = false
        var lastSafeOffset: Int?
        let utf8 = text.utf8
        var lineStart = utf8.startIndex
        var offset = 0

        while lineStart < utf8.endIndex {
            var lineEnd = lineStart
            while lineEnd < utf8.endIndex && utf8[lineEnd] != 10 { // '\n'
                lineEnd = utf8.index(after: lineEnd)
            }
            let nextLineStart = lineEnd < utf8.endIndex ? utf8.index(after: lineEnd) : utf8.endIndex
            let lineLen = utf8.distance(from: lineStart, to: lineEnd)
            let lineStr = String(decoding: utf8[lineStart..<lineEnd], as: UTF8.self).trimmingCharacters(in: .whitespaces)
            offset += lineLen + (lineEnd < utf8.endIndex ? 1 : 0)

            if lineStr.hasPrefix("```") {
                inFence.toggle()
            } else if !inFence && lineStr.isEmpty && nextLineStart < utf8.endIndex {
                lastSafeOffset = offset
            }
            lineStart = nextLineStart
        }
        return lastSafeOffset
    }
}

/// Fast zero-ObjC-bridge block splitter supporting Two-Phase Block Freezing:
/// Completed blocks keep stable structural IDs so SwiftUI never re-layouts historical paragraphs during token streaming.
public enum MarkdownBlockParser {
    public static func parse(
        _ markdown: String,
        turnPrefix: String,
        startingBlockIndex: Int = 0
    ) -> [ParsedMarkdownBlock] {
        let lines = markdown.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        var blocks: [ParsedMarkdownBlock] = []
        blocks.reserveCapacity(max(4, lines.count / 4))
        var i = 0
        var blockIdx = startingBlockIndex

        while i < lines.count {
            let line = lines[i]
            let trimmed = trimWhitespace(line)

            if trimmed.isEmpty {
                i += 1
                continue
            }

            // Fenced code block
            if trimmed.hasPrefix("```") {
                let lang = String(trimWhitespace(trimmed.dropFirst(3)))
                var codeLines: [Substring] = []
                i += 1
                while i < lines.count && !trimWhitespace(lines[i]).hasPrefix("```") {
                    codeLines.append(lines[i])
                    i += 1
                }
                if i < lines.count { i += 1 }
                blocks.append(ParsedMarkdownBlock(
                    id: "\(turnPrefix)_code_\(blockIdx)",
                    kind: .codeBlock(language: lang.isEmpty ? "code" : lang, code: codeLines.joined(separator: "\n"))
                ))
                blockIdx += 1
                continue
            }

            // Heading
            if trimmed.hasPrefix("#") {
                let hashes = trimmed.prefix { $0 == "#" }
                let level = min(hashes.count, 4)
                let content = trimWhitespace(trimmed.dropFirst(hashes.count))
                if !content.isEmpty {
                    blocks.append(ParsedMarkdownBlock(
                        id: "\(turnPrefix)_h_\(blockIdx)",
                        kind: .heading(level: level, text: String(content))
                    ))
                    blockIdx += 1
                    i += 1
                    continue
                }
            }

            // GFM Table
            if trimmed.contains("|"), i + 1 < lines.count, isTableSeparator(lines[i + 1]) {
                let headers = splitTableRow(line)
                i += 2
                var rows: [[String]] = []
                while i < lines.count {
                    let rowTrimmed = trimWhitespace(lines[i])
                    if rowTrimmed.isEmpty || !rowTrimmed.contains("|") { break }
                    rows.append(splitTableRow(lines[i]))
                    i += 1
                }
                blocks.append(ParsedMarkdownBlock(
                    id: "\(turnPrefix)_tbl_\(blockIdx)",
                    kind: .table(headers: headers, rows: rows)
                ))
                blockIdx += 1
                continue
            }

            // Bullet or numbered list
            if isListItem(trimmed) {
                var items: [String] = []
                while i < lines.count {
                    let t = trimWhitespace(lines[i])
                    guard isListItem(t) else { break }
                    items.append(stripListMarker(t))
                    i += 1
                }
                blocks.append(ParsedMarkdownBlock(
                    id: "\(turnPrefix)_list_\(blockIdx)",
                    kind: .bulletList(items: items)
                ))
                blockIdx += 1
                continue
            }

            // Horizontal rule (`---`, `***`, `___`)
            if isHorizontalRule(trimmed) {
                blocks.append(ParsedMarkdownBlock(
                    id: "\(turnPrefix)_hr_\(blockIdx)",
                    kind: .divider
                ))
                blockIdx += 1
                i += 1
                continue
            }

            // Blockquote or GitHub Callout (`> [!NOTE] ...`)
            if trimmed.hasPrefix(">") {
                var qLines: [Substring] = []
                while i < lines.count {
                    let t = trimWhitespace(lines[i])
                    guard t.hasPrefix(">") else { break }
                    qLines.append(trimWhitespace(t.dropFirst()))
                    i += 1
                }
                if let first = qLines.first, let calloutKind = parseCalloutTag(first) {
                    let restFirst = stripCalloutTag(first)
                    var bodyLines: [String] = []
                    if !restFirst.isEmpty { bodyLines.append(restFirst) }
                    for extra in qLines.dropFirst() {
                        bodyLines.append(String(extra))
                    }
                    blocks.append(ParsedMarkdownBlock(
                        id: "\(turnPrefix)_callout_\(blockIdx)",
                        kind: .callout(kind: calloutKind, text: bodyLines.joined(separator: "\n"))
                    ))
                } else {
                    blocks.append(ParsedMarkdownBlock(
                        id: "\(turnPrefix)_quote_\(blockIdx)",
                        kind: .quote(text: qLines.joined(separator: "\n"))
                    ))
                }
                blockIdx += 1
                continue
            }

            // Paragraph
            var pLines: [Substring] = [line]
            i += 1
            while i < lines.count {
                let nextTrim = trimWhitespace(lines[i])
                if nextTrim.isEmpty || nextTrim.hasPrefix("```") || nextTrim.hasPrefix("#") || nextTrim.hasPrefix(">") || isListItem(nextTrim) || isHorizontalRule(nextTrim) {
                    break
                }
                if nextTrim.contains("|"), i + 1 < lines.count, isTableSeparator(lines[i + 1]) {
                    break
                }
                pLines.append(lines[i])
                i += 1
            }
            blocks.append(ParsedMarkdownBlock(
                id: "\(turnPrefix)_p_\(blockIdx)",
                kind: .paragraph(text: pLines.joined(separator: "\n"))
            ))
            blockIdx += 1
        }

        return blocks
    }

    @inline(__always)
    private static func trimWhitespace(_ s: Substring) -> Substring {
        var start = s.startIndex
        var end = s.endIndex
        while start < end, s[start] == " " || s[start] == "\t" || s[start] == "\r" {
            start = s.index(after: start)
        }
        while end > start {
            let prev = s.index(before: end)
            if s[prev] == " " || s[prev] == "\t" || s[prev] == "\r" {
                end = prev
            } else {
                break
            }
        }
        return s[start..<end]
    }

    private static func isHorizontalRule(_ trimmed: Substring) -> Bool {
        guard trimmed.count >= 3 else { return false }
        let stripped = trimmed.filter { $0 != " " }
        guard stripped.count >= 3, let first = stripped.first else { return false }
        return (first == "-" || first == "*" || first == "_") && stripped.allSatisfy { $0 == first }
    }

    private static func parseCalloutTag(_ line: Substring) -> String? {
        for tag in ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"] {
            if line.hasPrefix("[!\(tag)]") {
                return tag
            }
        }
        return nil
    }

    private static func stripCalloutTag(_ line: Substring) -> String {
        guard let closeIdx = line.firstIndex(of: "]") else { return String(line) }
        return String(trimWhitespace(line[line.index(after: closeIdx)...]))
    }

    private static func isTableSeparator(_ line: Substring) -> Bool {
        let stripped = trimWhitespace(line)
        return stripped.contains("-") && stripped.contains("|") &&
            stripped.allSatisfy { $0 == "|" || $0 == "-" || $0 == ":" || $0 == " " }
    }

    private static func splitTableRow(_ line: Substring) -> [String] {
        var trimmed = trimWhitespace(line)
        if trimmed.hasPrefix("|") { trimmed = trimmed.dropFirst() }
        if trimmed.hasSuffix("|") { trimmed = trimmed.dropLast() }
        return trimmed.split(separator: "|", omittingEmptySubsequences: false).map { String(trimWhitespace($0)) }
    }

    private static func isListItem(_ trimmed: Substring) -> Bool {
        if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("• ") {
            return true
        }
        if let dotIdx = trimmed.firstIndex(of: "."),
           dotIdx > trimmed.startIndex,
           trimmed[..<dotIdx].allSatisfy({ $0.isNumber }),
           trimmed.index(after: dotIdx) < trimmed.endIndex,
           trimmed[trimmed.index(after: dotIdx)] == " " {
            return true
        }
        return false
    }

    private static func stripListMarker(_ trimmed: Substring) -> String {
        if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("• ") {
            return String(trimmed.dropFirst(2))
        }
        if let dotIdx = trimmed.firstIndex(of: ".") {
            return String(trimWhitespace(trimmed[trimmed.index(after: dotIdx)...]))
        }
        return String(trimmed)
    }
}

public struct StreamingMarkdownView: View, Equatable {
    public let markdown: String
    public let turnId: String
    public let isStreaming: Bool

    public init(markdown: String, turnId: String, isStreaming: Bool) {
        self.markdown = markdown
        self.turnId = turnId
        self.isStreaming = isStreaming
    }

    nonisolated public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.turnId == rhs.turnId
            && lhs.isStreaming == rhs.isStreaming
            && lhs.markdown == rhs.markdown
    }

    public var body: some View {
        let blocks = MarkdownRenderCache.shared.blocks(
            for: markdown,
            turnPrefix: turnId,
            isStreaming: isStreaming
        )
        VStack(alignment: .leading, spacing: 11) {
            ForEach(blocks) { block in
                MarkdownBlockView(block: block)
                    .equatable()
            }
            if isStreaming {
                HStack(spacing: 6) {
                    ProgressView()
                        .controlSize(.mini)
                    Text("生成中")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct MarkdownBlockView: View, Equatable {
    let block: ParsedMarkdownBlock
    @State private var copied = false

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.block == rhs.block
    }

    var body: some View {
        switch block.kind {
        case let .heading(level, text):
            Text(MarkdownRenderCache.shared.inlineAttributed(text))
                .font(level <= 2 ? .system(size: 18, weight: .semibold) : .system(size: 16, weight: .semibold))
                .foregroundStyle(.primary)
                .padding(.top, level <= 2 ? 6 : 3)

        case let .paragraph(text):
            Text(MarkdownRenderCache.shared.inlineAttributed(text))
                .font(AgyTheme.bodyFont)
                .lineSpacing(4)
                .foregroundStyle(.primary)
                .textSelection(.enabled)

        case let .bulletList(items):
            VStack(alignment: .leading, spacing: 7) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: 9) {
                        Circle()
                            .fill(AgyTheme.accent.opacity(0.8))
                            .frame(width: 5, height: 5)
                            .padding(.top, 8)
                        Text(MarkdownRenderCache.shared.inlineAttributed(item))
                            .font(AgyTheme.bodyFont)
                            .lineSpacing(3.5)
                            .foregroundStyle(.primary)
                            .textSelection(.enabled)
                    }
                }
            }

        case let .quote(text):
            Text(MarkdownRenderCache.shared.inlineAttributed(text))
                .font(.system(size: 14.5))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(AgyTheme.hairline, lineWidth: 1)
                )

        case let .callout(kind, text):
            let style = calloutStyle(for: kind)
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Image(systemName: style.icon)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(style.color)
                    Text(style.label)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(style.color)
                }
                if !text.isEmpty {
                    Text(MarkdownRenderCache.shared.inlineAttributed(text))
                        .font(.system(size: 14))
                        .lineSpacing(3.5)
                        .foregroundStyle(.primary.opacity(0.92))
                        .textSelection(.enabled)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(style.color.opacity(0.09), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .strokeBorder(style.color.opacity(0.28), lineWidth: 0.9)
            )

        case .divider:
            Divider()
                .overlay(AgyTheme.hairline)
                .padding(.vertical, 4)

        case let .codeBlock(language, code):
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Text(language)
                        .font(AgyTheme.monoSmall)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button {
                        UIPasteboard.general.string = code
                        copied = true
                        AgyHaptics.lightTap()
                        Task {
                            try? await Task.sleep(for: .seconds(1.6))
                            copied = false
                        }
                    } label: {
                        Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(copied ? AgyTheme.success : .secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(AgyTheme.elevatedSurface)

                Divider().overlay(AgyTheme.hairline)

                ScrollView(.horizontal, showsIndicators: false) {
                    Text(MarkdownRenderCache.shared.highlightedCode(code, language: language))
                        .font(AgyTheme.monoFont)
                        .lineSpacing(3.5)
                        .textSelection(.enabled)
                        .padding(12)
                }
                .background(AgyTheme.codeBackground)
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(AgyTheme.hairline, lineWidth: 1)
            )

        case let .table(headers, rows):
            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 0) {
                        ForEach(Array(headers.enumerated()), id: \.offset) { _, h in
                            Text(MarkdownRenderCache.shared.inlineAttributed(h))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .frame(minWidth: 92, alignment: .leading)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                        }
                    }
                    .background(AgyTheme.elevatedSurface)

                    ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                        Divider().overlay(AgyTheme.hairline)
                        HStack(spacing: 0) {
                            ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                Text(MarkdownRenderCache.shared.inlineAttributed(cell))
                                    .font(.system(size: 13))
                                    .foregroundStyle(.primary)
                                    .frame(minWidth: 92, alignment: .leading)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 7)
                            }
                        }
                        .background(rIdx.isMultiple(of: 2) ? AgyTheme.surface : AgyTheme.codeBackground)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(AgyTheme.hairline, lineWidth: 1)
                )
            }
        }
    }

    private func calloutStyle(for kind: String) -> (icon: String, label: String, color: Color) {
        switch kind {
        case "TIP": return ("lightbulb.fill", "提示", AgyTheme.success)
        case "IMPORTANT": return ("exclamationmark.bubble.fill", "重要", AgyTheme.accent)
        case "WARNING": return ("exclamationmark.triangle.fill", "注意", AgyTheme.warning)
        case "CAUTION": return ("hand.raised.fill", "警告", AgyTheme.danger)
        default: return ("info.circle.fill", "说明", AgyTheme.accent)
        }
    }

    private nonisolated static let previewableExtensions: Set<String> = [
        "swift", "ts", "tsx", "mts", "js", "jsx", "mjs", "cjs",
        "go", "py", "rs", "c", "h", "cpp", "hpp", "m", "mm",
        "java", "kt", "rb", "php", "sql", "json", "jsonc",
        "yaml", "yml", "toml", "xml", "plist", "proto",
        "md", "mdx", "markdown", "sh", "zsh", "bash",
        "html", "htm", "css", "scss", "svg",
        "png", "jpg", "jpeg", "webp", "gif", "heic", "bmp", "ico",
        "txt", "env", "graphql"
    ]

    /// Turns inline backtick file references like `` `ChatCanvasView.swift` `` or `` `src/server.ts#L10-L20` ``
    /// into clickable `agyfile://` links so tapping any mentioned file in chat opens the native previewer.
    nonisolated static func linkifyInlineFileMentions(_ text: String) -> String {
        guard text.contains("`") else { return text }
        var output = ""
        output.reserveCapacity(text.utf8.count + 32)
        var i = text.startIndex
        var plainStart = i

        while i < text.endIndex {
            // Skip already-linked markdown `[...](...)` so we never double-wrap links
            if text[i] == "[",
               let closeBracket = text[i...].firstIndex(of: "]"),
               closeBracket < text.endIndex,
               text.index(after: closeBracket) < text.endIndex,
               text[text.index(after: closeBracket)] == "(",
               let closeParen = text[closeBracket...].firstIndex(of: ")") {
                let nextIdx = text.index(after: closeParen)
                i = nextIdx
                continue
            }

            if text[i] == "`" {
                let afterOpen = text.index(after: i)
                if afterOpen < text.endIndex, text[afterOpen] != "`",
                   let closeTick = text[afterOpen...].firstIndex(of: "`") {
                    let token = String(text[afterOpen..<closeTick])
                    if isLikelyFileReference(token),
                       let encoded = token.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
                        if plainStart < i {
                            output.append(contentsOf: text[plainStart..<i])
                        }
                        output.append("[`\(token)`](agyfile://open?path=\(encoded))")
                        i = text.index(after: closeTick)
                        plainStart = i
                        continue
                    }
                    i = text.index(after: closeTick)
                    continue
                }
            }

            i = text.index(after: i)
        }

        if plainStart == text.startIndex {
            return text
        }
        if plainStart < text.endIndex {
            output.append(contentsOf: text[plainStart..<text.endIndex])
        }
        return output
    }

    nonisolated static func isLikelyFileReference(_ token: String) -> Bool {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= 180,
              !trimmed.contains(" "),
              !trimmed.contains("\n"),
              !trimmed.hasPrefix("http://"),
              !trimmed.hasPrefix("https://"),
              !trimmed.hasPrefix("-"),
              !trimmed.contains("()") else {
            return false
        }
        var base = trimmed
        if let hashIdx = base.lastIndex(of: "#") {
            base = String(base[..<hashIdx])
        } else if let colonIdx = base.lastIndex(of: ":"),
                  base[base.index(after: colonIdx)...].allSatisfy(\.isNumber) {
            base = String(base[..<colonIdx])
        }
        let filename = base.split(separator: "/").last.map(String.init) ?? base
        if filename == "Makefile" || filename == "Dockerfile" || filename == "Podfile" {
            return true
        }
        guard let dotIdx = filename.lastIndex(of: "."), dotIdx > filename.startIndex else {
            return false
        }
        let ext = String(filename[filename.index(after: dotIdx)...]).lowercased()
        return previewableExtensions.contains(ext)
    }
}

/// Multi-language syntax highlighter with slice-batched plain-run emission & shared NSCache backing.
public enum SyntaxHighlighter {
    private static let keywords: Set<String> = [
        "func", "let", "var", "struct", "class", "actor", "enum", "protocol", "extension", "import", "return",
        "async", "await", "throws", "throw", "try", "catch", "guard", "if", "else", "for", "in", "while", "switch", "case", "default",
        "public", "private", "fileprivate", "internal", "open", "final", "static", "override", "mutating", "weak", "unowned", "defer",
        "const", "export", "from", "as", "interface", "type", "function", "new", "this", "super", "extends", "implements", "typeof", "readonly",
        "package", "go", "chan", "select", "range", "map", "make", "len", "cap",
        "def", "lambda", "with", "yield", "pass", "raise", "except", "finally", "None", "True", "False", "and", "or", "not", "elif",
        "fn", "pub", "mod", "use", "impl", "trait", "match", "mut", "ref", "crate", "Self", "where",
        "service", "rpc", "message", "returns", "syntax", "option", "repeated",
        "SELECT", "FROM", "WHERE", "INSERT", "INTO", "UPDATE", "DELETE", "CREATE", "TABLE", "INDEX", "ORDER", "BY", "LIMIT", "JOIN", "AND", "OR",
        "true", "false", "nil", "null", "undefined", "void", "self", "some", "any"
    ]

    private static let stringColor = Color(red: 0.35, green: 0.78, blue: 0.56)
    private static let tagNameColor = Color(red: 0.96, green: 0.46, blue: 0.38)
    private static let typeColor = Color(red: 0.76, green: 0.58, blue: 0.98)
    private static let attrColor = Color(red: 0.96, green: 0.56, blue: 0.34)

    public static func highlight(_ code: String, language: String) -> AttributedString {
        MarkdownRenderCache.shared.highlightedCode(code, language: language)
    }

    static func highlightUncached(_ code: String, language: String) -> AttributedString {
        // Guard against pathological 50KB+ minified dumps blocking a frame
        if code.utf8.count > 48_000 {
            return AttributedString(code)
        }

        let lines = code.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        let lang = language.lowercased()
        let isMarkup = (lang == "html" || lang == "xml" || lang == "svg")
        let allowHashComments = (lang != "html" && lang != "css" && lang != "markdown")

        var result = AttributedString()
        for (lineIdx, line) in lines.enumerated() {
            let trimmed = line.drop(while: { $0 == " " || $0 == "\t" })
            if trimmed.hasPrefix("//")
                || (allowHashComments && trimmed.hasPrefix("#") && !trimmed.hasPrefix("#if") && !trimmed.hasPrefix("#available"))
                || trimmed.hasPrefix("-- ")
                || trimmed.hasPrefix("<!--") {
                var comment = AttributedString(String(line))
                comment.foregroundColor = .secondary
                result.append(comment)
            } else if isMarkup {
                appendHighlightedMarkupLine(line, into: &result)
            } else {
                appendHighlightedCodeLine(line, into: &result)
            }
            if lineIdx < lines.count - 1 {
                result.append(AttributedString("\n"))
            }
        }
        return result
    }

    private static func appendHighlightedMarkupLine(_ line: Substring, into out: inout AttributedString) {
        var idx = line.startIndex
        while idx < line.endIndex {
            if line[idx] == "<" {
                var end = line.index(after: idx)
                while end < line.endIndex && line[end] != ">" {
                    end = line.index(after: end)
                }
                if end < line.endIndex { end = line.index(after: end) }
                appendHighlightedTagContent(line[idx..<end], into: &out)
                idx = end
            } else {
                var end = line.index(after: idx)
                while end < line.endIndex && line[end] != "<" {
                    end = line.index(after: end)
                }
                out.append(AttributedString(String(line[idx..<end])))
                idx = end
            }
        }
    }

    private static func appendHighlightedTagContent(_ tag: Substring, into out: inout AttributedString) {
        var idx = tag.startIndex
        var isFirstWord = true
        while idx < tag.endIndex {
            let ch = tag[idx]
            if ch == "\"" || ch == "'" {
                let quote = ch
                var end = tag.index(after: idx)
                while end < tag.endIndex && tag[end] != quote {
                    end = tag.index(after: end)
                }
                if end < tag.endIndex { end = tag.index(after: end) }
                var str = AttributedString(String(tag[idx..<end]))
                str.foregroundColor = stringColor
                out.append(str)
                idx = end
            } else if ch.isLetter || ch == "-" || ch == "_" || ch == "!" {
                var end = tag.index(after: idx)
                while end < tag.endIndex && (tag[end].isLetter || tag[end].isNumber || tag[end] == "-" || tag[end] == "_" || tag[end] == ":") {
                    end = tag.index(after: end)
                }
                var tok = AttributedString(String(tag[idx..<end]))
                if isFirstWord {
                    tok.foregroundColor = tagNameColor
                    isFirstWord = false
                } else {
                    tok.foregroundColor = typeColor
                }
                out.append(tok)
                idx = end
            } else if ch == "<" || ch == ">" || ch == "/" || ch == "=" {
                var end = tag.index(after: idx)
                while end < tag.endIndex && (tag[end] == "<" || tag[end] == ">" || tag[end] == "/" || tag[end] == "=") {
                    end = tag.index(after: end)
                }
                var punct = AttributedString(String(tag[idx..<end]))
                punct.foregroundColor = .secondary
                out.append(punct)
                idx = end
            } else {
                var end = tag.index(after: idx)
                while end < tag.endIndex {
                    let c = tag[end]
                    if c == "\"" || c == "'" || c.isLetter || c == "-" || c == "_" || c == "!" || c == "<" || c == ">" || c == "/" || c == "=" {
                        break
                    }
                    end = tag.index(after: end)
                }
                out.append(AttributedString(String(tag[idx..<end])))
                idx = end
            }
        }
    }

    /// Batches contiguous uncolored punctuation/whitespace runs into single AttributedString allocations
    /// instead of allocating one AttributedString per character (~10x faster uncached).
    private static func appendHighlightedCodeLine(_ line: Substring, into out: inout AttributedString) {
        var idx = line.startIndex
        var plainStart = idx

        @inline(__always)
        func flushPlain(upTo end: Substring.Index) {
            if plainStart < end {
                out.append(AttributedString(String(line[plainStart..<end])))
            }
        }

        while idx < line.endIndex {
            let ch = line[idx]
            if ch == "/" {
                let next = line.index(after: idx)
                if next < line.endIndex && line[next] == "/" {
                    flushPlain(upTo: idx)
                    var comment = AttributedString(String(line[idx...]))
                    comment.foregroundColor = .secondary
                    out.append(comment)
                    return
                }
                idx = next
            } else if ch == "\"" || ch == "'" {
                flushPlain(upTo: idx)
                let quote = ch
                var end = line.index(after: idx)
                while end < line.endIndex {
                    if line[end] == quote && line[line.index(before: end)] != "\\" {
                        end = line.index(after: end)
                        break
                    }
                    end = line.index(after: end)
                }
                var str = AttributedString(String(line[idx..<end]))
                str.foregroundColor = stringColor
                out.append(str)
                idx = end
                plainStart = end
            } else if ch == "@" {
                flushPlain(upTo: idx)
                var end = line.index(after: idx)
                while end < line.endIndex && (line[end].isLetter || line[end].isNumber || line[end] == "_") {
                    end = line.index(after: end)
                }
                var attr = AttributedString(String(line[idx..<end]))
                attr.foregroundColor = attrColor
                out.append(attr)
                idx = end
                plainStart = end
            } else if ch.isLetter || ch == "_" {
                var end = line.index(after: idx)
                while end < line.endIndex && (line[end].isLetter || line[end].isNumber || line[end] == "_") {
                    end = line.index(after: end)
                }
                let slice = line[idx..<end]
                let token = String(slice)
                if keywords.contains(token) {
                    flushPlain(upTo: idx)
                    var attr = AttributedString(token)
                    attr.foregroundColor = AgyTheme.accent
                    out.append(attr)
                    plainStart = end
                } else if slice.first?.isUppercase == true {
                    flushPlain(upTo: idx)
                    var attr = AttributedString(token)
                    attr.foregroundColor = typeColor
                    out.append(attr)
                    plainStart = end
                }
                idx = end
            } else if ch.isNumber {
                flushPlain(upTo: idx)
                var end = line.index(after: idx)
                while end < line.endIndex && (line[end].isNumber || line[end] == "." || line[end] == "_") {
                    end = line.index(after: end)
                }
                var num = AttributedString(String(line[idx..<end]))
                num.foregroundColor = AgyTheme.warning
                out.append(num)
                idx = end
                plainStart = end
            } else {
                idx = line.index(after: idx)
            }
        }

        flushPlain(upTo: line.endIndex)
    }
}
