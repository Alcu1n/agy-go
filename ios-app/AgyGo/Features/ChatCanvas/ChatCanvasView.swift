import SwiftUI
import PhotosUI
import UIKit

public struct ChatCanvasView: View {
    @Bindable var store: AgyAppStore
    let showDrawerButton: Bool

    @State private var isShowingMentionSheet = false
    @State private var isShowingSlashSheet = false
    @State private var isShowingModelPicker = false
    @State private var slashOverlayDismissedForToken: String?
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var userScrolledUp = false
    @State private var bottomDockHeight: CGFloat = 122
    @FocusState private var isComposerFocused: Bool

    /// Detects an active `/query` token at the end of composer text (e.g., `/`, `/swi`, `hello /imp`).
    private var activeSlashQuery: String? {
        let text = store.composerText
        guard !text.isEmpty else { return nil }
        if let lastSpace = text.lastIndex(where: { $0.isWhitespace || $0.isNewline }) {
            let token = String(text[text.index(after: lastSpace)...])
            guard token.hasPrefix("/") else { return nil }
            let q = String(token.dropFirst())
            if slashOverlayDismissedForToken == token { return nil }
            return q
        } else {
            guard text.hasPrefix("/") else { return nil }
            let q = String(text.dropFirst())
            if slashOverlayDismissedForToken == text { return nil }
            return q
        }
    }

    private var windowSafeAreaInsets: UIEdgeInsets {
        guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
              let window = scene.windows.first(where: \.isKeyWindow) ?? scene.windows.first else {
            return .zero
        }
        return window.safeAreaInsets
    }

    private var desktopSwitchSuggestion: ConversationItem? {
        guard let desktopConv = store.activeDesktopConversation,
              desktopConv.id != store.activeConversationId,
              desktopConv.runState.isActive else {
            return nil
        }
        return desktopConv
    }

    public var body: some View {
        let insets = windowSafeAreaInsets
        let topBarOffset = max(insets.top - 8, 12)
        let extraTopBannerHeight: CGFloat = (store.bannerError != nil ? 44 : 0) + (desktopSwitchSuggestion != nil ? 40 : 0)
        let topContentClearance = topBarOffset + 56 + extraTopBannerHeight
        // Concentric iPhone hardware corner geometry:
        // R_inner = R_screen (~55pt) - margin (18pt) ≈ 34pt when resting near physical corners;
        // smoothly tightens to 24pt / 12pt margin when elevated above the rectangular keyboard.
        let composerHorizontalPad: CGFloat = isComposerFocused ? 12 : 18
        let composerBottomPad: CGFloat = isComposerFocused ? 8 : max(insets.bottom - 14, 18)
        let composerCornerRadius: CGFloat = isComposerFocused ? 24 : 34
        // Dual-Octave Seamless Optical Depth Feathering (zero Mach-band & zero mipmap LOD onset step):
        // - Pass 1 (Fine 7.5pt feather, exp 1.45): begins ~38pt above composer with zero slope, blooming softly
        //   through ~0.95pt at half-font-height above the composer and ~1.9pt right at the composer's top edge.
        // - Pass 2 (Deep 26pt bokeh, exp 2.0): silently joins at ~+7pt with zero slope and deepens into lush
        //   creamy diffusion behind the glass composer all the way to the physical bottom edge.
        let baseDockHeight: CGFloat = max(bottomDockHeight, 108)
        let bottomFeatherBlurHeight: CGFloat = baseDockHeight + 48
        let bottomDeepBlurHeight: CGFloat = baseDockHeight + 18

        ZStack(alignment: .bottom) {
            AgyTheme.canvas
                .ignoresSafeArea(.container, edges: .all)

            // Full-bleed edge-to-edge message stream isolated from composer typing / keyboard focus invalidations
            ChatMessageStreamView(
                store: store,
                topContentClearance: topContentClearance,
                bottomContentClearance: (store.pendingApproval != nil ? 275 : 142) + composerBottomPad,
                userScrolledUp: $userScrolledUp,
                onDismissKeyboard: { dismissKeyboard() },
                emptyHero: { emptyConversationHero }
            )

            // Floating Top Edge: Dual-Octave Seamless Progressive Gaussian Blur + Liquid Glass header controls
            VStack(spacing: 0) {
                ZStack(alignment: .top) {
                    VariableBlurView(
                        maxBlurRadius: 7.0,
                        direction: .blurredTopClearBottom,
                        startOffset: 0.06,
                        curveExponent: 1.45
                    )
                    .equatable()
                    .frame(height: topContentClearance + 32)
                    .allowsHitTesting(false)

                    VariableBlurView(
                        maxBlurRadius: 22,
                        direction: .blurredTopClearBottom,
                        startOffset: 0.08,
                        curveExponent: 1.85
                    )
                    .equatable()
                    .frame(height: topContentClearance + 14)
                    .allowsHitTesting(false)

                    VStack(spacing: 6) {
                        topNavigationBar
                            .padding(.top, topBarOffset)
                        if let desktopConv = desktopSwitchSuggestion {
                            desktopFollowPill(desktopConv)
                                .padding(.horizontal, 14)
                                .transition(.move(edge: .top).combined(with: .opacity))
                        }
                        if let err = store.bannerError {
                            errorBanner(err)
                                .padding(.horizontal, 14)
                        }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture {
                        dismissKeyboard()
                    }
                }
                Spacer(minLength: 0)
            }
            .ignoresSafeArea(.container, edges: .top)

            // Native Hardware Dual-Octave Progressive Gaussian Blur:
            // Pass 1 (Fine 7.5pt feather): ultra-gradual mist onset across the half-font-height zone above composer.
            // Pass 2 (Deep 26pt bokeh): silently hands off at composer top edge into lush diffusion down to physical bottom 0pt.
            ZStack(alignment: .bottom) {
                VariableBlurView(
                    maxBlurRadius: 7.5,
                    direction: .blurredBottomClearTop,
                    startOffset: 0.06,
                    curveExponent: 1.45
                )
                .equatable()
                .frame(height: bottomFeatherBlurHeight)

                VariableBlurView(
                    maxBlurRadius: 26,
                    direction: .blurredBottomClearTop,
                    startOffset: 0.08,
                    curveExponent: 2.0
                )
                .equatable()
                .frame(height: bottomDeepBlurHeight)
            }
            .ignoresSafeArea(.container, edges: .bottom)
            .allowsHitTesting(false)

            // Tap-outside dismiss layer for the floating Liquid Glass Model Picker
            if isShowingModelPicker {
                Color.black.opacity(0.001)
                    .ignoresSafeArea()
                    .onTapGesture {
                        withAnimation(.spring(response: 0.24, dampingFraction: 0.86)) {
                            isShowingModelPicker = false
                        }
                    }
            }

            // Bottom floating control stack: Inline `/` Skill Picker + Liquid Glass Model Popover + Sticky Approval/Question + Concentric Liquid Glass Composer
            VStack(spacing: 10) {
                if isShowingModelPicker {
                    HStack {
                        Spacer(minLength: 0)
                        LiquidGlassModelPickerPopover(
                            models: store.availableModels,
                            selectedModel: $store.selectedModel,
                            selectedEffort: $store.selectedEffort,
                            onDismiss: {
                                withAnimation(.spring(response: 0.24, dampingFraction: 0.86)) {
                                    isShowingModelPicker = false
                                }
                            }
                        )
                    }
                    .padding(.horizontal, composerHorizontalPad)
                    .transition(.asymmetric(
                        insertion: .scale(scale: 0.92, anchor: .bottomTrailing).combined(with: .opacity),
                        removal: .scale(scale: 0.94, anchor: .bottomTrailing).combined(with: .opacity)
                    ))
                } else if let slashQuery = activeSlashQuery {
                    InlineSlashCommandOverlay(
                        query: slashQuery,
                        commands: store.slashCommands,
                        onSelect: { cmd in
                            applySlashCommand(cmd)
                        },
                        onDismiss: {
                            slashOverlayDismissedForToken = "/\(slashQuery)"
                        }
                    )
                    .padding(.horizontal, composerHorizontalPad)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }

                VStack(spacing: 10) {
                    if !isShowingModelPicker && activeSlashQuery == nil, let approval = store.pendingApproval {
                        StickyApprovalCard(approval: approval) { decision, reason in
                            Task { await store.submitApproval(decision: decision, reason: reason) }
                        }
                        .padding(.horizontal, composerHorizontalPad)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                    } else if !isShowingModelPicker && activeSlashQuery == nil, let question = store.pendingQuestion {
                        QuestionPromptCard(question: question) { selectedIds, customText in
                            Task { await store.answerQuestion(selectedIds: selectedIds, customText: customText) }
                        }
                        .padding(.horizontal, composerHorizontalPad)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                    }

                    floatingComposer(cornerRadius: composerCornerRadius)
                        .padding(.horizontal, composerHorizontalPad)
                        .padding(.bottom, composerBottomPad)
                }
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.size.height
                } action: { newHeight in
                    if newHeight > 40 {
                        bottomDockHeight = newHeight
                    }
                }
            }
            .animation(.spring(response: 0.28, dampingFraction: 0.85), value: isShowingModelPicker)
            .animation(.spring(response: 0.30, dampingFraction: 0.86), value: isComposerFocused)
            .animation(.spring(response: 0.30, dampingFraction: 0.86), value: activeSlashQuery != nil)
            .animation(.spring(response: 0.32, dampingFraction: 0.86), value: store.pendingApproval?.approvalId)
        }
        .onChange(of: store.composerText) { _, newValue in
            if !newValue.contains("/") {
                slashOverlayDismissedForToken = nil
            }
        }
        .onChange(of: isComposerFocused) { _, focused in
            if focused && isShowingModelPicker {
                withAnimation(.spring(response: 0.22, dampingFraction: 0.86)) {
                    isShowingModelPicker = false
                }
            }
        }
        .sheet(isPresented: $isShowingMentionSheet) {
            ContextMentionSheet(store: store) { ref in
                if !store.contextReferences.contains(ref) {
                    store.contextReferences.append(ref)
                }
            }
        }
        .sheet(isPresented: $isShowingSlashSheet) {
            SlashCommandSheet(commands: store.slashCommands) { cmd in
                applySlashCommand(cmd)
                isComposerFocused = true
            }
        }
        .onChange(of: selectedPhotoItems) { _, newItems in
            guard !newItems.isEmpty else { return }
            let picked = newItems
            selectedPhotoItems = []
            Task {
                for item in picked {
                    if let data = try? await item.loadTransferable(type: Data.self), !data.isEmpty {
                        store.addPendingImage(data: data)
                    }
                }
            }
        }
    }

    private func dismissKeyboard() {
        guard isComposerFocused else {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            return
        }
        isComposerFocused = false
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        AgyHaptics.lightTap()
    }

    private func applySlashCommand(_ cmd: SlashCommandItem) {
        let text = store.composerText
        if let lastSpace = text.lastIndex(where: { $0.isWhitespace || $0.isNewline }) {
            let tail = text[text.index(after: lastSpace)...]
            if tail.hasPrefix("/") {
                let prefix = String(text[...lastSpace])
                store.composerText = "\(prefix)\(cmd.command) "
                slashOverlayDismissedForToken = nil
                return
            }
        } else if text.hasPrefix("/") {
            store.composerText = "\(cmd.command) "
            slashOverlayDismissedForToken = nil
            return
        }
        let sep = (text.isEmpty || text.hasSuffix(" ")) ? "" : " "
        store.composerText = "\(text)\(sep)\(cmd.command) "
        slashOverlayDismissedForToken = nil
    }

    // MARK: - Top Navigation Bar (Refined Monolith + Liquid Glass Controls)

    private var topNavigationBar: some View {
        HStack(spacing: 9) {
            if showDrawerButton {
                Button {
                    dismissKeyboard()
                    store.isShowingSidebarDrawer = true
                    AgyHaptics.lightTap()
                } label: {
                    Image(systemName: "sidebar.left")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.primary)
                        .frame(width: 38, height: 38)
                        .agyFloatingCapsuleGlass(interactive: true)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("打开项目与会话侧边栏")
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(store.activeConversation?.title ?? "新对话")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                HStack(spacing: 5) {
                    Circle()
                        .fill(trackStatusColor)
                        .frame(width: 6, height: 6)
                    if let projectName = store.activeProject?.name {
                        Text(projectName)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(AgyTheme.subtleText)
                            .lineLimit(1)
                        Text("·")
                            .font(.caption2)
                            .foregroundStyle(AgyTheme.subtleText.opacity(0.6))
                    }
                    Text(transportStatusLabel)
                        .font(AgyTheme.monoSmall)
                        .monospacedDigit()
                        .foregroundStyle(AgyTheme.subtleText)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                    if store.activeConversation?.desktopRelayActive == true {
                        Text("· 原位直连")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(AgyTheme.success)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    } else if let src = store.activeConversation?.source,
                              src == "desktop_mirror" || src == "conversation_service" {
                        Text("· 桌面同步")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(AgyTheme.subtleText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }

            Spacer(minLength: 4)

            HStack(spacing: 7) {
                Button {
                    dismissKeyboard()
                    store.activeAuxTab = .files
                    store.isShowingAuxSheet = true
                    AgyHaptics.lightTap()
                } label: {
                    Image(systemName: "folder")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(.primary)
                        .frame(width: 36, height: 36)
                        .agyFloatingCapsuleGlass(interactive: true)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("浏览项目文件")

                Button {
                    dismissKeyboard()
                    store.beginNewConversationDraft()
                } label: {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(.primary)
                        .frame(width: 36, height: 36)
                        .agyFloatingCapsuleGlass(interactive: true)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("新建对话")

                Button {
                    dismissKeyboard()
                    store.activeAuxTab = .diff
                    store.isShowingAuxSheet = true
                    Task {
                        await store.refreshWorkspaceDiff()
                        await store.refreshArtifacts()
                        await store.loadTerminals()
                    }
                    AgyHaptics.lightTap()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "rectangle.split.2x1")
                            .font(.system(size: 13, weight: .semibold))
                        if let diffCount = store.workspaceDiff?.files.count, diffCount > 0 {
                            Text("\(diffCount)")
                                .font(AgyTheme.monoSmall)
                                .monospacedDigit()
                        }
                    }
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 10)
                    .frame(height: 36)
                    .agyFloatingCapsuleGlass(interactive: true)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("打开辅助工作台")
            }
        }
        .padding(.horizontal, 14)
        .padding(.bottom, 6)
    }

    private var trackStatusColor: Color {
        guard store.transport.status.isConnected else { return AgyTheme.danger }
        switch store.transport.status.track {
        case .lanBonjour: return AgyTheme.success
        case .tailscaleEmbedded, .tailscaleSystem: return AgyTheme.accent
        case .e2eeRelay: return AgyTheme.warning
        case .offline: return AgyTheme.danger
        }
    }

    private var transportStatusLabel: String {
        let s = store.transport.status
        guard s.isConnected else { return "离线" }
        if let rtt = s.rttMs {
            return "\(s.track.shortBadge) \(rtt)ms"
        }
        return s.track.shortBadge
    }

    private func desktopFollowPill(_ conv: ConversationItem) -> some View {
        Button {
            dismissKeyboard()
            Task { await store.followDesktopActiveConversation() }
        } label: {
            HStack(spacing: 7) {
                Circle()
                    .fill(AgyTheme.success)
                    .frame(width: 6.5, height: 6.5)
                Text("Mac 正在执行：\(conv.title)")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text("同步查看")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(AgyTheme.accent)
                Image(systemName: "arrow.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(AgyTheme.accent)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7.5)
            .background(AgyTheme.surface.opacity(0.94), in: Capsule())
            .overlay(
                Capsule()
                    .strokeBorder(AgyTheme.accent.opacity(0.32), lineWidth: 0.9)
            )
        }
        .buttonStyle(.plain)
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(AgyTheme.danger)
                .font(.caption)
            Text(message)
                .font(.caption)
                .foregroundStyle(.primary)
                .lineLimit(2)
            Spacer()
            Button {
                store.bannerError = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(AgyTheme.subtleText)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(AgyTheme.danger.opacity(0.16), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(AgyTheme.danger.opacity(0.35), lineWidth: 0.8)
        )
    }

    // MARK: - Refined Minimalist Empty Canvas

    private var emptyConversationHero: some View {
        VStack(alignment: .leading, spacing: 26) {
            Spacer().frame(height: 28)

            VStack(alignment: .leading, spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(AgyTheme.surface)
                        .frame(width: 52, height: 52)
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(AgyTheme.hairline, lineWidth: 1)
                        )
                    AgyMarkGlyph(size: 28, tint: AgyTheme.accent)
                }

                Text(store.activeProject?.name ?? (store.activeHost?.hostName ?? "连接 Antigravity"))
                    .font(.system(size: 26, weight: .semibold))
                    .tracking(-0.4)
                    .foregroundStyle(.primary)

                if let project = store.activeProject, !project.rootPath.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.caption2)
                        Text(project.gitBranch)
                            .font(AgyTheme.monoSmall)
                        Text("·")
                        Text(project.rootPath)
                            .font(AgyTheme.monoSmall)
                            .lineLimit(1)
                            .truncationMode(.head)
                    }
                    .foregroundStyle(AgyTheme.subtleText)
                } else {
                    Text("随时随地通过局域网、内置 Tailscale 或零知识中继与宿主机 Antigravity 保持双向同步。")
                        .font(.subheadline)
                        .foregroundStyle(AgyTheme.subtleText)
                        .lineSpacing(4)
                }
            }

            if store.activeHost == nil {
                Button {
                    store.isShowingPairingSheet = true
                } label: {
                    Label("配对 Antigravity 宿主机", systemImage: "qrcode.viewfinder")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 13)
                        .background(AgyTheme.accent, in: Capsule())
                }
                .buttonStyle(.plain)
            } else {
                VStack(spacing: 0) {
                    quickSuggestionRow(title: "检查当前工作区代码改动并总结风险", icon: "doc.text.magnifyingglass")
                    Divider().overlay(AgyTheme.hairline).padding(.leading, 42)
                    quickSuggestionRow(title: "运行测试套件并排查任何失败用例", icon: "checkmark.shield")
                    Divider().overlay(AgyTheme.hairline).padding(.leading, 42)
                    quickSuggestionRow(title: "梳理项目核心模块架构与下一步优化计划", icon: "list.bullet.rectangle")
                }
                .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(AgyTheme.hairline, lineWidth: 0.9)
                )
            }
        }
        .padding(.vertical, 10)
    }

    private func quickSuggestionRow(title: String, icon: String) -> some View {
        Button {
            dismissKeyboard()
            store.composerText = title
            Task { await store.sendCurrentPrompt() }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(AgyTheme.accent)
                    .frame(width: 20)
                Text(title)
                    .font(.system(size: 14.5))
                    .foregroundStyle(.primary)
                Spacer()
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(AgyTheme.subtleText)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 13.5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Bottom Floating Liquid Glass Composer (Hardware-Concentric Squircle Geometry)

    private func floatingComposer(cornerRadius: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if !store.contextReferences.isEmpty || store.pendingOutboxCount > 0 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        if store.pendingOutboxCount > 0 {
                            Label("\(store.pendingOutboxCount) 条待重发", systemImage: "arrow.triangle.2.circlepath")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(AgyTheme.warning)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(AgyTheme.warning.opacity(0.14), in: Capsule())
                        }
                        ForEach(store.contextReferences) { ref in
                            HStack(spacing: 4) {
                                Button {
                                    if ref.kind == "file" {
                                        store.openFilePreview(path: ref.value, title: ref.displayLabel)
                                    }
                                } label: {
                                    Text(ref.displayLabel)
                                        .font(AgyTheme.monoSmall)
                                }
                                .buttonStyle(.plain)
                                Button {
                                    withAnimation(.snappy(duration: 0.18)) {
                                        store.contextReferences.removeAll { $0.id == ref.id }
                                    }
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption2)
                                        .foregroundStyle(AgyTheme.subtleText)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4.5)
                            .background(AgyTheme.accent.opacity(0.13), in: Capsule())
                            .foregroundStyle(AgyTheme.accent)
                        }
                    }
                    .padding(.horizontal, 4)
                }
            }

            if !store.pendingAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(store.pendingAttachments) { item in
                            ZStack(alignment: .topTrailing) {
                                Group {
                                    if let data = item.rawData, let uiImage = UIImage(data: data) {
                                        Image(uiImage: uiImage)
                                            .resizable()
                                            .scaledToFill()
                                    } else {
                                        Color.secondary.opacity(0.18)
                                            .overlay(Image(systemName: "photo").foregroundStyle(.secondary))
                                    }
                                }
                                .frame(width: 58, height: 58)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .strokeBorder(AgyTheme.hairline, lineWidth: 0.8)
                                )

                                Button {
                                    withAnimation(.snappy(duration: 0.18)) {
                                        store.removePendingAttachment(id: item.id)
                                    }
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 8.5, weight: .bold))
                                        .foregroundStyle(.white)
                                        .frame(width: 18, height: 18)
                                        .background(.black.opacity(0.62), in: Circle())
                                }
                                .buttonStyle(.plain)
                                .offset(x: 4, y: -4)
                                .accessibilityLabel("移除图片")
                            }
                            .padding(.top, 5)
                            .padding(.trailing, 4)
                        }
                    }
                    .padding(.horizontal, 4)
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                TextField(
                    "",
                    text: $store.composerText,
                    prompt: Text("输入指令，键入 / 调用 Skill 或 @ 引用...").foregroundStyle(AgyTheme.subtleText),
                    axis: .vertical
                )
                .focused($isComposerFocused)
                .font(.system(size: 15.5))
                .foregroundStyle(.primary)
                .lineLimit(1...6)
                .padding(.leading, 8)
                .padding(.vertical, 7)
                .submitLabel(.send)
                .onSubmit {
                    dismissKeyboard()
                    Task { await store.sendCurrentPrompt() }
                }

                if store.activeRunState == .running {
                    Button {
                        Task { await store.cancelActiveRun() }
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 12.5, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 34, height: 34)
                            .background(AgyTheme.danger, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("中止生成")
                } else {
                    let canSend = !store.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        || !store.pendingAttachments.isEmpty
                    Button {
                        dismissKeyboard()
                        if isShowingModelPicker {
                            withAnimation(.snappy(duration: 0.18)) { isShowingModelPicker = false }
                        }
                        Task { await store.sendCurrentPrompt() }
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 15, weight: .bold))
                            .foregroundStyle(canSend ? .white : AgyTheme.subtleText)
                            .frame(width: 34, height: 34)
                            .background(
                                canSend ? AgyTheme.accent : AgyTheme.elevatedSurface,
                                in: Circle()
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .scaleEffect(canSend ? 1.0 : 0.94)
                    .animation(.spring(response: 0.22, dampingFraction: 0.78), value: canSend)
                    .accessibilityLabel("发送指令")
                }
            }

            HStack(spacing: isComposerFocused ? 3 : 5) {
                composerIconButton(systemImage: "at", label: "引用上下文") {
                    isShowingModelPicker = false
                    isShowingMentionSheet = true
                    AgyHaptics.lightTap()
                }
                composerIconButton(systemImage: "slash.circle", label: "Skills 与命令") {
                    isShowingModelPicker = false
                    isShowingSlashSheet = true
                    AgyHaptics.lightTap()
                }
                let hasPendingImages = !store.pendingAttachments.isEmpty
                PhotosPicker(selection: $selectedPhotoItems, maxSelectionCount: 4, matching: .images) {
                    Image(systemName: "photo")
                        .font(.system(size: 14.5, weight: .medium))
                        .foregroundStyle(hasPendingImages ? AgyTheme.accent : Color.primary.opacity(0.76))
                        .frame(width: 30, height: 30)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("上传图片")

                composerIconButton(
                    systemImage: store.isRecordingVoice ? "waveform.circle.fill" : "mic",
                    label: "语音输入",
                    tint: store.isRecordingVoice ? AgyTheme.danger : nil
                ) {
                    isShowingModelPicker = false
                    store.toggleVoiceDictation()
                }

                if isComposerFocused {
                    Button {
                        dismissKeyboard()
                    } label: {
                        Image(systemName: "keyboard.chevron.compact.down")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(AgyTheme.accent)
                            .frame(width: 30, height: 28)
                            .background(AgyTheme.accent.opacity(0.14), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("收起键盘")
                    .transition(.scale.combined(with: .opacity))
                }

                Spacer(minLength: 4)

                // Single-line locked Model & Effort pill — never wraps even for Hydrogen + medium!
                let modelTint = ModelDisplayStyle.accent(for: store.selectedModel)
                Button {
                    dismissKeyboard()
                    withAnimation(.spring(response: 0.26, dampingFraction: 0.84)) {
                        isShowingModelPicker.toggle()
                    }
                    AgyHaptics.lightTap()
                } label: {
                    HStack(spacing: 4.5) {
                        Circle()
                            .fill(modelTint)
                            .frame(width: 5.5, height: 5.5)
                        Text(ModelDisplayStyle.shortModelName(store.selectedModel))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                        Text(ModelDisplayStyle.shortEffortLabel(store.selectedEffort))
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(AgyTheme.subtleText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.system(size: 8, weight: .bold))
                            .foregroundStyle(AgyTheme.subtleText.opacity(0.85))
                            .rotationEffect(.degrees(isShowingModelPicker ? 180 : 0))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        isShowingModelPicker
                            ? modelTint.opacity(0.14)
                            : AgyTheme.elevatedSurface,
                        in: Capsule()
                    )
                    .overlay(
                        Capsule()
                            .strokeBorder(
                                isShowingModelPicker ? modelTint.opacity(0.45) : AgyTheme.hairline,
                                lineWidth: 0.85
                            )
                    )
                    .fixedSize(horizontal: true, vertical: false)
                }
                .buttonStyle(.plain)
                .layoutPriority(1)
                .accessibilityLabel("选择模型与推理深度")
                .accessibilityValue("\(store.selectedModel)，\(store.selectedEffort)")
            }
            .animation(.snappy(duration: 0.2), value: isComposerFocused)
        }
        .padding(.horizontal, cornerRadius > 28 ? 16 : 12)
        .padding(.vertical, cornerRadius > 28 ? 11 : 10)
        .agyFloatingGlass(interactive: false, cornerRadius: cornerRadius)
    }

    private func composerIconButton(systemImage: String, label: String, tint: Color? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 14.5, weight: .medium))
                .foregroundStyle(tint ?? .primary.opacity(0.76))
                .frame(width: 30, height: 30)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func shortModelName(_ name: String) -> String {
        ModelDisplayStyle.shortModelName(name)
    }
}

// MARK: - Model Display Helpers & Custom Liquid Glass Model/Effort Popover

enum ModelDisplayStyle {
    static func shortModelName(_ name: String) -> String {
        if name.localizedCaseInsensitiveContains("Neon") { return "Neon" }
        if name.localizedCaseInsensitiveContains("Carbon") { return "Carbon" }
        if name.localizedCaseInsensitiveContains("Hydrogen") { return "Hydrogen" }
        if name.localizedCaseInsensitiveContains("Helium") { return "Helium" }
        if name.localizedCaseInsensitiveContains("Opus") { return "Opus" }
        if name.localizedCaseInsensitiveContains("Sonnet") { return "Sonnet" }
        let cleaned = name
            .replacingOccurrences(of: "Gemini ", with: "")
            .replacingOccurrences(of: "Claude ", with: "")
            .trimmingCharacters(in: .whitespaces)
        return String(cleaned.prefix(10))
    }

    static func shortEffortLabel(_ effort: String) -> String {
        switch effort.lowercased() {
        case "medium": return "med"
        case "low": return "low"
        case "high": return "high"
        case "xhigh": return "xhigh"
        default: return String(effort.prefix(5))
        }
    }

    static func effortSegmentTitle(_ effort: String) -> String {
        switch effort.lowercased() {
        case "low": return "Low"
        case "medium": return "Med"
        case "high": return "High"
        case "xhigh": return "XHigh"
        default: return effort.capitalized
        }
    }

    static func tierBadge(for name: String) -> String {
        let lower = name.lowercased()
        if lower.contains("neon") || lower.contains("opus") { return "Flagship" }
        if lower.contains("carbon") || lower.contains("sonnet") { return "Balanced" }
        if lower.contains("hydrogen") { return "Reasoning" }
        if lower.contains("helium") || lower.contains("flash") { return "Fast" }
        return "Model"
    }

    static func accent(for name: String) -> Color {
        let lower = name.lowercased()
        if lower.contains("neon") { return AgyTheme.accent }
        if lower.contains("carbon") { return Color(red: 0.56, green: 0.45, blue: 0.96) }
        if lower.contains("hydrogen") { return Color(red: 0.92, green: 0.62, blue: 0.22) }
        if lower.contains("helium") { return Color(red: 0.16, green: 0.72, blue: 0.58) }
        return AgyTheme.accent
    }
}

struct LiquidGlassModelPickerPopover: View {
    let models: [String]
    @Binding var selectedModel: String
    @Binding var selectedEffort: String
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Namespace private var effortThumbNS

    private let efforts = ["low", "medium", "high", "xhigh"]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Compact Model List — refined 12.5pt typography & illuminated focus-dot capsule (zero checkmarks)
            VStack(spacing: 3) {
                ForEach(models, id: \.self) { model in
                    modelRow(model)
                }
            }

            Rectangle()
                .fill(AgyTheme.hairline)
                .frame(height: 0.6)
                .padding(.horizontal, 4)

            // Reasoning Effort — sleek 4-stop sliding liquid-glass segmented bar
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("思考深度")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(AgyTheme.subtleText)
                    Spacer()
                    Button {
                        onDismiss()
                    } label: {
                        Text("完成")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(ModelDisplayStyle.accent(for: selectedModel))
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 4)

                HStack(spacing: 3) {
                    ForEach(efforts, id: \.self) { effort in
                        effortSegmentButton(effort)
                    }
                }
                .padding(3)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(AgyTheme.elevatedSurface.opacity(colorScheme == .dark ? 0.52 : 0.65))
                )
            }
        }
        .padding(10)
        .frame(width: 262)
        .agyFloatingGlass(interactive: false, cornerRadius: 22)
        .shadow(
            color: .black.opacity(colorScheme == .dark ? 0.44 : 0.14),
            radius: 22,
            x: 0,
            y: 10
        )
    }

    @ViewBuilder
    private func modelRow(_ model: String) -> some View {
        let isSelected = selectedModel == model
        let tint = ModelDisplayStyle.accent(for: model)
        let rowFill: Color = isSelected ? tint.opacity(colorScheme == .dark ? 0.18 : 0.11) : .clear
        let rowStroke: Color = isSelected ? tint.opacity(colorScheme == .dark ? 0.42 : 0.28) : .clear
        let titleColor: Color = isSelected ? Color.primary : Color.primary.opacity(0.76)

        Button {
            withAnimation(.snappy(duration: 0.2)) {
                selectedModel = model
            }
            AgyHaptics.selection()
        } label: {
            HStack(spacing: 9) {
                ZStack {
                    if isSelected {
                        Circle()
                            .fill(tint.opacity(colorScheme == .dark ? 0.30 : 0.22))
                            .frame(width: 14, height: 14)
                    }
                    Circle()
                        .fill(isSelected ? tint : AgyTheme.subtleText.opacity(0.32))
                        .frame(width: isSelected ? 6.5 : 5, height: isSelected ? 6.5 : 5)
                }
                .frame(width: 14, height: 14)

                Text(model)
                    .font(.system(size: 12.5, weight: isSelected ? .semibold : .medium))
                    .foregroundStyle(titleColor)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 8)

                Text(ModelDisplayStyle.tierBadge(for: model))
                    .font(.system(size: 10, weight: isSelected ? .semibold : .medium, design: .monospaced))
                    .foregroundStyle(isSelected ? tint : AgyTheme.subtleText.opacity(0.78))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(rowFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(rowStroke, lineWidth: 0.8)
            )
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func effortSegmentButton(_ effort: String) -> some View {
        let isSelected = selectedEffort == effort
        let activeTint = ModelDisplayStyle.accent(for: selectedModel)
        Button {
            withAnimation(.spring(response: 0.24, dampingFraction: 0.82)) {
                selectedEffort = effort
            }
            AgyHaptics.selection()
        } label: {
            Text(ModelDisplayStyle.effortSegmentTitle(effort))
                .font(.system(size: 11, weight: isSelected ? .semibold : .medium, design: .monospaced))
                .foregroundStyle(isSelected ? activeTint : AgyTheme.subtleText)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
                .background {
                    if isSelected {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(activeTint.opacity(colorScheme == .dark ? 0.22 : 0.13))
                            .overlay(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .strokeBorder(activeTint.opacity(0.35), lineWidth: 0.75)
                            )
                            .matchedGeometryEffect(id: "effortThumb", in: effortThumbNS)
                    }
                }
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Live Execution Pulse Card (Zero-Latency Feedback + Live Timer)

private struct LiveExecutionPulseCard: View {
    let focusText: String
    let modelLabel: String
    let startedAt: Date
    @State private var pulse = false

    var body: some View {
        TimelineView(.periodic(from: startedAt, by: 0.2)) { context in
            let elapsed = max(0, context.date.timeIntervalSince(startedAt))
            HStack(spacing: 11) {
                ZStack {
                    Circle()
                        .fill(AgyTheme.accent.opacity(pulse ? 0.22 : 0.08))
                        .frame(width: 28, height: 28)
                        .scaleEffect(pulse ? 1.16 : 0.92)
                    AgyMarkGlyph(size: 14, tint: AgyTheme.accent)
                }
                .animation(.easeInOut(duration: 1.1).repeatForever(autoreverses: true), value: pulse)

                VStack(alignment: .leading, spacing: 2) {
                    Text(focusText)
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Text(modelLabel)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(AgyTheme.subtleText)
                }

                Spacer()

                Text(String(format: "%.1fs", elapsed))
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(AgyTheme.accent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(AgyTheme.accent.opacity(0.12), in: Capsule())
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 11)
            .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(AgyTheme.accent.opacity(0.28), lineWidth: 1)
            )
        }
        .onAppear { pulse = true }
    }
}

// MARK: - Isolated High-FPS Message Stream (Zero Invalidation from Composer Typing)

private struct ChatMessageStreamView<EmptyHero: View>: View {
    @Bindable var store: AgyAppStore
    let topContentClearance: CGFloat
    let bottomContentClearance: CGFloat
    @Binding var userScrolledUp: Bool
    let onDismissKeyboard: () -> Void
    @ViewBuilder let emptyHero: () -> EmptyHero

    @State private var lastAutoScrollAt: ContinuousClock.Instant = .now - .seconds(1)

    private func shortModelName(_ name: String) -> String {
        if name.contains("Neon") { return "Neon" }
        if name.contains("Carbon") { return "Carbon" }
        if name.contains("Hydrogen") { return "Hydrogen" }
        if name.contains("Helium") { return "Helium" }
        return String(name.prefix(12))
    }

    var body: some View {
        let lastTurnId = store.turns.last?.id
        let isRunning = store.activeRunState == .running

        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    if store.turns.isEmpty && !store.activeRunState.isActive {
                        emptyHero()
                    } else {
                        ForEach(store.turns) { turn in
                            ChatTurnView(
                                turn: turn,
                                isStreaming: isRunning && turn.id == lastTurnId,
                                isHandingOff: store.isHandingOffConversation,
                                loadImage: { path in
                                    await store.loadChatAttachmentImage(path: path)
                                },
                                onOpenFile: { path in
                                    onDismissKeyboard()
                                    store.openFilePreview(path: path)
                                },
                                onHandoff: { convId, prompt in
                                    onDismissKeyboard()
                                    Task {
                                        await store.handoffLockedConversation(
                                            sourceConversationId: convId,
                                            pendingPrompt: prompt
                                        )
                                    }
                                }
                            )
                            .equatable()
                            .id(turn.id)
                        }

                        if isRunning {
                            LiveExecutionPulseCard(
                                focusText: store.activeFocusText,
                                modelLabel: "\(shortModelName(store.selectedModel)) · \(store.selectedEffort)",
                                startedAt: store.activeRunStartedAt ?? Date()
                            )
                            .transition(.opacity.combined(with: .move(edge: .bottom)))
                            .id("LIVE_PULSE")
                        }
                    }

                    Color.clear.frame(height: 16).id("BOTTOM_ANCHOR")
                }
                .padding(.horizontal, 16)
                .padding(.top, topContentClearance)
                .padding(.bottom, bottomContentClearance)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .onTapGesture {
                    onDismissKeyboard()
                }
            }
            .environment(\.openURL, OpenURLAction { url in
                if store.handleFilePreviewURL(url) {
                    onDismissKeyboard()
                    return .handled
                }
                return .systemAction
            })
            .ignoresSafeArea(.container, edges: .all)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: store.activeConversationId) { _, _ in
                userScrolledUp = false
            }
            .onChange(of: store.turns.count) { _, _ in
                if !userScrolledUp {
                    withAnimation(.easeOut(duration: 0.18)) {
                        proxy.scrollTo("BOTTOM_ANCHOR", anchor: .bottom)
                    }
                    lastAutoScrollAt = .now
                }
            }
            // O(1) revision check (replaces O(N) String.count grapheme scan) + 90ms scroll throttle
            .onChange(of: store.turns.last?.revision ?? 0) { _, _ in
                guard !userScrolledUp else { return }
                let now = ContinuousClock.now
                if (now - lastAutoScrollAt) >= .milliseconds(90) {
                    lastAutoScrollAt = now
                    proxy.scrollTo("BOTTOM_ANCHOR", anchor: .bottom)
                }
            }
            .onChange(of: store.activeRunState) { _, newState in
                if newState == .running && !userScrolledUp {
                    withAnimation(.easeOut(duration: 0.18)) {
                        proxy.scrollTo("BOTTOM_ANCHOR", anchor: .bottom)
                    }
                    lastAutoScrollAt = .now
                }
            }
        }
    }
}

// MARK: - Refined Turn View (Satin Graphite User Bubble with Clickable File Refs + Editorial Assistant Flow)

private struct ChatTurnView: View, Equatable {
    let turn: ChatTurn
    let isStreaming: Bool
    let isHandingOff: Bool
    let loadImage: (String) async -> UIImage?
    let onOpenFile: (String) -> Void
    let onHandoff: (String, String) -> Void
    @State private var isUserTextExpanded = false

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.turn == rhs.turn
            && lhs.isStreaming == rhs.isStreaming
            && lhs.isHandingOff == rhs.isHandingOff
    }

    private var isLongUserMessage: Bool {
        turn.isLongUserMessage
    }

    var body: some View {
        if turn.role == .user {
            let hasImages = !turn.attachments.isEmpty || !turn.localPreviewImages.isEmpty
            let hasText = !turn.userText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            VStack(alignment: .trailing, spacing: 6) {
                if !turn.references.isEmpty {
                    HStack(spacing: 5) {
                        ForEach(turn.references) { ref in
                            Button {
                                if ref.kind == "file" {
                                    onOpenFile(ref.value)
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    if ref.kind == "file" {
                                        Image(systemName: "doc.text")
                                            .font(.system(size: 9.5, weight: .semibold))
                                    }
                                    Text(ref.displayLabel)
                                        .font(AgyTheme.monoSmall)
                                }
                                .foregroundStyle(AgyTheme.accent)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3.5)
                                .background(AgyTheme.accent.opacity(0.12), in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if hasImages {
                    ChatMessageImageStrip(
                        attachments: turn.attachments,
                        localPreviews: turn.localPreviewImages,
                        loadImage: loadImage,
                        onTapPath: { path in
                            onOpenFile(path)
                        }
                    )
                }

                if hasText || !hasImages {
                    HStack(alignment: .bottom, spacing: 6) {
                        Spacer(minLength: 44)
                        if turn.isPendingOutbox {
                            Image(systemName: "clock")
                                .font(.caption2)
                                .foregroundStyle(AgyTheme.subtleText)
                        }
                        VStack(alignment: .leading, spacing: 8) {
                            Text(turn.userText)
                                .font(AgyTheme.bodyFont)
                                .lineSpacing(3.5)
                                .foregroundStyle(.primary)
                                .lineLimit(isLongUserMessage && !isUserTextExpanded ? 6 : nil)
                                .textSelection(.enabled)

                            if isLongUserMessage {
                                Button {
                                    withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                                        isUserTextExpanded.toggle()
                                    }
                                    AgyHaptics.lightTap()
                                } label: {
                                    HStack(spacing: 4) {
                                        Text(isUserTextExpanded ? "收起" : "展开全部 (\(turn.userLineCount) 行)")
                                            .font(.system(size: 11.5, weight: .medium))
                                        Image(systemName: isUserTextExpanded ? "chevron.up" : "chevron.down")
                                            .font(.system(size: 9.5, weight: .semibold))
                                    }
                                    .foregroundStyle(AgyTheme.accent)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 15)
                        .padding(.vertical, 11)
                        .background(
                            AgyTheme.userBubbleFill,
                            in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .strokeBorder(AgyTheme.userBubbleStroke, lineWidth: 0.9)
                        )
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        } else {
            VStack(alignment: .leading, spacing: 8) {
                if !turn.segments.isEmpty {
                    let lastSegId = turn.segments.last?.id
                    ForEach(turn.segments) { segment in
                        switch segment {
                        case let .thinking(_, _, text, completed):
                            ThinkingDisclosureView(
                                text: text,
                                isCompleted: completed || !isStreaming || segment.id != lastSegId
                            )
                            .equatable()

                        case let .toolGroup(_, _, tools):
                            ToolTimelineView(tools: tools, onOpenFile: onOpenFile)
                                .equatable()

                        case let .steps(_, items):
                            TaskStepsChecklistCard(items: items)
                                .equatable()

                        case let .markdown(segId, _, text, completed):
                            if !text.isEmpty {
                                StreamingMarkdownView(
                                    markdown: text,
                                    turnId: segId,
                                    isStreaming: isStreaming && !completed && segment.id == lastSegId
                                )
                                .equatable()
                            }

                        case let .notice(_, notice):
                            SyncNoticeCard(
                                notice: notice,
                                isHandingOff: isHandingOff,
                                onHandoff: onHandoff
                            )
                            .equatable()
                        }
                    }
                } else {
                    // Graceful fallback for any pre-v2 locally cached turn without segments
                    ExecutionProcessDisclosureBar(
                        thinkingText: turn.thinkingText,
                        thinkingCompleted: turn.thinkingCompleted,
                        tools: turn.toolCalls,
                        isRunning: isStreaming,
                        onOpenFile: onOpenFile
                    )
                    .equatable()

                    if !turn.assistantMarkdown.isEmpty || isStreaming {
                        StreamingMarkdownView(
                            markdown: turn.assistantMarkdown,
                            turnId: turn.id,
                            isStreaming: isStreaming && !turn.assistantCompleted
                        )
                        .equatable()
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: - Bidirectional Chat Image Strip (Instant Local Preview + Authenticated Bridge Remote Image)

private struct ChatMessageImageStrip: View {
    let attachments: [MessageAttachment]
    let localPreviews: [PendingImageAttachment]
    let loadImage: (String) async -> UIImage?
    let onTapPath: (String) -> Void

    private var imageAttachments: [MessageAttachment] {
        attachments.filter { $0.mimeType.hasPrefix("image/") || $0.path != nil }
    }

    var body: some View {
        let remoteList = imageAttachments
        let useLocal = !localPreviews.isEmpty
        let totalCount = useLocal ? localPreviews.count : remoteList.count

        if totalCount == 1 {
            HStack {
                Spacer(minLength: 44)
                if useLocal, let first = localPreviews.first {
                    let remotePath = remoteList.first?.path
                    localImageCard(first, maxW: 224, maxH: 204, tapPath: remotePath)
                } else if let first = remoteList.first {
                    RemoteAttachmentThumbnailView(
                        attachment: first,
                        maxW: 224,
                        maxH: 204,
                        loadImage: loadImage,
                        onTapPath: onTapPath
                    )
                }
            }
        } else if totalCount > 1 {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    if useLocal {
                        ForEach(Array(localPreviews.enumerated()), id: \.element.id) { idx, item in
                            let matchedPath = idx < remoteList.count ? remoteList[idx].path : nil
                            localImageCard(item, maxW: 132, maxH: 132, tapPath: matchedPath)
                        }
                    } else {
                        ForEach(remoteList) { att in
                            RemoteAttachmentThumbnailView(
                                attachment: att,
                                maxW: 132,
                                maxH: 132,
                                loadImage: loadImage,
                                onTapPath: onTapPath
                            )
                        }
                    }
                }
            }
            .frame(maxWidth: 300, alignment: .trailing)
        }
    }

    @ViewBuilder
    private func localImageCard(_ item: PendingImageAttachment, maxW: CGFloat, maxH: CGFloat, tapPath: String?) -> some View {
        let content = Group {
            if let data = item.rawData, let uiImage = UIImage(data: data) {
                Image(uiImage: uiImage)
                    .resizable()
                    .scaledToFill()
                    .frame(maxWidth: maxW, maxHeight: maxH)
                    .clipped()
            } else {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(AgyTheme.elevatedSurface)
                    .frame(width: min(maxW, 140), height: min(maxH, 110))
                    .overlay(Image(systemName: "photo").foregroundStyle(AgyTheme.subtleText))
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(AgyTheme.hairline, lineWidth: 0.85)
        )

        if let tapPath {
            Button {
                onTapPath(tapPath)
            } label: {
                content
            }
            .buttonStyle(.plain)
        } else {
            content
        }
    }
}

private struct RemoteAttachmentThumbnailView: View {
    let attachment: MessageAttachment
    let maxW: CGFloat
    let maxH: CGFloat
    let loadImage: (String) async -> UIImage?
    let onTapPath: (String) -> Void

    @State private var loadedImage: UIImage?
    @State private var didAttemptLoad = false

    var body: some View {
        Button {
            if let path = attachment.path, !path.isEmpty {
                onTapPath(path)
            }
        } label: {
            Group {
                if let img = loadedImage {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFill()
                        .frame(maxWidth: maxW, maxHeight: maxH)
                        .clipped()
                } else {
                    ZStack {
                        AgyTheme.elevatedSurface
                        if didAttemptLoad {
                            VStack(spacing: 4) {
                                Image(systemName: "photo")
                                    .font(.system(size: 16))
                                    .foregroundStyle(AgyTheme.subtleText)
                                Text(attachment.fileName)
                                    .font(.system(size: 10))
                                    .foregroundStyle(AgyTheme.subtleText)
                                    .lineLimit(1)
                                    .padding(.horizontal, 8)
                            }
                        } else {
                            ProgressView()
                                .controlSize(.small)
                        }
                    }
                    .frame(width: min(maxW, 156), height: min(maxH, 120))
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(AgyTheme.hairline, lineWidth: 0.85)
            )
        }
        .buttonStyle(.plain)
        .task(id: attachment.path ?? attachment.id) {
            guard loadedImage == nil, let path = attachment.path, !path.isEmpty else {
                didAttemptLoad = true
                return
            }
            loadedImage = await loadImage(path)
            didAttemptLoad = true
        }
    }
}
