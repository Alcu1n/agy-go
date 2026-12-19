import SwiftUI
import UIKit

/// Streamlined Monolith Squircle Pairing Sheet:
/// Zero filler prose, concentric continuous superellipses throughout.
public struct PairingSheetView: View {
    @Bindable var store: AgyAppStore
    @Environment(\.dismiss) private var dismiss

    @State private var manualHost: String = ""
    @State private var manualPort: String = "47831"
    @State private var pairingCodeDigits: String = ""
    @State private var qrJsonInput: String = ""
    @State private var clipboardPairingPayload: String?
    @State private var clipboardHostHint: String = "Mac"
    @State private var isShowingScanner = false
    @State private var isShowingCodeEntry = false
    @State private var isShowingAdvanced = false
    @State private var isPairing = false
    @State private var pairedSuccessHostName: String?
    @State private var errorMessage: String?
    @State private var presentedAuthURL: URL?
    @State private var awaitingUserTailscaleAuth = false
    @State private var radarPulse = false

    @FocusState private var isCodeFieldFocused: Bool

    private var ts: EmbeddedTailscaleManager {
        store.transport.embeddedTailscale
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                AgyTheme.canvas.ignoresSafeArea()

                if let hostName = pairedSuccessHostName {
                    successConfirmationView(hostName: hostName)
                        .transition(.opacity.combined(with: .scale(scale: 0.94)))
                } else {
                    ScrollView {
                        VStack(spacing: 16) {
                            heroHeader

                            if let clipPayload = clipboardPairingPayload {
                                clipboardBanner(payload: clipPayload)
                                    .transition(.move(edge: .top).combined(with: .opacity))
                            }

                            nearbyMacsSection

                            quickMethodGrid

                            if isShowingCodeEntry {
                                pinCodeCard
                                    .transition(.opacity.combined(with: .move(edge: .top)))
                            }

                            if let errorMessage {
                                errorBanner(errorMessage)
                                    .transition(.opacity)
                            }

                            tailscaleRemoteSection

                            advancedManualFoldout
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 4)
                        .padding(.bottom, 32)
                    }
                    .scrollDismissesKeyboard(.interactively)
                    .onTapGesture {
                        isCodeFieldFocused = false
                    }
                }
            }
            .animation(.spring(response: 0.34, dampingFraction: 0.84), value: pairedSuccessHostName)
            .animation(.spring(response: 0.3, dampingFraction: 0.84), value: isShowingCodeEntry)
            .animation(.easeOut(duration: 0.2), value: store.transport.discoveredHosts)
            .animation(.easeOut(duration: 0.2), value: clipboardPairingPayload)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(AgyTheme.canvas, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                        .foregroundStyle(AgyTheme.subtleText)
                }
            }
            .onAppear {
                store.transport.startBonjourDiscovery()
                radarPulse = true
                inspectClipboardForPairing()
                if let first = store.transport.discoveredHosts.first {
                    manualHost = first.connectableHost
                    if let p = first.httpPort { manualPort = String(p) }
                }
            }
            .onChange(of: store.transport.discoveredHosts) { _, hosts in
                if manualHost.isEmpty, let first = hosts.first {
                    manualHost = first.connectableHost
                    if let p = first.httpPort { manualPort = String(p) }
                }
            }
            .onChange(of: ts.authURL) { _, newURL in
                if awaitingUserTailscaleAuth, let newURL {
                    awaitingUserTailscaleAuth = false
                    presentedAuthURL = newURL
                }
            }
            .sheet(isPresented: $isShowingScanner) {
                QRCodeScannerSheet { scanned in
                    Task { await pairFromAnyPayload(scanned) }
                }
            }
            .sheet(item: $presentedAuthURL) { url in
                TailscaleSafariAuthSheet(url: url)
                    .ignoresSafeArea()
            }
        }
    }

    // MARK: - Hero (Zero Filler Prose)

    private var heroHeader: some View {
        VStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(AgyTheme.accent.opacity(0.12))
                    .frame(width: 62, height: 62)
                    .overlay(
                        RoundedRectangle(cornerRadius: 20, style: .continuous)
                            .strokeBorder(AgyTheme.accent.opacity(0.22), lineWidth: 1)
                    )
                AgyMarkGlyph(size: 28, tint: AgyTheme.accent)
            }

            Text("连接 Mac")
                .font(.system(size: 24, weight: .bold))
                .tracking(-0.4)
                .foregroundStyle(.primary)
        }
        .padding(.top, 4)
        .padding(.bottom, 4)
    }

    // MARK: - Smart Clipboard Detection Banner

    private func clipboardBanner(payload: String) -> some View {
        Button {
            Task { await pairFromAnyPayload(payload) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "doc.on.clipboard.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(AgyTheme.accent)
                    .frame(width: 36, height: 36)
                    .background(AgyTheme.accent.opacity(0.13), in: RoundedRectangle(cornerRadius: 11, style: .continuous))

                VStack(alignment: .leading, spacing: 1) {
                    Text(clipboardHostHint)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(.primary)
                    Text("剪贴板配对链接")
                        .font(.system(size: 12))
                        .foregroundStyle(AgyTheme.subtleText)
                }

                Spacer()

                if isPairing {
                    ProgressView().controlSize(.small)
                } else {
                    Text("连接")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(AgyTheme.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
            .padding(14)
            .agySquircle(radius: 22, stroke: AgyTheme.accent.opacity(0.35))
        }
        .buttonStyle(.plain)
        .disabled(isPairing)
    }

    // MARK: - Nearby Mac Discovery

    private var nearbyMacsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("附近的 Mac")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(AgyTheme.subtleText)
                .padding(.horizontal, 4)

            if store.transport.discoveredHosts.isEmpty {
                HStack(spacing: 13) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .stroke(AgyTheme.accent.opacity(0.32), lineWidth: 1.4)
                            .frame(width: 38, height: 38)
                            .scaleEffect(radarPulse ? 1.24 : 0.84)
                            .opacity(radarPulse ? 0 : 0.85)
                            .animation(.easeOut(duration: 1.8).repeatForever(autoreverses: false), value: radarPulse)
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(AgyTheme.accent.opacity(0.13))
                            .frame(width: 38, height: 38)
                        Image(systemName: "wave.3.right")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(AgyTheme.accent)
                    }
                    .frame(width: 40, height: 40)

                    Text("正在搜索局域网…")
                        .font(.system(size: 14.5, weight: .medium))
                        .foregroundStyle(.primary)

                    Spacer()
                }
                .padding(14)
                .agySquircle(radius: 22)
            } else {
                VStack(spacing: 10) {
                    ForEach(store.transport.discoveredHosts) { discovered in
                        HStack(spacing: 12) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 13, style: .continuous)
                                    .fill(AgyTheme.accent.opacity(0.13))
                                    .frame(width: 42, height: 42)
                                Image(systemName: "desktopcomputer")
                                    .font(.system(size: 18, weight: .medium))
                                    .foregroundStyle(AgyTheme.accent)
                            }

                            VStack(alignment: .leading, spacing: 2) {
                                Text(discovered.displayName)
                                    .font(.system(size: 15.5, weight: .semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(AgyTheme.success)
                                        .frame(width: 6, height: 6)
                                    Text(discovered.connectableHost)
                                        .font(AgyTheme.monoSmall)
                                        .foregroundStyle(AgyTheme.subtleText)
                                        .lineLimit(1)
                                }
                            }

                            Spacer(minLength: 6)

                            Button {
                                manualHost = discovered.connectableHost
                                if let p = discovered.httpPort { manualPort = String(p) }
                                Task {
                                    await quickPairDirect(
                                        host: discovered.connectableHost,
                                        port: discovered.httpPort ?? 47831,
                                        friendlyName: discovered.displayName,
                                        preferEmbeddedTailscale: false
                                    )
                                }
                            } label: {
                                Group {
                                    if isPairing {
                                        ProgressView()
                                            .tint(.white)
                                            .controlSize(.small)
                                    } else {
                                        Text("连接")
                                            .font(.system(size: 13.5, weight: .semibold))
                                            .foregroundStyle(.white)
                                    }
                                }
                                .frame(width: 64, height: 34)
                                .background(AgyTheme.accent, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .disabled(isPairing)
                        }
                        .padding(14)
                        .agySquircle(radius: 22)
                    }
                }
            }
        }
    }

    // MARK: - Side-by-Side Superellipse Tiles

    private var quickMethodGrid: some View {
        HStack(spacing: 12) {
            methodTile(
                icon: "qrcode.viewfinder",
                title: "扫一扫",
                isActive: false
            ) {
                AgyHaptics.lightTap()
                isShowingScanner = true
            }

            methodTile(
                icon: "number.square",
                title: "6 位配对码",
                isActive: isShowingCodeEntry
            ) {
                AgyHaptics.selection()
                isShowingCodeEntry.toggle()
                if isShowingCodeEntry {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        isCodeFieldFocused = true
                    }
                }
            }
        }
    }

    private func methodTile(
        icon: String,
        title: String,
        isActive: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 11) {
                Image(systemName: icon)
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(isActive ? .white : AgyTheme.accent)
                    .frame(width: 38, height: 38)
                    .background(
                        isActive ? AgyTheme.accent : AgyTheme.accent.opacity(0.12),
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )

                Text(title)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                Spacer(minLength: 0)
            }
            .padding(12)
            .agySquircle(
                radius: 20,
                stroke: isActive ? AgyTheme.accent.opacity(0.65) : AgyTheme.hairline,
                lineWidth: isActive ? 1.5 : 1
            )
        }
        .buttonStyle(.plain)
    }

    // MARK: - 6-Digit PIN Entry (Concentric Superellipses)

    private var pinCodeCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            ZStack {
                TextField("", text: Binding(
                    get: { pairingCodeDigits },
                    set: { newValue in
                        let digits = String(newValue.filter(\.isNumber).prefix(6))
                        pairingCodeDigits = digits
                        if digits.count == 6 && !isPairing {
                            Task { await submitPairingCode() }
                        }
                    }
                ))
                .keyboardType(.numberPad)
                .textContentType(.oneTimeCode)
                .focused($isCodeFieldFocused)
                .opacity(0.01)
                .frame(height: 52)

                HStack(spacing: 8) {
                    ForEach(0..<6, id: \.self) { idx in
                        let char = idx < pairingCodeDigits.count
                            ? String(pairingCodeDigits[pairingCodeDigits.index(pairingCodeDigits.startIndex, offsetBy: idx)])
                            : ""
                        let isFocusedSlot = idx == pairingCodeDigits.count && isCodeFieldFocused

                        Text(char)
                            .font(.system(size: 22, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity)
                            .frame(height: 52)
                            .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 13, style: .continuous)
                                    .strokeBorder(
                                        isFocusedSlot ? AgyTheme.accent : AgyTheme.hairline,
                                        lineWidth: isFocusedSlot ? 1.6 : 1
                                    )
                            )
                    }
                }
                .contentShape(Rectangle())
                .onTapGesture {
                    isCodeFieldFocused = true
                }
            }

            HStack(spacing: 8) {
                TextField("Mac IP", text: $manualHost)
                    .font(AgyTheme.monoSmall)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 11)
                    .padding(.vertical, 9)
                    .background(AgyTheme.elevatedSurface.opacity(0.75), in: RoundedRectangle(cornerRadius: 11, style: .continuous))

                Button {
                    Task { await submitPairingCode() }
                } label: {
                    Group {
                        if isPairing {
                            ProgressView().tint(.white).controlSize(.small)
                        } else {
                            Text("配对")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.white)
                        }
                    }
                    .frame(width: 60, height: 36)
                    .background(
                        (pairingCodeDigits.count == 6 ? AgyTheme.accent : AgyTheme.accent.opacity(0.35)),
                        in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                    )
                }
                .buttonStyle(.plain)
                .disabled(pairingCodeDigits.count != 6 || isPairing)
            }
        }
        .padding(14)
        .agySquircle(radius: 22)
    }

    // MARK: - Tailscale Remote

    private var tailscaleRemoteSection: some View {
        VStack(spacing: 0) {
            if !ts.state.isBusyOrRunning {
                Button {
                    awaitingUserTailscaleAuth = true
                    Task {
                        AgyHaptics.mediumTap()
                        await ts.start()
                    }
                } label: {
                    HStack(spacing: 12) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 11, style: .continuous)
                                .fill(AgyTheme.accent.opacity(0.12))
                                .frame(width: 36, height: 36)
                            Image(systemName: "network.badge.shield.half.filled")
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(AgyTheme.accent)
                        }
                        Text("Tailscale 远程连接")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(.primary)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .padding(14)
                }
                .buttonStyle(.plain)
            } else if let authURL = ts.authURL {
                Button {
                    presentedAuthURL = authURL
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "safari.fill")
                            .foregroundStyle(AgyTheme.accent)
                            .frame(width: 30)
                        Text("登录 Tailscale")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(.primary)
                        Spacer()
                        Image(systemName: "arrow.up.right")
                            .font(.caption)
                            .foregroundStyle(AgyTheme.accent)
                    }
                    .padding(14)
                }
                .buttonStyle(.plain)
            } else if !ts.isRunning {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    Text("正在接入 Tailscale…")
                        .font(.system(size: 14))
                        .foregroundStyle(AgyTheme.subtleText)
                    Spacer()
                }
                .padding(14)
            } else if ts.peers.isEmpty {
                HStack {
                    Text("Tailscale · \(ts.selfIPv4 ?? "在线")")
                        .font(AgyTheme.monoSmall)
                        .foregroundStyle(AgyTheme.subtleText)
                    Spacer()
                    Button("刷新") {
                        Task { await ts.refreshStatusNow() }
                    }
                    .font(.system(size: 13, weight: .semibold))
                }
                .padding(14)
            } else {
                ForEach(Array(ts.peers.filter { !$0.ipv4.isEmpty }.prefix(5).enumerated()), id: \.element.id) { index, peer in
                    if index > 0 {
                        Divider().overlay(AgyTheme.hairline).padding(.leading, 52)
                    }
                    Button {
                        manualHost = peer.ipv4
                        store.transport.tailscaleEngine = .embedded
                        Task {
                            await quickPairDirect(
                                host: peer.ipv4,
                                port: 47831,
                                friendlyName: peer.displayName,
                                preferEmbeddedTailscale: true
                            )
                        }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: peer.osIcon)
                                .foregroundStyle(peer.online ? AgyTheme.success : .secondary)
                                .frame(width: 28)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 5) {
                                    Text(peer.displayName)
                                        .font(.system(size: 14.5, weight: .medium))
                                        .foregroundStyle(.primary)
                                    Circle()
                                        .fill(peer.online ? AgyTheme.success : Color.secondary.opacity(0.35))
                                        .frame(width: 6, height: 6)
                                }
                                Text(peer.ipv4)
                                    .font(AgyTheme.monoSmall)
                                    .foregroundStyle(AgyTheme.subtleText)
                            }
                            Spacer()
                            Text("连接")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(AgyTheme.accent)
                        }
                        .padding(13)
                    }
                    .buttonStyle(.plain)
                    .disabled(isPairing)
                }
            }
        }
        .agySquircle(radius: 22)
    }

    // MARK: - Manual Foldout

    private var advancedManualFoldout: some View {
        VStack(spacing: 0) {
            Button {
                AgyHaptics.selection()
                withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                    isShowingAdvanced.toggle()
                }
            } label: {
                HStack {
                    Text("手动连接")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(AgyTheme.subtleText)
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(isShowingAdvanced ? 90 : 0))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 14)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isShowingAdvanced {
                VStack(spacing: 10) {
                    Divider().overlay(AgyTheme.hairline)

                    HStack(spacing: 8) {
                        TextField("IP / 主机名", text: $manualHost)
                            .font(AgyTheme.monoSmall)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

                        TextField("47831", text: $manualPort)
                            .font(AgyTheme.monoSmall)
                            .keyboardType(.numberPad)
                            .multilineTextAlignment(.center)
                            .frame(width: 68)
                            .padding(.vertical, 10)
                            .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    Button {
                        Task {
                            await quickPairDirect(
                                host: manualHost,
                                port: Int(manualPort) ?? 47831,
                                friendlyName: manualHost,
                                preferEmbeddedTailscale: false
                            )
                        }
                    } label: {
                        Text("直连配对")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(AgyTheme.accent)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 10)
                            .background(AgyTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(manualHost.trimmingCharacters(in: .whitespaces).isEmpty || isPairing)

                    Divider().overlay(AgyTheme.hairline)

                    TextEditor(text: $qrJsonInput)
                        .font(AgyTheme.monoSmall)
                        .frame(minHeight: 68)
                        .padding(6)
                        .scrollContentBackground(.hidden)
                        .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

                    Button {
                        Task { await pairFromAnyPayload(qrJsonInput) }
                    } label: {
                        Text("链接 / JSON 配对")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(AgyTheme.accent)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                    }
                    .buttonStyle(.plain)
                    .disabled(qrJsonInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isPairing)
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 14)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .agySquircle(radius: 20, fill: AgyTheme.surface.opacity(0.85))
    }

    // MARK: - Feedback Views

    private func errorBanner(_ text: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(AgyTheme.danger)
            Text(text)
                .font(.system(size: 13))
                .foregroundStyle(AgyTheme.danger)
                .fixedSize(horizontal: false, vertical: true)
            Spacer()
        }
        .padding(12)
        .agySquircle(radius: 16, fill: AgyTheme.danger.opacity(0.10), stroke: AgyTheme.danger.opacity(0.24))
    }

    private func successConfirmationView(hostName: String) -> some View {
        VStack(spacing: 14) {
            ZStack {
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .fill(AgyTheme.success.opacity(0.14))
                    .frame(width: 78, height: 78)
                Image(systemName: "checkmark")
                    .font(.system(size: 34, weight: .bold))
                    .foregroundStyle(AgyTheme.success)
            }
            Text("已连接")
                .font(.system(size: 22, weight: .bold))
            Text(hostName)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(AgyTheme.subtleText)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Actions

    private func inspectClipboardForPairing() {
        #if os(iOS)
        guard UIPasteboard.general.hasStrings,
              let raw = UIPasteboard.general.string,
              let parsed = PairingDeepLinkParser.parse(raw) else {
            return
        }
        clipboardPairingPayload = raw
        clipboardHostHint = parsed.hostName
        #endif
    }

    private func pairFromAnyPayload(_ raw: String) async {
        isPairing = true
        errorMessage = nil
        do {
            let parsed = PairingDeepLinkParser.parse(raw)
            try await store.pairWithQRString(raw, dismissSheet: false)
            await finishWithSuccess(parsed?.hostName ?? store.activeHost?.hostName ?? "Mac")
        } catch {
            errorMessage = error.localizedDescription
            AgyHaptics.error()
        }
        isPairing = false
    }

    private func submitPairingCode() async {
        isCodeFieldFocused = false
        isPairing = true
        errorMessage = nil
        let targetHost = manualHost.trimmingCharacters(in: .whitespacesAndNewlines)
        if targetHost.isEmpty, let discovered = store.transport.discoveredHosts.first {
            manualHost = discovered.connectableHost
        }
        do {
            try await store.pairWithCode(
                host: manualHost,
                port: Int(manualPort) ?? 47831,
                code: pairingCodeDigits,
                preferEmbeddedTailscale: manualHost.hasPrefix("100.") && store.transport.embeddedTailscale.isRunning,
                dismissSheet: false
            )
            await finishWithSuccess(store.activeHost?.hostName ?? "Mac")
        } catch {
            errorMessage = error.localizedDescription
            pairingCodeDigits = ""
            AgyHaptics.error()
        }
        isPairing = false
    }

    private func quickPairDirect(
        host: String,
        port: Int,
        friendlyName: String,
        preferEmbeddedTailscale: Bool
    ) async {
        isPairing = true
        errorMessage = nil
        let ok = await store.tryAutoConnectLocalBridge(
            host: host.trimmingCharacters(in: .whitespaces),
            port: port,
            preferEmbeddedTailscale: preferEmbeddedTailscale
        )
        isPairing = false
        if ok {
            await finishWithSuccess(store.activeHost?.hostName ?? friendlyName)
        } else {
            errorMessage = "无法连接 \(friendlyName)"
            AgyHaptics.error()
        }
    }

    private func finishWithSuccess(_ hostName: String) async {
        AgyHaptics.success()
        pairedSuccessHostName = hostName
        try? await Task.sleep(for: .milliseconds(650))
        dismiss()
    }
}
