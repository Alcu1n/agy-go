import SwiftUI
import WebKit

/// Sandboxed WKWebView for rendering HTML Auxiliary Panes and Mermaid diagrams safely.
public struct SandboxedHTMLPreview: UIViewRepresentable {
    public let html: String

    public func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        return webView
    }

    public func updateUIView(_ webView: WKWebView, context: Context) {
        webView.loadHTMLString(html, baseURL: nil)
    }
}

public struct ArtifactsBrowserView: View {
    @Bindable var store: AgyAppStore

    public var body: some View {
        if let opened = store.selectedArtifactContent {
            VStack(spacing: 0) {
                HStack {
                    Button {
                        store.selectedArtifactContent = nil
                    } label: {
                        Label("所有 Artifacts", systemImage: "chevron.left")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(AgyTheme.accent)
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    Text(opened.item.title)
                        .font(AgyTheme.monoSmall.weight(.semibold))
                        .lineLimit(1)

                    Spacer()

                    if opened.item.requestsFeedback {
                        Button("Proceed") {
                            store.composerText = "批准计划 \(opened.item.title)，请继续执行。"
                            store.isShowingAuxSheet = false
                            Task { await store.sendCurrentPrompt() }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(AgyTheme.accent, in: Capsule())
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(AgyTheme.surface)

                Divider().overlay(AgyTheme.hairline)

                if opened.item.kind == "html" {
                    SandboxedHTMLPreview(html: opened.text)
                } else {
                    ScrollView {
                        StreamingMarkdownView(markdown: opened.text, turnId: opened.item.id, isStreaming: false)
                            .padding(16)
                    }
                    .background(AgyTheme.canvas)
                }
            }
        } else {
            if store.artifacts.isEmpty {
                ContentUnavailableView("暂无 Artifacts", systemImage: "doc.richtext", description: Text("当前会话生成的计划书、报告与图表会实时同步到这里"))
            } else {
                List(store.artifacts) { item in
                    Button {
                        Task { await store.openArtifact(item) }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: iconForArtifact(item.kind))
                                .foregroundStyle(AgyTheme.accent)
                                .frame(width: 24)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(.primary)
                                Text(item.kind.uppercased())
                                    .font(AgyTheme.monoSmall)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            if item.requestsFeedback {
                                Text("待审阅")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(AgyTheme.warning)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(AgyTheme.warning.opacity(0.14), in: Capsule())
                            }
                            Image(systemName: "chevron.right")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .listStyle(.plain)
                .refreshable { await store.refreshArtifacts() }
            }
        }
    }

    private func iconForArtifact(_ kind: String) -> String {
        switch kind {
        case "html": return "globe"
        case "mermaid": return "point.3.connected.trianglepath.dotted"
        case "image": return "photo"
        default: return "doc.text"
        }
    }
}

public struct SubagentsMonitorView: View {
    @Bindable var store: AgyAppStore

    public var body: some View {
        if store.subagents.isEmpty {
            ContentUnavailableView("无并发子代理", systemImage: "cpu", description: Text("当 Antigravity 启动 Subagents 或 Swarm 协作时，此处将展示实时层级状态"))
        } else {
            List(store.subagents) { agent in
                HStack(spacing: 12) {
                    statusBadge(agent.status)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(agent.role)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                        Text(agent.focus)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    Spacer()
                    Text(agent.status.uppercased())
                        .font(AgyTheme.monoSmall)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 4)
            }
            .listStyle(.plain)
        }
    }

    @ViewBuilder
    private func statusBadge(_ status: String) -> some View {
        switch status {
        case "running":
            ProgressView().controlSize(.small)
        case "done":
            Image(systemName: "checkmark.circle.fill").foregroundStyle(AgyTheme.success)
        case "failed":
            Image(systemName: "xmark.circle.fill").foregroundStyle(AgyTheme.danger)
        default:
            Image(systemName: "pause.circle.fill").foregroundStyle(AgyTheme.warning)
        }
    }
}
