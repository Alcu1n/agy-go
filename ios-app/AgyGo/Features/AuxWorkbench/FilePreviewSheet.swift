import SwiftUI
import UIKit
import WebKit

/// Universal full-fidelity file preview sheet:
/// - All programming languages: syntax highlighting, line numbers, target line-range jump & highlight, in-file search, wrap & font scale.
/// - Markdown: Rendered Editorial Preview <-> Raw Source toggle with nested file link navigation.
/// - Images & SVG: Native pinch-to-zoom (1x–8x), double-tap zoom, dark/checkerboard/light canvas toggle, pixel metadata, share/save.
/// - HTML: Real full interactive WKWebView rendering backed by a custom `WKURLSchemeHandler` that transparently serves
///   relative CSS/JS/images over the active Multipath transport (LAN SPKI + Embedded TailscaleKit + Relay), plus viewport toggle & console inspector.
public struct FilePreviewSheet: View {
    @Bindable var store: AgyAppStore
    public let request: FilePreviewRequest

    @Environment(\.dismiss) private var dismiss

    @State private var activeRequest: FilePreviewRequest?
    @State private var payload: FilePreviewPayload?
    @State private var isLoading = true
    @State private var errorMessage: String?

    private var currentRequest: FilePreviewRequest {
        activeRequest ?? request
    }

    // View controls
    @State private var previewMode: PreviewDisplayMode = .rendered
    @State private var fontSize: CGFloat = 12.5
    @State private var wrapLines: Bool = false
    @State private var showSearchBar: Bool = false
    @State private var searchKeyword: String = ""
    @State private var copied = false

    // Image canvas background
    @State private var imageCanvasStyle: ImageCanvasStyle = .checkerboard

    // HTML WebView controls
    @State private var htmlViewport: HTMLViewportMode = .mobile
    @State private var htmlReloadNonce: Int = 0
    @State private var htmlConsoleLogs: [String] = []
    @State private var showHTMLConsole: Bool = false

    private enum PreviewDisplayMode: String, CaseIterable, Identifiable {
        case rendered = "预览"
        case source = "源码"
        var id: String { rawValue }
    }

    private enum ImageCanvasStyle: String, CaseIterable {
        case dark = "深色"
        case checkerboard = "透明格"
        case light = "浅色"
    }

    public enum HTMLViewportMode: String, CaseIterable, Sendable {
        case mobile = "移动视口"
        case desktop = "桌面 1280px"
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                AgyTheme.canvas.ignoresSafeArea()

                if isLoading {
                    VStack(spacing: 12) {
                        ProgressView()
                        Text("正在加载 \(currentRequest.displayTitle ?? currentRequest.path)...")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                } else if let errorMessage {
                    ContentUnavailableView {
                        Label("无法预览文件", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(errorMessage)
                    } actions: {
                        Button("重试") {
                            Task { await loadFile() }
                        }
                        .buttonStyle(.borderedProminent)
                    }
                } else if let payload {
                    contentBody(for: payload)
                }
            }
            .navigationTitle(payload?.fileName ?? currentRequest.displayTitle ?? "文件预览")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }

                if let payload {
                    ToolbarItemGroup(placement: .primaryAction) {
                        if payload.category == .code || (previewMode == .source && payload.textContent != nil) {
                            Button {
                                withAnimation(.snappy(duration: 0.2)) {
                                    showSearchBar.toggle()
                                }
                            } label: {
                                Image(systemName: "magnifyingglass")
                            }
                        }

                        if let text = payload.textContent {
                            Button {
                                UIPasteboard.general.string = text
                                copied = true
                                AgyHaptics.success()
                                Task {
                                    try? await Task.sleep(for: .seconds(1.5))
                                    copied = false
                                }
                            } label: {
                                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                    .foregroundStyle(copied ? AgyTheme.success : .primary)
                            }
                            .accessibilityLabel("复制文件内容")
                        }
                    }
                }
            }
        }
        .presentationDetents([.large])
        .task(id: currentRequest.id) {
            await loadFile()
        }
    }

    @ViewBuilder
    private func contentBody(for payload: FilePreviewPayload) -> some View {
        VStack(spacing: 0) {
            // Compact metadata + mode switcher strip
            headerStrip(for: payload)

            Divider().overlay(AgyTheme.hairline)

            if showSearchBar && (payload.category == .code || previewMode == .source) {
                codeSearchBar
                Divider().overlay(AgyTheme.hairline)
            }

            switch payload.category {
            case .html:
                if previewMode == .rendered {
                    htmlRenderedView(payload)
                } else {
                    codeViewer(
                        code: payload.textContent ?? "",
                        language: "html",
                        highlightStart: request.highlightStartLine,
                        highlightEnd: request.highlightEndLine
                    )
                }

            case .markdown:
                if previewMode == .rendered {
                    ScrollView {
                        StreamingMarkdownView(
                            markdown: payload.textContent ?? "",
                            turnId: "preview_\(payload.relativePath)",
                            isStreaming: false
                        )
                        .padding(16)
                    }
                    .environment(\.openURL, OpenURLAction { url in
                        if let nextReq = FilePreviewRequest.from(url: url) {
                            activeRequest = nextReq
                            AgyHaptics.lightTap()
                            return .handled
                        }
                        return .systemAction
                    })
                } else {
                    codeViewer(
                        code: payload.textContent ?? "",
                        language: "markdown",
                        highlightStart: currentRequest.highlightStartLine,
                        highlightEnd: currentRequest.highlightEndLine
                    )
                }

            case .image:
                imagePreviewView(payload)

            case .svg:
                if previewMode == .rendered {
                    svgPreviewView(payload)
                } else {
                    codeViewer(
                        code: payload.textContent ?? "",
                        language: "xml",
                        highlightStart: request.highlightStartLine,
                        highlightEnd: request.highlightEndLine
                    )
                }

            case .code:
                codeViewer(
                    code: payload.textContent ?? "",
                    language: payload.language,
                    highlightStart: currentRequest.highlightStartLine,
                    highlightEnd: currentRequest.highlightEndLine
                )

            case .pdf, .binary:
                ContentUnavailableView(
                    "二进制文件",
                    systemImage: "shippingbox",
                    description: Text("\(payload.fileName) · \(ByteCountFormatter.string(fromByteCount: payload.sizeBytes, countStyle: .file))\n路径：\(payload.relativePath)")
                )
            }
        }
    }

    private func headerStrip(for payload: FilePreviewPayload) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(payload.relativePath)
                    .font(AgyTheme.monoSmall)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.head)

                HStack(spacing: 6) {
                    Text(payload.language.uppercased())
                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                        .foregroundStyle(AgyTheme.accent)
                    Text("·")
                        .foregroundStyle(.secondary)
                    Text(ByteCountFormatter.string(fromByteCount: payload.sizeBytes, countStyle: .file))
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(.secondary)
                    if payload.lineCount > 0 {
                        Text("· \(payload.lineCount) 行")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.secondary)
                    }
                    if payload.truncated {
                        Text("已截断")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(AgyTheme.warning)
                    }
                }
            }

            Spacer(minLength: 6)

            if payload.category == .html || payload.category == .markdown || payload.category == .svg {
                Picker("模式", selection: $previewMode) {
                    ForEach(PreviewDisplayMode.allCases) { mode in
                        Text(mode.rawValue).tag(mode)
                    }
                }
                .pickerStyle(.segmented)
                .frame(width: 122)
            } else if payload.category == .code {
                HStack(spacing: 6) {
                    Button {
                        wrapLines.toggle()
                        AgyHaptics.selection()
                    } label: {
                        Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right.text.vertical")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(wrapLines ? AgyTheme.accent : .secondary)
                            .frame(width: 28, height: 26)
                            .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    Button {
                        fontSize = max(9.5, fontSize - 1.5)
                    } label: {
                        Text("A-")
                            .font(.system(size: 11, weight: .semibold, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .frame(width: 26, height: 26)
                            .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    Button {
                        fontSize = min(19, fontSize + 1.5)
                    } label: {
                        Text("A+")
                            .font(.system(size: 11, weight: .semibold, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .frame(width: 26, height: 26)
                            .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(AgyTheme.surface)
    }

    private var codeSearchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextField("在当前文件中过滤/定位关键字...", text: $searchKeyword)
                .font(.system(size: 13.5))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            if !searchKeyword.isEmpty {
                Button {
                    searchKeyword = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(AgyTheme.elevatedSurface)
    }

    // MARK: - Code Viewer with Line Numbers, Syntax Highlighting & Target Line Highlight

    private func codeViewer(
        code: String,
        language: String,
        highlightStart: Int?,
        highlightEnd: Int?
    ) -> some View {
        let allLines = code.components(separatedBy: "\n")
        let query = searchKeyword.trimmingCharacters(in: .whitespaces).lowercased()
        let indexedLines: [(lineNum: Int, text: String)] = allLines.enumerated().compactMap { idx, line in
            let num = idx + 1
            if !query.isEmpty && !line.lowercased().contains(query) {
                return nil
            }
            return (num, line)
        }
        let gutterWidth: CGFloat = max(34, CGFloat(String(allLines.count).count) * 8.5 + 14)

        return ScrollViewReader { proxy in
            let codeStack = LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(indexedLines, id: \.lineNum) { item in
                    let isHighlighted: Bool = {
                        guard let s = highlightStart else { return false }
                        let e = highlightEnd ?? s
                        return item.lineNum >= s && item.lineNum <= e
                    }()
                    let isSearchMatch = !query.isEmpty && item.text.lowercased().contains(query)

                    HStack(alignment: .top, spacing: 10) {
                        Text("\(item.lineNum)")
                            .font(.system(size: max(10, fontSize - 1.5), weight: isHighlighted ? .bold : .regular, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(isHighlighted ? AgyTheme.accent : AgyTheme.subtleText.opacity(0.65))
                            .frame(width: gutterWidth, alignment: .trailing)

                        Text(SyntaxHighlighter.highlight(item.text, language: language))
                            .font(.system(size: fontSize, weight: .regular, design: .monospaced))
                            .lineSpacing(3)
                            .fixedSize(horizontal: !wrapLines, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    .padding(.vertical, 1.8)
                    .padding(.trailing, 14)
                    .background(
                        isHighlighted
                            ? AgyTheme.accent.opacity(0.16)
                            : (isSearchMatch ? AgyTheme.warning.opacity(0.14) : Color.clear)
                    )
                    .overlay(alignment: .leading) {
                        if isHighlighted {
                            Rectangle()
                                .fill(AgyTheme.accent)
                                .frame(width: 3)
                        }
                    }
                    .id(item.lineNum)
                }
            }
            .padding(.vertical, 10)

            Group {
                if wrapLines {
                    ScrollView(.vertical) {
                        codeStack
                    }
                } else {
                    ScrollView([.vertical, .horizontal]) {
                        codeStack
                    }
                }
            }
            .background(AgyTheme.codeBackground)
            .onAppear {
                if let targetLine = highlightStart {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        withAnimation(.easeOut(duration: 0.25)) {
                            proxy.scrollTo(targetLine, anchor: .center)
                        }
                    }
                }
            }
        }
    }

    // MARK: - Image Preview (Native Pinch Zoom + Transparency Checkerboard)

    @ViewBuilder
    private func imagePreviewView(_ payload: FilePreviewPayload) -> some View {
        if let b64 = payload.base64Content,
           let data = Data(base64Encoded: b64),
           let uiImage = UIImage(data: data) {
            VStack(spacing: 0) {
                ZStack {
                    imageCanvasBackground
                    ZoomableImageView(image: uiImage)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                Divider().overlay(AgyTheme.hairline)

                HStack(spacing: 12) {
                    Text("\(Int(uiImage.size.width * uiImage.scale)) × \(Int(uiImage.size.height * uiImage.scale)) px")
                        .font(AgyTheme.monoSmall)
                        .foregroundStyle(.secondary)

                    Spacer()

                    Picker("背景", selection: $imageCanvasStyle) {
                        ForEach(ImageCanvasStyle.allCases, id: \.self) { style in
                            Text(style.rawValue).tag(style)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 170)

                    ShareLink(item: Image(uiImage: uiImage), preview: SharePreview(payload.fileName, image: Image(uiImage: uiImage))) {
                        Image(systemName: "square.and.arrow.up")
                            .font(.system(size: 14, weight: .semibold))
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(AgyTheme.surface)
            }
        } else {
            ContentUnavailableView("图片过大或无法解码", systemImage: "photo.badge.exclamationmark")
        }
    }

    @ViewBuilder
    private var imageCanvasBackground: some View {
        switch imageCanvasStyle {
        case .dark:
            Color(red: 0.05, green: 0.06, blue: 0.08)
        case .light:
            Color(red: 0.96, green: 0.97, blue: 0.98)
        case .checkerboard:
            CheckerboardBackground()
        }
    }

    // MARK: - SVG Vector Preview

    private func svgPreviewView(_ payload: FilePreviewPayload) -> some View {
        let svgMarkup = payload.textContent ?? ""
        let wrapperHTML = """
        <!doctype html>
        <html>
        <head>
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=6.0, user-scalable=yes">
        <style>
          html, body { margin: 0; padding: 16px; width: 100%; height: 100%; box-sizing: border-box; display: flex; align-items: center; justify-content: center; background: #10131a; }
          svg { max-width: 100%; max-height: 100%; height: auto; }
        </style>
        </head>
        <body>\(svgMarkup)</body>
        </html>
        """
        return LiveHTMLWebView(
            store: store,
            projectId: payload.projectId,
            relativePath: payload.relativePath,
            inlineHTMLOverride: wrapperHTML,
            viewportMode: .mobile,
            reloadNonce: htmlReloadNonce,
            onConsoleLog: { _ in }
        )
    }

    // MARK: - Full Fidelity Interactive HTML Rendering

    private func htmlRenderedView(_ payload: FilePreviewPayload) -> some View {
        VStack(spacing: 0) {
            LiveHTMLWebView(
                store: store,
                projectId: payload.projectId,
                relativePath: payload.relativePath,
                inlineHTMLOverride: nil,
                viewportMode: htmlViewport,
                reloadNonce: htmlReloadNonce,
                onConsoleLog: { line in
                    htmlConsoleLogs.append(line)
                    if htmlConsoleLogs.count > 80 {
                        htmlConsoleLogs.removeFirst(htmlConsoleLogs.count - 80)
                    }
                }
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if showHTMLConsole {
                Divider().overlay(AgyTheme.hairline)
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        if htmlConsoleLogs.isEmpty {
                            Text("Console 暂无输出")
                                .font(AgyTheme.monoSmall)
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(Array(htmlConsoleLogs.enumerated()), id: \.offset) { _, line in
                                Text(line)
                                    .font(AgyTheme.monoSmall)
                                    .foregroundStyle(line.hasPrefix("[error]") ? AgyTheme.danger : .primary)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .textSelection(.enabled)
                            }
                        }
                    }
                    .padding(10)
                }
                .frame(height: 130)
                .background(AgyTheme.codeBackground)
            }

            Divider().overlay(AgyTheme.hairline)

            HStack(spacing: 12) {
                Button {
                    htmlReloadNonce += 1
                    htmlConsoleLogs.removeAll()
                    AgyHaptics.lightTap()
                } label: {
                    Label("刷新", systemImage: "arrow.clockwise")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Picker("视口", selection: $htmlViewport) {
                    ForEach(HTMLViewportMode.allCases, id: \.self) { mode in
                        Text(mode.rawValue).tag(mode)
                    }
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 190)

                Spacer()

                Button {
                    withAnimation(.snappy(duration: 0.2)) {
                        showHTMLConsole.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "terminal")
                        if !htmlConsoleLogs.isEmpty {
                            Text("\(htmlConsoleLogs.count)")
                                .monospacedDigit()
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(showHTMLConsole ? AgyTheme.accent : .secondary)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(AgyTheme.elevatedSurface, in: Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(AgyTheme.surface)
        }
    }

    private func loadFile() async {
        isLoading = true
        errorMessage = nil
        do {
            let loaded = try await store.readFilePreview(path: currentRequest.path)
            payload = loaded
            previewMode = (loaded.category == .html || loaded.category == .markdown || loaded.category == .svg) ? .rendered : .source
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }
}

// MARK: - Native UIScrollView Pinch-Zoom Image Canvas

private struct ZoomableImageView: UIViewRepresentable {
    let image: UIImage

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIScrollView {
        let scroll = UIScrollView()
        scroll.delegate = context.coordinator
        scroll.minimumZoomScale = 1.0
        scroll.maximumZoomScale = 8.0
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.backgroundColor = .clear
        scroll.bouncesZoom = true

        let imageView = UIImageView(image: image)
        imageView.contentMode = .scaleAspectFit
        imageView.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(imageView)

        NSLayoutConstraint.activate([
            imageView.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
            imageView.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor),
            imageView.centerXAnchor.constraint(equalTo: scroll.contentLayoutGuide.centerXAnchor),
            imageView.centerYAnchor.constraint(equalTo: scroll.contentLayoutGuide.centerYAnchor)
        ])

        context.coordinator.imageView = imageView
        context.coordinator.scrollView = scroll

        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(doubleTap)
        return scroll
    }

    func updateUIView(_ uiView: UIScrollView, context: Context) {
        context.coordinator.imageView?.image = image
    }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        weak var imageView: UIImageView?
        weak var scrollView: UIScrollView?

        func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            imageView
        }

        @objc func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
            guard let scrollView else { return }
            if scrollView.zoomScale > 1.1 {
                scrollView.setZoomScale(1.0, animated: true)
            } else {
                let point = gesture.location(in: imageView)
                let size = CGSize(
                    width: scrollView.bounds.width / 2.6,
                    height: scrollView.bounds.height / 2.6
                )
                let rect = CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height)
                scrollView.zoom(to: rect, animated: true)
            }
        }
    }
}

private struct CheckerboardBackground: View {
    var body: some View {
        Canvas { ctx, size in
            let cell: CGFloat = 14
            let cols = Int(ceil(size.width / cell))
            let rows = Int(ceil(size.height / cell))
            let light = Color(white: 0.22)
            let dark = Color(white: 0.14)
            for r in 0..<rows {
                for c in 0..<cols {
                    let rect = CGRect(x: CGFloat(c) * cell, y: CGFloat(r) * cell, width: cell, height: cell)
                    ctx.fill(Path(rect), with: .color((r + c).isMultiple(of: 2) ? light : dark))
                }
            }
        }
    }
}

// MARK: - Live Full-Fidelity HTML WKWebView + Custom Scheme Handler (Multipath / TailscaleKit Compatible)

private final class AgyWorkspaceSchemeHandler: NSObject, WKURLSchemeHandler {
    private let fetcher: @MainActor (String, String) async throws -> (Data, String)
    private let projectId: String
    private var activeTasks: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(
        projectId: String,
        fetcher: @escaping @MainActor (String, String) async throws -> (Data, String)
    ) {
        self.projectId = projectId
        self.fetcher = fetcher
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }
        let rawPath = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
        let decodedPath = rawPath.removingPercentEncoding ?? rawPath
        let taskKey = ObjectIdentifier(urlSchemeTask as AnyObject)

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.activeTasks.removeValue(forKey: taskKey) }
            do {
                let (data, mimeType) = try await self.fetcher(decodedPath, self.projectId)
                guard !Task.isCancelled else { return }
                let mimeOnly = mimeType.split(separator: ";").first.map(String.init) ?? "application/octet-stream"
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: [
                        "Content-Type": mimeType,
                        "Content-Length": String(data.count),
                        "Access-Control-Allow-Origin": "*"
                    ]
                ) ?? URLResponse(url: url, mimeType: mimeOnly, expectedContentLength: data.count, textEncodingName: "utf-8")
                urlSchemeTask.didReceive(response)
                urlSchemeTask.didReceive(data)
                urlSchemeTask.didFinish()
            } catch {
                guard !Task.isCancelled else { return }
                let notFound = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/plain"])!
                urlSchemeTask.didReceive(notFound)
                urlSchemeTask.didReceive(Data("Not found: \(decodedPath)".utf8))
                urlSchemeTask.didFinish()
            }
        }
        activeTasks[taskKey] = task
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
        let key = ObjectIdentifier(urlSchemeTask as AnyObject)
        activeTasks[key]?.cancel()
        activeTasks.removeValue(forKey: key)
    }
}

private struct LiveHTMLWebView: UIViewRepresentable {
    let store: AgyAppStore
    let projectId: String
    let relativePath: String
    let inlineHTMLOverride: String?
    let viewportMode: FilePreviewSheet.HTMLViewportMode
    let reloadNonce: Int
    let onConsoleLog: @MainActor (String) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onConsoleLog: onConsoleLog)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        // Console capture bridge
        let consoleScript = """
        (function() {
          function emit(level, args) {
            try {
              var msg = Array.prototype.map.call(args, function(a) {
                return typeof a === 'object' ? JSON.stringify(a) : String(a);
              }).join(' ');
              window.webkit.messageHandlers.agyConsole.postMessage('[' + level + '] ' + msg);
            } catch(e) {}
          }
          var origLog = console.log;
          var origErr = console.error;
          var origWarn = console.warn;
          console.log = function() { emit('log', arguments); origLog.apply(console, arguments); };
          console.error = function() { emit('error', arguments); origErr.apply(console, arguments); };
          console.warn = function() { emit('warn', arguments); origWarn.apply(console, arguments); };
          window.addEventListener('error', function(e) {
            emit('error', [e.message + ' (' + e.filename + ':' + e.lineno + ')']);
          });
        })();
        """
        let userContent = WKUserContentController()
        userContent.addUserScript(WKUserScript(source: consoleScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        userContent.add(context.coordinator, name: "agyConsole")
        config.userContentController = userContent

        let capturedStore = store
        let handler = AgyWorkspaceSchemeHandler(projectId: projectId) { path, pid in
            try await capturedStore.fetchRawFileData(path: path, projectId: pid)
        }
        config.setURLSchemeHandler(handler, forURLScheme: "agy-preview")
        context.coordinator.schemeHandler = handler

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.allowsBackForwardNavigationGestures = true

        loadContent(into: webView, coordinator: context.coordinator)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let modeChanged = context.coordinator.lastViewport != viewportMode
        let nonceChanged = context.coordinator.lastReloadNonce != reloadNonce
        if modeChanged {
            context.coordinator.lastViewport = viewportMode
            applyViewport(viewportMode, to: webView)
        }
        if nonceChanged {
            context.coordinator.lastReloadNonce = reloadNonce
            loadContent(into: webView, coordinator: context.coordinator)
        }
    }

    private func loadContent(into webView: WKWebView, coordinator: Coordinator) {
        coordinator.lastViewport = viewportMode
        coordinator.lastReloadNonce = reloadNonce
        applyViewport(viewportMode, to: webView)

        if let inlineHTMLOverride {
            webView.loadHTMLString(inlineHTMLOverride, baseURL: URL(string: "agy-preview://workspace/"))
            return
        }

        let encodedPath = relativePath
            .split(separator: "/")
            .map { $0.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? String($0) }
            .joined(separator: "/")
        if let url = URL(string: "agy-preview://workspace/\(encodedPath)") {
            webView.load(URLRequest(url: url))
        }
    }

    private func applyViewport(_ mode: FilePreviewSheet.HTMLViewportMode, to webView: WKWebView) {
        switch mode {
        case .mobile:
            webView.customUserAgent = nil
            webView.pageZoom = 1.0
        case .desktop:
            webView.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
            let width = max(webView.bounds.width, 390)
            webView.pageZoom = min(1.0, width / 1180.0)
        }
    }

    final class Coordinator: NSObject, WKScriptMessageHandler {
        let onConsoleLog: @MainActor (String) -> Void
        var schemeHandler: AgyWorkspaceSchemeHandler?
        var lastViewport: FilePreviewSheet.HTMLViewportMode = .mobile
        var lastReloadNonce: Int = 0

        init(onConsoleLog: @escaping @MainActor (String) -> Void) {
            self.onConsoleLog = onConsoleLog
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            if let text = message.body as? String {
                Task { @MainActor in
                    onConsoleLog(text)
                }
            }
        }
    }
}
