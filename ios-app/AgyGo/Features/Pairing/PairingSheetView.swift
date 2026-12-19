import SwiftUI
import UIKit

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
                        VStack(spacing: 20) {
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
                        .padding(.horizontal, 18)
                        .padding(.top, 8)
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
                presentedAuthURL = newURL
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

    // MARK: - Hero

    private var heroHeader: some View {
        VStack(spacing: 12) {
            ZStack {
                Circle()
                    .fill(AgyTheme.accent.opacity(0.11))
                    .frame(width: 68, height: 68)
                AgyMarkGlyph(size: 30, tint: AgyTheme.accent)
            }
            .padding(.top, 2)

            VStack(spacing: 5) {
                Text("连接你的 Mac")
                    .font(.system(size: 24, weight: .bold))
                    .tracking(-0.4)
                    .foregroundStyle(.primary)

                Text("打开 Mac 菜单栏上的 Agy Go Bridge，\n即可自动发现、扫码或输入配对码")
                    .font(.system(size: 14))
                    .foregroundStyle(AgyTheme.subtleText)
                    .multilineTextAlignment(.center)
                    .lineSpacing(3)
            }
        }
        .padding(.bottom, 2)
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
                    .frame(width: 34, height: 34)
                    .background(AgyTheme.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 9, style: .continuous))

                VStack(alignment: .leading, spacing: 2) {
                    Text("检测到配对链接")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.primary)
                    Text("轻点立即连接 \(clipboardHostHint)")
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
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(AgyTheme.accent, in: Capsule())
                }
            }
            .padding(12)
            .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(AgyTheme.accent.opacity(0.32), lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .disabled(isPairing)
    }

    // MARK: - Nearby Mac Discovery Card

    private var nearbyMacsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("附近的 Mac")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(AgyTheme.subtleText)
                .padding(.horizontal, 4)

            if store.transport.discoveredHosts.isEmpty {
                HStack(spacing: 14) {
                    ZStack {
                        Circle()
                            .stroke(AgyTheme.accent.opacity(0.28), lineWidth: 1.5)
                            .frame(width: 38, height: 38)
                            .scaleEffect(radarPulse ? 1.28 : 0.72)
                            .opacity(radarPulse ? 0 : 0.9)
                            .animation(.easeOut(duration: 1.8).repeatForever(autoreverses: false), value: radarPulse)
                        Circle()
                            .fill(AgyTheme.accent.opacity(0.14))
                            .frame(width: 34, height: 34)
                        Image(systemName: "wave.3.right")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(AgyTheme.accent)
                    }
                    .frame(width: 40, height: 40)

                    VStack(alignment: .leading, spacing: 3) {
                        Text("正在搜索同一 Wi-Fi 下的 Mac…")
                            .font(.system(size: 14.5, weight: .medium))
                            .foregroundStyle(.primary)
                        Text("确认 Mac 和 iPhone 处于同一局域网")
                            .font(.system(size: 12.5))
                            .foregroundStyle(AgyTheme.subtleText)
                    }
                    Spacer()
                }
                .padding(14)
                .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(AgyTheme.hairline, lineWidth: 1)
                )
            } else {
                VStack(spacing: 8) {
                    ForEach(store.transport.discoveredHosts) { discovered in
                        HStack(spacing: 12) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .fill(AgyTheme.accent.opacity(0.14))
                                    .frame(width: 42, height: 42)
                                Image(systemName: "desktopcomputer")
                                    .font(.system(size: 19, weight: .medium))
                                    .foregroundStyle(AgyTheme.accent)
                            }

                            VStack(alignment: .leading, spacing: 3) {
                                Text(discovered.displayName)
                                    .font(.system(size: 15.5, weight: .semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(AgyTheme.success)
                                        .frame(width: 6, height: 6)
                                    Text("局域网直连 · \(discovered.connectableHost)")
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
                                if isPairing {
                                    ProgressView()
                                        .tint(.white)
                                        .controlSize(.small)
                                        .frame(width: 64, height: 32)
                                } else {
                                    Text("连接")
                                        .font(.system(size: 13.5, weight: .semibold))
                                        .foregroundStyle(.white)
                                        .frame(width: 64, height: 32)
                                }
                            }
                            .background(AgyTheme.accent, in: Capsule())
                            .disabled(isPairing)
                        }
                        .padding(14)
                        .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(AgyTheme.hairline, lineWidth: 1)
                        )
                    }
                }
            }
        }
    }

    // MARK: - Side-by-Side Fast Pairing Methods

    private var quickMethodGrid: some View {
        HStack(spacing: 12) {
            methodTile(
                icon: "qrcode.viewfinder",
                title: "扫一扫配对",
                subtitle: "对准 Mac 二维码",
                isActive: false
            ) {
                AgyHaptics.lightTap()
                isShowingScanner = true
            }

            methodTile(
                icon: "number.square",
                title: "输入配对码",
                subtitle: "6 位一次性数字",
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
        subtitle: String,
        isActive: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 10) {
                Image(systemName: icon)
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(isActive ? .white : AgyTheme.accent)
                    .frame(width: 38, height: 38)
                    .background(
                        isActive ? AgyTheme.accent : AgyTheme.accent.opacity(0.12),
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )

                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(.primary)
                    Text(subtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(AgyTheme.subtleText)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(isActive ? AgyTheme.accent.opacity(0.6) : AgyTheme.hairline, lineWidth: isActive ? 1.5 : 1)
            )
        }
        .buttonStyle(.plain)
    }

    // MARK: - 6-Digit PIN Card

    private var pinCodeCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("输入 Mac 菜单栏上的 6 位配对码")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(.primary)
                Spacer()
                if isPairing {
                    ProgressView().controlSize(.small)
                }
            }

            // Hidden real text field powering crisp segmented digit boxes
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
                            .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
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
                Image(systemName: "desktopcomputer")
                    .font(.system(size: 12))
                    .foregroundStyle(AgyTheme.subtleText)
                TextField("Mac IP 或 Tailscale 地址", text: $manualHost)
                    .font(AgyTheme.monoSmall)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("验证配对") {
                    Task { await submitPairingCode() }
                }
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(pairingCodeDigits.count == 6 ? AgyTheme.accent : AgyTheme.subtleText)
                .disabled(pairingCodeDigits.count != 6 || isPairing)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .background(AgyTheme.elevatedSurface.opacity(0.65), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .padding(14)
        .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(AgyTheme.hairline, lineWidth: 1)
        )
    }

    // MARK: - Tailscale Remote Section

    private var tailscaleRemoteSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("远程连接 (不在同一 Wi-Fi)")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(AgyTheme.subtleText)
                .padding(.horizontal, 4)

            VStack(spacing: 0) {
                if !ts.state.isBusyOrRunning {
                    Button {
                        Task {
                            AgyHaptics.mediumTap()
                            await ts.start()
                        }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "network.badge.shield.half.filled")
                                .font(.system(size: 17))
                                .foregroundStyle(AgyTheme.accent)
                                .frame(width: 30)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("启用内置 Tailscale 发现远程 Mac")
                                    .font(.system(size: 14.5, weight: .medium))
                                    .foregroundStyle(.primary)
                                Text("外出 5G / 异地直连家中电脑")
                                    .font(.system(size: 12))
                                    .foregroundStyle(AgyTheme.subtleText)
                            }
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
                            Text("打开网页完成 Tailscale 登录")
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
                        Text("正在接入 Tailnet…")
                            .font(.system(size: 14))
                            .foregroundStyle(AgyTheme.subtleText)
                        Spacer()
                    }
                    .padding(14)
                } else if ts.peers.isEmpty {
                    HStack {
                        Text("Tailscale 已在线 (\(ts.selfIPv4 ?? "100.x"))，暂未发现电脑")
                            .font(.system(size: 13))
                            .foregroundStyle(AgyTheme.subtleText)
                        Spacer()
                        Button("刷新") {
                            Task { await ts.refreshStatusNow() }
                        }
                        .font(.system(size: 13, weight: .medium))
                    }
                    .padding(14)
                } else {
                    ForEach(Array(ts.peers.filter { !$0.ipv4.isEmpty }.prefix(5).enumerated()), id: \.element.id) { index, peer in
                        if index > 0 {
                            Divider().padding(.leading, 52)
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
                                    HStack(spacing: 6) {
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
            .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(AgyTheme.hairline, lineWidth: 1)
            )
        }
    }

    // MARK: - Advanced Manual Foldout

    private var advancedManualFoldout: some View {
        DisclosureGroup(isExpanded: $isShowingAdvanced) {
            VStack(spacing: 12) {
                HStack(spacing: 10) {
                    TextField("Mac 地址 (如 192.168.1.202)", text: $manualHost)
                        .font(AgyTheme.monoSmall)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                    TextField("端口", text: $manualPort)
                        .font(AgyTheme.monoSmall)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.center)
                        .frame(width: 72)
                        .padding(.vertical, 10)
                        .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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
                    Text("直连并自动配对")
                        .font(.system(size: 14, weight: .semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                }
                .buttonStyle(.bordered)
                .tint(AgyTheme.accent)
                .disabled(manualHost.trimmingCharacters(in: .whitespaces).isEmpty || isPairing)

                Divider().opacity(0.6)

                TextEditor(text: $qrJsonInput)
                    .font(AgyTheme.monoSmall)
                    .frame(minHeight: 72)
                    .padding(6)
                    .scrollContentBackground(.hidden)
                    .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                Button {
                    Task { await pairFromAnyPayload(qrJsonInput) }
                } label: {
                    Text("使用配对链接或 JSON 连接")
                        .font(.system(size: 13.5, weight: .medium))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                }
                .buttonStyle(.plain)
                .foregroundStyle(AgyTheme.accent)
                .disabled(qrJsonInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isPairing)
            }
            .padding(.top, 12)
        } label: {
            Text("手动输入地址或配对链接")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(AgyTheme.subtleText)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .tint(AgyTheme.subtleText)
        .background(AgyTheme.surface.opacity(0.75), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(AgyTheme.hairline, lineWidth: 1)
        )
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
        .background(AgyTheme.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(AgyTheme.danger.opacity(0.24), lineWidth: 1)
        )
    }

    private func successConfirmationView(hostName: String) -> some View {
        VStack(spacing: 16) {
            ZStack {
                Circle()
                    .fill(AgyTheme.success.opacity(0.15))
                    .frame(width: 82, height: 82)
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 50))
                    .foregroundStyle(AgyTheme.success)
            }
            Text("已连接")
                .font(.system(size: 24, weight: .bold))
            Text(hostName)
                .font(.system(size: 15.5, weight: .medium))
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
        if targetHost.isEmpty {
            if let discovered = store.transport.discoveredHosts.first {
                manualHost = discovered.connectableHost
            }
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
            errorMessage = "无法连接到 \(friendlyName)，请确认 Mac 菜单栏上的 Agy Go Bridge 处于「在线」状态"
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
