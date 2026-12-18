import SwiftUI
import UIKit

public enum MarkdownBlockKind: Equatable, Sendable {
    case heading(level: Int, text: String)
    case paragraph(text: String)
    case codeBlock(language: String, code: String)
    case table(headers: [String], rows: [[String]])
    case bulletList(items: [String])
    case quote(text: String)
}

public struct ParsedMarkdownBlock: Identifiable, Equatable, Sendable {
    public let id: String
    public let kind: MarkdownBlockKind
}

/// Fast incremental block splitter supporting Two-Phase Block Freezing:
/// Completed blocks keep stable structural IDs so SwiftUI never re-layouts historical paragraphs during token streaming.
public enum MarkdownBlockParser {
    public static func parse(_ markdown: String, turnPrefix: String) -> [ParsedMarkdownBlock] {
        let lines = markdown.components(separatedBy: "\n")
        var blocks: [ParsedMarkdownBlock] = []
        var i = 0
        var blockIdx = 0

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                i += 1
                continue
            }

            // Fenced code block
            if trimmed.hasPrefix("```") {
                let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                var codeLines: [String] = []
                i += 1
                while i < lines.count && !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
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
                let content = trimmed.dropFirst(hashes.count).trimmingCharacters(in: .whitespaces)
                if !content.isEmpty {
                    blocks.append(ParsedMarkdownBlock(
                        id: "\(turnPrefix)_h_\(blockIdx)",
                        kind: .heading(level: level, text: content)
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
                    let rowTrimmed = lines[i].trimmingCharacters(in: .whitespaces)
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
                while i < lines.count && isListItem(lines[i].trimmingCharacters(in: .whitespaces)) {
                    items.append(stripListMarker(lines[i].trimmingCharacters(in: .whitespaces)))
                    i += 1
                }
                blocks.append(ParsedMarkdownBlock(
                    id: "\(turnPrefix)_list_\(blockIdx)",
                    kind: .bulletList(items: items)
                ))
                blockIdx += 1
                continue
            }

            // Blockquote
            if trimmed.hasPrefix(">") {
                var qLines: [String] = []
                while i < lines.count && lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                    qLines.append(String(lines[i].trimmingCharacters(in: .whitespaces).dropFirst()).trimmingCharacters(in: .whitespaces))
                    i += 1
                }
                blocks.append(ParsedMarkdownBlock(
                    id: "\(turnPrefix)_quote_\(blockIdx)",
                    kind: .quote(text: qLines.joined(separator: "\n"))
                ))
                blockIdx += 1
                continue
            }

            // Paragraph
            var pLines: [String] = [line]
            i += 1
            while i < lines.count {
                let nextTrim = lines[i].trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty || nextTrim.hasPrefix("```") || nextTrim.hasPrefix("#") || nextTrim.hasPrefix(">") || isListItem(nextTrim) {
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

    private static func isTableSeparator(_ line: String) -> Bool {
        let stripped = line.trimmingCharacters(in: .whitespaces)
        return stripped.contains("-") && stripped.contains("|") &&
            stripped.allSatisfy { $0 == "|" || $0 == "-" || $0 == ":" || $0 == " " }
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") { trimmed.removeFirst() }
        if trimmed.hasSuffix("|") { trimmed.removeLast() }
        return trimmed.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static func isListItem(_ trimmed: String) -> Bool {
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

    private static func stripListMarker(_ trimmed: String) -> String {
        if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("• ") {
            return String(trimmed.dropFirst(2))
        }
        if let dotIdx = trimmed.firstIndex(of: ".") {
            return String(trimmed[trimmed.index(after: dotIdx)...]).trimmingCharacters(in: .whitespaces)
        }
        return trimmed
    }
}

public struct StreamingMarkdownView: View {
    public let markdown: String
    public let turnId: String
    public let isStreaming: Bool

    public init(markdown: String, turnId: String, isStreaming: Bool) {
        self.markdown = markdown
        self.turnId = turnId
        self.isStreaming = isStreaming
    }

    public var body: some View {
        let blocks = MarkdownBlockParser.parse(markdown, turnPrefix: turnId)
        VStack(alignment: .leading, spacing: 11) {
            ForEach(blocks) { block in
                MarkdownBlockView(block: block)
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

private struct MarkdownBlockView: View {
    let block: ParsedMarkdownBlock
    @State private var copied = false

    var body: some View {
        switch block.kind {
        case let .heading(level, text):
            Text(inlineAttributed(text))
                .font(level <= 2 ? .system(size: 18, weight: .semibold) : .system(size: 16, weight: .semibold))
                .foregroundStyle(.primary)
                .padding(.top, level <= 2 ? 6 : 3)

        case let .paragraph(text):
            Text(inlineAttributed(text))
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
                        Text(inlineAttributed(item))
                            .font(AgyTheme.bodyFont)
                            .lineSpacing(3.5)
                            .foregroundStyle(.primary)
                            .textSelection(.enabled)
                    }
                }
            }

        case let .quote(text):
            Text(inlineAttributed(text))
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
                    Text(SyntaxHighlighter.highlight(code, language: language))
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
                            Text(inlineAttributed(h))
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
                                Text(inlineAttributed(cell))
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

    private func inlineAttributed(_ raw: String) -> AttributedString {
        let decorated = Self.linkifyInlineFileMentions(raw)
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        if var parsed = try? AttributedString(markdown: decorated, options: options) {
            for run in parsed.runs {
                if let link = run.link, (link.scheme == "file" || link.scheme == "agyfile") {
                    parsed[run.range].foregroundColor = AgyTheme.accent
                    parsed[run.range].underlineStyle = nil
                }
            }
            return parsed
        }
        return AttributedString(raw)
    }

    private static let previewableExtensions: Set<String> = [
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
    static func linkifyInlineFileMentions(_ text: String) -> String {
        guard text.contains("`") else { return text }
        var output = ""
        var i = text.startIndex

        while i < text.endIndex {
            // Skip already-linked markdown `[...](...)` so we never double-wrap links
            if text[i] == "[",
               let closeBracket = text[i...].firstIndex(of: "]"),
               closeBracket < text.endIndex,
               text.index(after: closeBracket) < text.endIndex,
               text[text.index(after: closeBracket)] == "(",
               let closeParen = text[closeBracket...].firstIndex(of: ")") {
                let nextIdx = text.index(after: closeParen)
                output.append(contentsOf: text[i..<nextIdx])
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
                        output.append("[`\(token)`](agyfile://open?path=\(encoded))")
                        i = text.index(after: closeTick)
                        continue
                    }
                    let nextIdx = text.index(after: closeTick)
                    output.append(contentsOf: text[i..<nextIdx])
                    i = nextIdx
                    continue
                }
            }

            output.append(text[i])
            i = text.index(after: i)
        }
        return output
    }

    static func isLikelyFileReference(_ token: String) -> Bool {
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
        // Strip optional `#L10-L20` or `:12` line suffixes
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

/// Multi-language syntax highlighter for Swift, TypeScript/JS, Go, Python, Rust, C/C++, HTML, CSS, JSON, YAML, Shell, SQL, and Protobuf.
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

    public static func highlight(_ code: String, language: String) -> AttributedString {
        var result = AttributedString()
        let lines = code.components(separatedBy: "\n")
        let lang = language.lowercased()

        for (lineIdx, line) in lines.enumerated() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("//")
                || (trimmed.hasPrefix("#") && lang != "html" && lang != "css" && lang != "markdown" && !trimmed.hasPrefix("#if") && !trimmed.hasPrefix("#available"))
                || trimmed.hasPrefix("-- ")
                || trimmed.hasPrefix("<!--") {
                var comment = AttributedString(line)
                comment.foregroundColor = .secondary
                result.append(comment)
            } else if lang == "html" || lang == "xml" || lang == "svg" {
                result.append(highlightMarkupLine(line))
            } else {
                result.append(highlightCodeLine(line))
            }
            if lineIdx < lines.count - 1 {
                result.append(AttributedString("\n"))
            }
        }
        return result
    }

    private static func highlightMarkupLine(_ line: String) -> AttributedString {
        var out = AttributedString()
        var idx = line.startIndex
        while idx < line.endIndex {
            let ch = line[idx]
            if ch == "<" {
                var end = line.index(after: idx)
                while end < line.endIndex && line[end] != ">" {
                    end = line.index(after: end)
                }
                if end < line.endIndex { end = line.index(after: end) }
                let tagText = String(line[idx..<end])
                out.append(highlightTagContent(tagText))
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
        return out
    }

    private static func highlightTagContent(_ tag: String) -> AttributedString {
        var out = AttributedString()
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
                str.foregroundColor = Color(red: 0.35, green: 0.78, blue: 0.56)
                out.append(str)
                idx = end
            } else if ch.isLetter || ch == "-" || ch == "_" || ch == "!" {
                var end = tag.index(after: idx)
                while end < tag.endIndex && (tag[end].isLetter || tag[end].isNumber || tag[end] == "-" || tag[end] == "_" || tag[end] == ":") {
                    end = tag.index(after: end)
                }
                var tok = AttributedString(String(tag[idx..<end]))
                if isFirstWord {
                    tok.foregroundColor = Color(red: 0.96, green: 0.46, blue: 0.38)
                    isFirstWord = false
                } else {
                    tok.foregroundColor = Color(red: 0.76, green: 0.58, blue: 0.98)
                }
                out.append(tok)
                idx = end
            } else {
                var punct = AttributedString(String(ch))
                if ch == "<" || ch == ">" || ch == "/" || ch == "=" {
                    punct.foregroundColor = .secondary
                }
                out.append(punct)
                idx = tag.index(after: idx)
            }
        }
        return out
    }

    private static func highlightCodeLine(_ line: String) -> AttributedString {
        var out = AttributedString()
        var idx = line.startIndex

        while idx < line.endIndex {
            let ch = line[idx]
            if ch == "/" && line.index(after: idx) < line.endIndex && line[line.index(after: idx)] == "/" {
                var comment = AttributedString(String(line[idx...]))
                comment.foregroundColor = .secondary
                out.append(comment)
                break
            } else if ch == "\"" || ch == "'" {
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
                str.foregroundColor = Color(red: 0.35, green: 0.78, blue: 0.56)
                out.append(str)
                idx = end
            } else if ch == "@" {
                var end = line.index(after: idx)
                while end < line.endIndex && (line[end].isLetter || line[end].isNumber || line[end] == "_") {
                    end = line.index(after: end)
                }
                var attr = AttributedString(String(line[idx..<end]))
                attr.foregroundColor = Color(red: 0.96, green: 0.56, blue: 0.34)
                out.append(attr)
                idx = end
            } else if ch.isLetter || ch == "_" {
                var end = line.index(after: idx)
                while end < line.endIndex && (line[end].isLetter || line[end].isNumber || line[end] == "_") {
                    end = line.index(after: end)
                }
                let token = String(line[idx..<end])
                var attr = AttributedString(token)
                if keywords.contains(token) {
                    attr.foregroundColor = AgyTheme.accent
                } else if token.first?.isUppercase == true {
                    attr.foregroundColor = Color(red: 0.76, green: 0.58, blue: 0.98)
                }
                out.append(attr)
                idx = end
            } else if ch.isNumber {
                var end = line.index(after: idx)
                while end < line.endIndex && (line[end].isNumber || line[end] == "." || line[end] == "_") {
                    end = line.index(after: end)
                }
                var num = AttributedString(String(line[idx..<end]))
                num.foregroundColor = AgyTheme.warning
                out.append(num)
                idx = end
            } else {
                out.append(AttributedString(String(ch)))
                idx = line.index(after: idx)
            }
        }
        return out
    }
}
