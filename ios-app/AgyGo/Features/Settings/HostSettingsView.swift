import SwiftUI
import SafariServices
import TailscaleKit

public struct TailscaleSafariAuthSheet: UIViewControllerRepresentable {
    public let url: URL

    public init(url: URL) {
        self.url = url
    }

    public func makeUIViewController(context: Context) -> SFSafariViewController {
        let vc = SFSafariViewController(url: url)
        vc.dismissButtonStyle = .done
        return vc
    }

    public func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}

/// Monolith Squircle Connection Settings:
/// Zero filler copy, concentric continuous superellipses, crisp tactile hierarchy.
public struct HostSettingsView: View {
    @Bindable var store: AgyAppStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var tailscaleIPInput: String = ""
    @State private var presentedAuthURL: URL?
    @State private var awaitingUserTailscaleAuth = false
    @State private var showSignOutConfirm: Bool = false
    @State private var hostPendingRemoval: HostProfile?

    private var ts: EmbeddedTailscaleManager {
        store.transport.embeddedTailscale
    }

    private var connectionModeBinding: Binding<ConnectionModePreference> {
        Binding(
            get: { store.transport.connectionMode },
            set: { newMode in
                AgyHaptics.selection()
                Task { await store.switchConnectionMode(newMode) }
            }
        )
    }

    private var tailscaleEngineBinding: Binding<TailscaleEngineMode> {
        Binding(
            get: { store.transport.tailscaleEngine },
            set: { newEngine in
                AgyHaptics.selection()
                Task { await store.switchTailscaleEngine(newEngine) }
            }
        )
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                AgyTheme.canvas.ignoresSafeArea()

                ScrollView {
                    VStack(spacing: 16) {
                        statusAndModeBlock

                        if store.transport.connectionMode != .tailscaleOnly {
                            lanBlock
                        }

                        if store.transport.connectionMode != .wifiOnly {
                            tailscaleBlock
                        }

                        pairedDevicesBlock

                        advancedRow
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                    .padding(.bottom, 32)
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .navigationTitle("连接设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(AgyTheme.canvas, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                        .fontWeight(.semibold)
                        .foregroundStyle(AgyTheme.accent)
                }
            }
            .onAppear {
                tailscaleIPInput = store.activeHost?.tailscaleHostname ?? ""
            }
            .onChange(of: store.activeHost?.tailscaleHostname) { _, newVal in
                if let newVal, !newVal.isEmpty, tailscaleIPInput.isEmpty {
                    tailscaleIPInput = newVal
                }
            }
            .onChange(of: ts.authURL) { _, newURL in
                if awaitingUserTailscaleAuth, let newURL {
                    awaitingUserTailscaleAuth = false
                    presentedAuthURL = newURL
                }
            }
            .sheet(item: $presentedAuthURL) { url in
                TailscaleSafariAuthSheet(url: url)
                    .ignoresSafeArea()
            }
            .confirmationDialog(
                "退出内置 Tailscale？",
                isPresented: $showSignOutConfirm,
                titleVisibility: .visible
            ) {
                Button("退出登录", role: .destructive) {
                    Task {
                        await ts.signOutAndReset()
                        AgyHaptics.warning()
                    }
                }
                Button("取消", role: .cancel) {}
            }
            .confirmationDialog(
                "移除 \(hostPendingRemoval?.hostName ?? "设备")？",
                isPresented: Binding(
                    get: { hostPendingRemoval != nil },
                    set: { if !$0 { hostPendingRemoval = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button("移除", role: .destructive) {
                    if let target = hostPendingRemoval {
                        hostPendingRemoval = nil
                        Task { await store.removeHost(target) }
                    }
                }
                Button("取消", role: .cancel) { hostPendingRemoval = nil }
            }
        }
    }

    // MARK: - 1. Live Status + Connection Mode

    private var statusAndModeBlock: some View {
        VStack(spacing: 14) {
            HStack(spacing: 13) {
                ZStack {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(statusBadgeColor.opacity(0.14))
                        .frame(width: 44, height: 44)
                    if store.isConnecting {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Image(systemName: statusIconName)
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(statusBadgeColor)
                    }
                }

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(store.activeHost?.hostName ?? "未配对")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)

                        Text(statusShortTag)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(statusBadgeColor)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(statusBadgeColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }

                    if let err = store.transport.status.lastError, !store.transport.status.isConnected, !store.isConnecting {
                        Text(err)
                            .font(.system(size: 12))
                            .foregroundStyle(AgyTheme.danger)
                            .lineLimit(2)
                    } else {
                        Text(verbatim: statusEndpointSubtitle)
                            .font(AgyTheme.monoSmall)
                            .foregroundStyle(AgyTheme.subtleText)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                if let rtt = store.transport.status.rttMs, store.transport.status.isConnected {
                    Text("\(rtt) ms")
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(statusBadgeColor)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(statusBadgeColor.opacity(0.13), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
            }

            AgySquircleSegmentedControl(
                options: ConnectionModePreference.allCases,
                selection: connectionModeBinding,
                title: { mode in
                    switch mode {
                    case .auto: return "自动"
                    case .wifiOnly: return "Wi-Fi"
                    case .tailscaleOnly: return "Tailscale"
                    }
                }
            )
        }
        .padding(14)
        .agySquircle(radius: 24)
    }

    private var statusBadgeColor: Color {
        if store.isConnecting { return AgyTheme.accent }
        guard store.transport.status.isConnected else { return AgyTheme.danger }
        switch store.transport.status.track {
        case .lanBonjour: return AgyTheme.success
        case .tailscaleEmbedded, .tailscaleSystem: return AgyTheme.accent
        case .e2eeRelay: return AgyTheme.warning
        case .offline: return AgyTheme.danger
        }
    }

    private var statusIconName: String {
        guard store.transport.status.isConnected else { return "wifi.exclamationmark" }
        switch store.transport.status.track {
        case .lanBonjour: return "wifi"
        case .tailscaleEmbedded, .tailscaleSystem: return "network"
        case .e2eeRelay: return "cloud"
        case .offline: return "wifi.exclamationmark"
        }
    }

    private var statusShortTag: String {
        if store.isConnecting { return "连接中" }
        guard store.transport.status.isConnected else { return "离线" }
        switch store.transport.status.track {
        case .lanBonjour: return "Wi-Fi"
        case .tailscaleEmbedded: return "Tailscale"
        case .tailscaleSystem: return "官方 VPN"
        case .e2eeRelay: return "中继"
        case .offline: return "离线"
        }
    }

    private var statusEndpointSubtitle: String {
        if let ep = store.transport.status.activeEndpoint, !ep.isEmpty {
            return ep
        }
        if let host = store.activeHost {
            return "\(host.lanHost):\(String(host.lanPort))"
        }
        return "—"
    }

    // MARK: - 2. LAN Wi-Fi Block

    private var lanBlock: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill((store.transport.status.track == .lanBonjour ? AgyTheme.success : AgyTheme.accent).opacity(0.13))
                    .frame(width: 36, height: 36)
                Image(systemName: "wifi")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(store.transport.status.track == .lanBonjour ? AgyTheme.success : AgyTheme.accent)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text("局域网")
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(.primary)
                Text(verbatim: store.activeHost.map { "\($0.lanHost):\(String($0.lanPort))" } ?? "—")
                    .font(AgyTheme.monoSmall)
                    .foregroundStyle(AgyTheme.subtleText)
                    .lineLimit(1)
            }

            Spacer(minLength: 6)

            Button {
                Task {
                    AgyHaptics.lightTap()
                    if let host = store.activeHost {
                        await store.connect(to: host)
                    }
                }
            } label: {
                Text(store.transport.status.track == .lanBonjour ? "测速" : "连接")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(AgyTheme.accent)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(AgyTheme.accent.opacity(0.13), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(store.activeHost == nil || store.isConnecting)
        }
        .padding(14)
        .agySquircle(radius: 22)
    }

    // MARK: - 3. Tailscale Block

    private var tailscaleBlock: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Tailscale")
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(.primary)

                Spacer()

                if store.transport.tailscaleEngine == .embedded {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(tsStatusColor)
                            .frame(width: 6, height: 6)
                        Text(ts.isRunning ? (ts.selfIPv4 ?? "在线") : tsShortStatus)
                            .font(AgyTheme.monoSmall)
                            .foregroundStyle(ts.isRunning ? AgyTheme.success : AgyTheme.subtleText)
                    }
                } else {
                    let isOfficialConnected = store.transport.status.isConnected && store.transport.status.track == .tailscaleSystem
                    let hasSys = isOfficialConnected || store.transport.hasSystemTailscaleInterface()
                    HStack(spacing: 5) {
                        Circle()
                            .fill(hasSys ? AgyTheme.success : AgyTheme.subtleText)
                            .frame(width: 6, height: 6)
                        Text(isOfficialConnected ? "已连通" : (hasSys ? "已开启" : "未开启"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(hasSys ? AgyTheme.success : AgyTheme.subtleText)
                    }
                }
            }

            AgySquircleSegmentedControl(
                options: TailscaleEngineMode.allCases,
                selection: tailscaleEngineBinding,
                title: { $0 == .embedded ? "内置" : "官方 App" }
            )

            // Mac Tailscale IP + inline Connect CTA
            HStack(spacing: 8) {
                TextField("Mac IP (100.x.x.x)", text: $tailscaleIPInput)
                    .font(AgyTheme.monoFont)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(AgyTheme.hairline, lineWidth: 0.8)
                    )

                Button {
                    Task { await saveAndConnectViaTailscale() }
                } label: {
                    Group {
                        if store.isConnecting {
                            ProgressView()
                                .tint(.white)
                                .controlSize(.small)
                        } else {
                            Text("连接")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(.white)
                        }
                    }
                    .frame(width: 62, height: 40)
                    .background(AgyTheme.accent, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(store.isConnecting)
            }

            if store.transport.tailscaleEngine == .embedded {
                embeddedTailscaleSection
            } else {
                Button {
                    if let url = URL(string: "tailscale://") {
                        openURL(url)
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.up.forward.app")
                            .font(.system(size: 13.5, weight: .medium))
                        Text("打开 Tailscale App")
                            .font(.system(size: 13.5, weight: .medium))
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(AgyTheme.elevatedSurface.opacity(0.75), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(14)
        .agySquircle(radius: 24)
    }

    @ViewBuilder
    private var embeddedTailscaleSection: some View {
        if let authURL = ts.authURL {
            Button {
                presentedAuthURL = authURL
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "safari.fill")
                    Text("完成网页登录")
                        .font(.system(size: 13.5, weight: .semibold))
                    Spacer()
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 12, weight: .semibold))
                }
                .foregroundStyle(AgyTheme.accent)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(AgyTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.plain)
        } else if !ts.state.isBusyOrRunning {
            Button {
                awaitingUserTailscaleAuth = true
                Task {
                    AgyHaptics.mediumTap()
                    await ts.start()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "person.badge.key.fill")
                    Text("登录 Tailscale")
                        .font(.system(size: 13.5, weight: .semibold))
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .foregroundStyle(AgyTheme.accent)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(AgyTheme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.plain)
        } else {
            HStack(spacing: 8) {
                compactActionChip("刷新", icon: "arrow.clockwise") {
                    Task {
                        await ts.refreshStatusNow()
                        AgyHaptics.lightTap()
                    }
                }
                compactActionChip("暂停", icon: "pause.fill") {
                    Task { await ts.stop() }
                }
                Spacer()
                Button {
                    showSignOutConfirm = true
                } label: {
                    Text("退出")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(AgyTheme.danger)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(AgyTheme.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
                .buttonStyle(.plain)
            }
        }

        let selectablePeers = ts.peers.filter { !$0.ipv4.isEmpty }
        if !selectablePeers.isEmpty {
            VStack(spacing: 6) {
                ForEach(selectablePeers.prefix(5)) { peer in
                    Button {
                        tailscaleIPInput = peer.ipv4
                        Task { await saveAndConnectViaTailscale() }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: peer.osIcon)
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(peer.online ? AgyTheme.accent : .secondary)
                                .frame(width: 24)

                            VStack(alignment: .leading, spacing: 1) {
                                HStack(spacing: 5) {
                                    Text(peer.displayName)
                                        .font(.system(size: 13.5, weight: .medium))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    Circle()
                                        .fill(peer.online ? AgyTheme.success : Color.secondary.opacity(0.3))
                                        .frame(width: 5.5, height: 5.5)
                                }
                                Text(peer.ipv4)
                                    .font(AgyTheme.monoSmall)
                                    .foregroundStyle(AgyTheme.subtleText)
                            }

                            Spacer()

                            if tailscaleIPInput == peer.ipv4 {
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(AgyTheme.success)
                            } else {
                                Text("选用")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(AgyTheme.accent)
                            }
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .background(AgyTheme.elevatedSurface.opacity(0.75), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func compactActionChip(_ label: String, icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .semibold))
                Text(label)
                    .font(.system(size: 12.5, weight: .medium))
            }
            .foregroundStyle(.primary)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private var tsShortStatus: String {
        switch ts.state {
        case .stopped: return "未登录"
        case .starting: return "启动中"
        case .needsLogin: return "待登录"
        case .needsMachineAuth: return "待审批"
        case .running: return "在线"
        case .error: return "异常"
        }
    }

    private var tsStatusColor: Color {
        switch ts.state {
        case .running: return AgyTheme.success
        case .starting, .needsLogin, .needsMachineAuth: return AgyTheme.warning
        case .error: return AgyTheme.danger
        case .stopped: return .secondary
        }
    }

    // MARK: - 4. Paired Computers

    private var pairedDevicesBlock: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("已配对电脑")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(AgyTheme.subtleText)
                Spacer()
                Button {
                    dismiss()
                    store.isShowingPairingSheet = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "plus")
                            .font(.system(size: 11.5, weight: .bold))
                        Text("配对")
                            .font(.system(size: 13, weight: .semibold))
                    }
                    .foregroundStyle(AgyTheme.accent)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 4)

            VStack(spacing: 0) {
                if store.hosts.isEmpty {
                    Button {
                        dismiss()
                        store.isShowingPairingSheet = true
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "plus.app.fill")
                                .font(.system(size: 18))
                                .foregroundStyle(AgyTheme.accent)
                            Text("配对新电脑")
                                .font(.system(size: 14.5, weight: .medium))
                                .foregroundStyle(.primary)
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .padding(14)
                    }
                    .buttonStyle(.plain)
                } else {
                    ForEach(Array(store.hosts.enumerated()), id: \.element.id) { idx, host in
                        if idx > 0 {
                            Divider()
                                .overlay(AgyTheme.hairline)
                                .padding(.leading, 56)
                        }
                        let isActive = host.hostId == store.activeHost?.hostId
                        HStack(spacing: 12) {
                            Button {
                                AgyHaptics.lightTap()
                                Task { await store.connect(to: host) }
                            } label: {
                                HStack(spacing: 12) {
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                                            .fill(isActive ? AgyTheme.accent.opacity(0.14) : AgyTheme.elevatedSurface)
                                            .frame(width: 36, height: 36)
                                        Image(systemName: "desktopcomputer")
                                            .font(.system(size: 15, weight: .medium))
                                            .foregroundStyle(isActive ? AgyTheme.accent : AgyTheme.subtleText)
                                    }

                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(host.hostName)
                                            .font(.system(size: 14.5, weight: .semibold))
                                            .foregroundStyle(.primary)
                                            .lineLimit(1)
                                        Text(verbatim: "\(host.lanHost):\(String(host.lanPort))")
                                            .font(AgyTheme.monoSmall)
                                            .foregroundStyle(AgyTheme.subtleText)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 4)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if isActive {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 12.5, weight: .bold))
                                    .foregroundStyle(AgyTheme.accent)
                            }

                            Button {
                                hostPendingRemoval = host
                            } label: {
                                Image(systemName: "trash")
                                    .font(.system(size: 13))
                                    .foregroundStyle(AgyTheme.subtleText.opacity(0.75))
                                    .frame(width: 30, height: 30)
                                    .background(AgyTheme.elevatedSurface.opacity(0.7), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                    }
                }
            }
            .agySquircle(radius: 22)
        }
    }

    // MARK: - 5. Advanced Link

    private var advancedRow: some View {
        NavigationLink {
            AdvancedHostSettingsView(store: store)
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .fill(AgyTheme.elevatedSurface)
                        .frame(width: 36, height: 36)
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(.primary)
                }
                Text("高级设置")
                    .font(.system(size: 14.5, weight: .medium))
                    .foregroundStyle(.primary)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(14)
            .agySquircle(radius: 22)
        }
        .buttonStyle(.plain)
    }

    private func saveAndConnectViaTailscale() async {
        guard var host = store.activeHost else { return }
        let cleaned = tailscaleIPInput
            .replacingOccurrences(of: "http://", with: "")
            .replacingOccurrences(of: "https://", with: "")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
            .split(separator: ":").first.map(String.init) ?? ""
        host.tailscaleHostname = cleaned.isEmpty ? nil : cleaned
        tailscaleIPInput = cleaned
        store.transport.connectionMode = .tailscaleOnly
        await store.saveAndConnectHost(host)
        if store.transport.status.isConnected {
            AgyHaptics.success()
        } else {
            AgyHaptics.error()
        }
    }
}

// MARK: - Secondary Advanced Settings (Matching Superellipse Design System)

private struct AdvancedHostSettingsView: View {
    @Bindable var store: AgyAppStore
    @State private var tsAuthKeyInput: String = ""
    @State private var tsHostnameInput: String = ""
    @State private var tsControlURLInput: String = ""
    @State private var relayUrlInput: String = ""

    private var ts: EmbeddedTailscaleManager {
        store.transport.embeddedTailscale
    }

    var body: some View {
        ZStack {
            AgyTheme.canvas.ignoresSafeArea()

            ScrollView {
                VStack(spacing: 16) {
                    // Desktop Plugin Icon Style
                    desktopPluginIconSection

                    // Execution Policy
                    VStack(alignment: .leading, spacing: 10) {
                        Text("执行策略")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(AgyTheme.subtleText)
                            .padding(.horizontal, 4)

                        VStack(spacing: 0) {
                            HStack {
                                Text("工具审批")
                                    .font(.system(size: 14.5))
                                Spacer()
                                Picker("工具审批", selection: $store.hostSettings.toolExecutionPolicy) {
                                    Text("每次询问").tag("request-review")
                                    Text("沙箱自动").tag("proceed-in-sandbox")
                                    Text("严格模式").tag("strict")
                                    Text("全部自动").tag("always-proceed")
                                }
                                .labelsHidden()
                                .tint(AgyTheme.accent)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)

                            Divider().overlay(AgyTheme.hairline).padding(.leading, 14)

                            Toggle("终端沙箱", isOn: $store.hostSettings.terminalSandboxEnabled)
                                .font(.system(size: 14.5))
                                .tint(AgyTheme.accent)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)

                            Divider().overlay(AgyTheme.hairline).padding(.leading, 14)

                            Toggle("防休眠", isOn: $store.hostSettings.keepAwakeOnActiveRun)
                                .font(.system(size: 14.5))
                                .tint(AgyTheme.accent)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)

                            Divider().overlay(AgyTheme.hairline).padding(.leading, 14)

                            Button {
                                Task {
                                    await store.saveHostSettings(forceKeepAwake: store.hostSettings.keepAwakeOnActiveRun)
                                    AgyHaptics.success()
                                }
                            } label: {
                                Text("同步到宿主机")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(AgyTheme.accent)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 12)
                            }
                            .buttonStyle(.plain)
                        }
                        .agySquircle(radius: 22)
                    }

                    // Embedded Tailscale Advanced
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Tailscale 参数")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(AgyTheme.subtleText)
                            .padding(.horizontal, 4)

                        VStack(spacing: 0) {
                            fieldRow("设备名", placeholder: "agy-go-ios", text: $tsHostnameInput)
                            Divider().overlay(AgyTheme.hairline).padding(.leading, 14)
                            HStack {
                                Text("Auth Key")
                                    .font(.system(size: 14.5))
                                Spacer(minLength: 12)
                                SecureField(ts.hasSavedAuthKey ? "已保存" : "可选", text: $tsAuthKeyInput)
                                    .multilineTextAlignment(.trailing)
                                    .font(AgyTheme.monoSmall)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            Divider().overlay(AgyTheme.hairline).padding(.leading, 14)
                            fieldRow("Control URL", placeholder: kDefaultControlURL, text: $tsControlURLInput)
                            Divider().overlay(AgyTheme.hairline).padding(.leading, 14)
                            Button {
                                Task {
                                    await ts.start(
                                        authKey: tsAuthKeyInput.isEmpty ? nil : tsAuthKeyInput,
                                        hostname: tsHostnameInput,
                                        controlURL: tsControlURLInput
                                    )
                                    AgyHaptics.success()
                                }
                            } label: {
                                Text("应用并重启节点")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(AgyTheme.accent)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 12)
                            }
                            .buttonStyle(.plain)
                        }
                        .agySquircle(radius: 22)
                    }

                    // Relay & Fingerprint
                    VStack(alignment: .leading, spacing: 10) {
                        Text("中继与指纹")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(AgyTheme.subtleText)
                            .padding(.horizontal, 4)

                        VStack(spacing: 0) {
                            fieldRow("Relay", placeholder: "https://...", text: $relayUrlInput)
                            Divider().overlay(AgyTheme.hairline).padding(.leading, 14)
                            HStack {
                                Text("SPKI")
                                    .font(.system(size: 14.5))
                                Spacer()
                                Text(String((store.activeHost?.spkiSha256 ?? "—").prefix(18)) + "…")
                                    .font(AgyTheme.monoSmall)
                                    .foregroundStyle(AgyTheme.subtleText)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            Divider().overlay(AgyTheme.hairline).padding(.leading, 14)
                            Button {
                                Task {
                                    guard var host = store.activeHost else { return }
                                    let trimmed = relayUrlInput.trimmingCharacters(in: .whitespacesAndNewlines)
                                    host.relayUrl = trimmed.isEmpty ? nil : trimmed
                                    await store.saveAndConnectHost(host)
                                    AgyHaptics.success()
                                }
                            } label: {
                                Text("保存")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(AgyTheme.accent)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 12)
                            }
                            .buttonStyle(.plain)
                        }
                        .agySquircle(radius: 22)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 32)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .navigationTitle("高级设置")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(AgyTheme.canvas, for: .navigationBar)
        .onAppear {
            tsHostnameInput = ts.nodeHostname
            tsControlURLInput = ts.controlURL
            relayUrlInput = store.activeHost?.relayUrl ?? ""
        }
    }

    private var selectedDesktopIconStyle: DesktopPluginIconStyle {
        DesktopPluginIconStyle(rawStyle: store.hostSettings.desktopPluginIconStyle)
    }

    private var desktopPluginIconSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("桌面端插件图标")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(AgyTheme.subtleText)
                Spacer()
                Text(selectedDesktopIconStyle.subtitle)
                    .font(.system(size: 11.5))
                    .foregroundStyle(AgyTheme.subtleText)
                    .lineLimit(1)
            }
            .padding(.horizontal, 4)

            LazyVGrid(
                columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 5),
                spacing: 8
            ) {
                ForEach(DesktopPluginIconStyle.allCases) { style in
                    let isSelected = style == selectedDesktopIconStyle
                    Button {
                        guard style != selectedDesktopIconStyle else { return }
                        AgyHaptics.selection()
                        store.hostSettings.desktopPluginIconStyle = style.rawValue
                        Task {
                            await store.saveHostSettings()
                            AgyHaptics.success()
                        }
                    } label: {
                        VStack(spacing: 6) {
                            DesktopPluginIconPreviewGlyph(style: style, size: 38)
                            Text(style.title)
                                .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
                                .foregroundStyle(isSelected ? AgyTheme.accent : .primary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 9)
                        .background(
                            isSelected ? AgyTheme.accent.opacity(0.11) : AgyTheme.elevatedSurface.opacity(0.7),
                            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(isSelected ? AgyTheme.accent : AgyTheme.hairline, lineWidth: isSelected ? 1.5 : 0.8)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(12)
            .agySquircle(radius: 22)
        }
    }

    private func fieldRow(_ label: String, placeholder: String, text: Binding<String>) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 14.5))
            Spacer(minLength: 12)
            TextField(placeholder, text: text)
                .multilineTextAlignment(.trailing)
                .font(AgyTheme.monoSmall)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }
}

private struct DesktopPluginIconPreviewGlyph: View {
    let style: DesktopPluginIconStyle
    var size: CGFloat = 38

    var body: some View {
        ZStack {
            if style != .minimal {
                RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                    .fill(cardBackground)
                    .overlay(
                        RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                            .strokeBorder(cardBorder, lineWidth: 0.8)
                    )
            }

            RoundedAntigravityArchShape(frameless: style == .minimal)
                .fill(archGradient)
                .overlay(
                    RoundedAntigravityArchShape(frameless: style == .minimal)
                        .stroke(Color.white.opacity(style == .monochrome ? 0.55 : 0.45), lineWidth: 0.9)
                )
                .shadow(color: archShadowColor, radius: 2.5, x: 0, y: 2)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private var cardBackground: LinearGradient {
        switch style {
        case .color, .indigo:
            return LinearGradient(
                colors: [Color(red: 1.0, green: 1.0, blue: 1.0), Color(red: 0.91, green: 0.94, blue: 0.97)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        case .monochrome:
            return LinearGradient(
                colors: [Color(red: 0.14, green: 0.15, blue: 0.18), Color(red: 0.05, green: 0.05, blue: 0.07)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        case .dark:
            return LinearGradient(
                colors: [Color(red: 0.09, green: 0.12, blue: 0.18), Color(red: 0.04, green: 0.05, blue: 0.09)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        case .minimal:
            return LinearGradient(colors: [.clear], startPoint: .top, endPoint: .bottom)
        }
    }

    private var cardBorder: Color {
        switch style {
        case .color, .indigo:
            return Color.black.opacity(0.08)
        case .monochrome, .dark:
            return Color.white.opacity(0.15)
        case .minimal:
            return .clear
        }
    }

    private var archGradient: LinearGradient {
        switch style {
        case .monochrome:
            return LinearGradient(
                colors: [Color.white, Color(red: 0.83, green: 0.86, blue: 0.90), Color(red: 0.60, green: 0.64, blue: 0.70)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        case .indigo:
            return LinearGradient(
                colors: [Color(red: 0.46, green: 0.66, blue: 1.0), Color(red: 0.25, green: 0.42, blue: 0.97), Color(red: 0.28, green: 0.84, blue: 0.74)],
                startPoint: .top,
                endPoint: .bottomTrailing
            )
        case .color, .dark, .minimal:
            return LinearGradient(
                colors: [
                    Color(red: 0.98, green: 0.36, blue: 0.33),
                    Color(red: 0.98, green: 0.81, blue: 0.29),
                    Color(red: 0.25, green: 0.51, blue: 0.98),
                    Color(red: 0.11, green: 0.77, blue: 0.52)
                ],
                startPoint: .bottomLeading,
                endPoint: .topTrailing
            )
        }
    }

    private var archShadowColor: Color {
        switch style {
        case .monochrome:
            return Color.white.opacity(0.18)
        case .dark:
            return Color(red: 0.25, green: 0.51, blue: 0.98).opacity(0.30)
        default:
            return Color.black.opacity(0.12)
        }
    }
}

private struct RoundedAntigravityArchShape: Shape {
    var frameless: Bool = false

    func path(in rect: CGRect) -> Path {
        let sx = rect.width / 128.0
        let sy = rect.height / 128.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
        }

        var path = Path()
        if frameless {
            path.move(to: pt(102.6, 104.6))
            path.addCurve(to: pt(111.2, 95.6), control1: pt(109.4, 109.2), control2: pt(118.0, 104.0))
            path.addCurve(to: pt(64.0, 14.0), control1: pt(88.5, 72.4), control2: pt(93.0, 14.0))
            path.addCurve(to: pt(16.8, 95.6), control1: pt(35.0, 14.0), control2: pt(39.5, 72.4))
            path.addCurve(to: pt(25.4, 104.6), control1: pt(10.0, 104.0), control2: pt(18.6, 109.2))
            path.addCurve(to: pt(64.0, 63.8), control1: pt(46.0, 89.2), control2: pt(44.8, 63.8))
            path.addCurve(to: pt(102.6, 104.6), control1: pt(83.2, 63.8), control2: pt(82.0, 89.2))
        } else {
            path.move(to: pt(96.2, 98.4))
            path.addCurve(to: pt(103.6, 90.8), control1: pt(102.0, 102.4), control2: pt(109.4, 98.0))
            path.addCurve(to: pt(64.0, 21.6), control1: pt(84.4, 71.2), control2: pt(88.2, 21.6))
            path.addCurve(to: pt(24.4, 90.8), control1: pt(39.8, 21.6), control2: pt(43.6, 71.2))
            path.addCurve(to: pt(31.8, 98.4), control1: pt(18.6, 98.0), control2: pt(26.0, 102.4))
            path.addCurve(to: pt(64.0, 64.0), control1: pt(49.0, 85.4), control2: pt(48.0, 64.0))
            path.addCurve(to: pt(96.2, 98.4), control1: pt(80.0, 64.0), control2: pt(79.0, 85.4))
        }
        path.closeSubpath()
        return path
    }
}

extension URL: @retroactive Identifiable {
    public var id: String { absoluteString }
}
