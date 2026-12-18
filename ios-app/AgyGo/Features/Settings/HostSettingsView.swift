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

/// Streamlined, zero-jargon Connection Settings:
/// Only two connection methods matter to the user — LAN Wi-Fi and Tailscale (Embedded or Official iPhone App).
public struct HostSettingsView: View {
    @Bindable var store: AgyAppStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var tailscaleIPInput: String = ""
    @State private var presentedAuthURL: URL?
    @State private var showSignOutConfirm: Bool = false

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
            Form {
                liveStatusCardSection
                connectionModeSection
                if store.transport.connectionMode != .tailscaleOnly {
                    lanWifiSection
                }
                if store.transport.connectionMode != .wifiOnly {
                    tailscaleSection
                }
                pairedComputersSection
                advancedLinkSection
            }
            .navigationTitle("连接设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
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
                presentedAuthURL = newURL
            }
            .sheet(item: $presentedAuthURL) { url in
                TailscaleSafariAuthSheet(url: url)
                    .ignoresSafeArea()
            }
            .confirmationDialog(
                "退出内置 Tailscale 账号？",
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
        }
    }

    // MARK: - 1. Live Connection Status Card

    private var liveStatusCardSection: some View {
        Section {
            HStack(spacing: 13) {
                ZStack {
                    Circle()
                        .fill(statusBadgeColor.opacity(0.16))
                        .frame(width: 40, height: 40)
                    if store.isConnecting {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Image(systemName: statusIconName)
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(statusBadgeColor)
                    }
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text(statusHeadline)
                        .font(.system(size: 15.5, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)

                    if let err = store.transport.status.lastError, !store.transport.status.isConnected, !store.isConnecting {
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(AgyTheme.danger)
                            .lineLimit(2)
                    } else {
                        Text(verbatim: statusEndpointSubtitle)
                            .font(AgyTheme.monoSmall)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 6)

                if let rtt = store.transport.status.rttMs, store.transport.status.isConnected {
                    Text("\(rtt) ms")
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(statusBadgeColor)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(statusBadgeColor.opacity(0.14), in: Capsule())
                }
            }
            .padding(.vertical, 4)
        }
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

    private var statusHeadline: String {
        if store.isConnecting { return "正在连接..." }
        guard store.transport.status.isConnected else { return "未连接" }
        switch store.transport.status.track {
        case .lanBonjour: return "已连接 · 局域网 Wi-Fi"
        case .tailscaleEmbedded: return "已连接 · Tailscale 内置"
        case .tailscaleSystem: return "已连接 · Tailscale 官方"
        case .e2eeRelay: return "已连接 · 中继"
        case .offline: return "未连接"
        }
    }

    private var statusEndpointSubtitle: String {
        if let ep = store.transport.status.activeEndpoint, !ep.isEmpty {
            return ep
        }
        if let host = store.activeHost {
            return "\(host.lanHost):\(String(host.lanPort))"
        }
        return "尚未配对电脑"
    }

    // MARK: - 2. Connection Mode Switcher

    private var connectionModeSection: some View {
        Section("连接方式") {
            Picker("连接方式", selection: connectionModeBinding) {
                ForEach(ConnectionModePreference.allCases) { mode in
                    Text(mode.title).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .listRowInsets(EdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14))
        }
    }

    // MARK: - 3. LAN Wi-Fi Section

    private var lanWifiSection: some View {
        Section("局域网 Wi-Fi") {
            LabeledContent("Mac 地址") {
                Text(verbatim: store.activeHost.map { "\($0.lanHost):\(String($0.lanPort))" } ?? "未配对")
                    .font(AgyTheme.monoSmall)
                    .foregroundStyle(.secondary)
            }

            Button {
                Task {
                    AgyHaptics.lightTap()
                    if let host = store.activeHost {
                        await store.connect(to: host)
                    }
                }
            } label: {
                HStack {
                    Image(systemName: store.transport.status.track == .lanBonjour ? "checkmark.circle.fill" : "wifi")
                        .foregroundStyle(store.transport.status.track == .lanBonjour ? AgyTheme.success : AgyTheme.accent)
                    Text(store.transport.status.track == .lanBonjour ? "局域网已连接 · 重新测速" : "连接局域网 Wi-Fi")
                        .font(.subheadline.weight(.medium))
                }
            }
        }
    }

    // MARK: - 4. Tailscale Section (Dual-Engine: Embedded + Official iPhone App Compatibility Mode)

    private var tailscaleSection: some View {
        Section("Tailscale 远程连接") {
            // Engine selector: Built-in vs Official Tailscale iOS App
            Picker("Tailscale 模式", selection: tailscaleEngineBinding) {
                ForEach(TailscaleEngineMode.allCases) { engine in
                    Text(engine.title).tag(engine)
                }
            }
            .pickerStyle(.segmented)
            .listRowInsets(EdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14))

            // Host Mac Tailscale IP
            HStack {
                Text("Mac IP")
                Spacer(minLength: 10)
                TextField("100.x.x.x", text: $tailscaleIPInput)
                    .multilineTextAlignment(.trailing)
                    .font(AgyTheme.monoFont)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
            }

            if store.transport.tailscaleEngine == .embedded {
                embeddedTailscaleRows
            } else {
                officialAppTailscaleRows
            }

            // Primary Test & Connect CTA
            Button {
                Task { await saveAndConnectViaTailscale() }
            } label: {
                HStack {
                    Spacer()
                    if store.isConnecting {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "bolt.horizontal.fill")
                    }
                    Text("使用 Tailscale 连接")
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                }
                .foregroundStyle(AgyTheme.accent)
            }
            .disabled(store.isConnecting)
        }
    }

    @ViewBuilder
    private var embeddedTailscaleRows: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(tsStatusColor)
                .frame(width: 8, height: 8)
            Text("内置状态")
            Spacer()
            if ts.state == .starting {
                ProgressView().controlSize(.small)
            } else {
                Text(ts.isRunning ? "在线 · \(ts.selfIPv4 ?? "")" : tsShortStatus)
                    .font(AgyTheme.monoSmall)
                    .foregroundStyle(ts.isRunning ? AgyTheme.success : .secondary)
            }
        }

        if let authURL = ts.authURL {
            Button {
                presentedAuthURL = authURL
            } label: {
                HStack {
                    Image(systemName: "safari.fill")
                    Text("打开网页完成登录")
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    Image(systemName: "arrow.up.right")
                        .font(.caption)
                }
                .foregroundStyle(AgyTheme.accent)
            }
        } else if !ts.state.isBusyOrRunning {
            Button {
                Task {
                    AgyHaptics.mediumTap()
                    await ts.start()
                }
            } label: {
                Label("登录内置 Tailscale", systemImage: "person.badge.key.fill")
                    .font(.subheadline.weight(.medium))
            }
        } else {
            HStack(spacing: 16) {
                Button("刷新设备") {
                    Task {
                        await ts.refreshStatusNow()
                        AgyHaptics.lightTap()
                    }
                }
                .font(.subheadline)
                .buttonStyle(.borderless)

                Spacer()

                Button("暂停") {
                    Task { await ts.stop() }
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .buttonStyle(.borderless)

                Button("退出", role: .destructive) {
                    showSignOutConfirm = true
                }
                .font(.subheadline)
                .buttonStyle(.borderless)
            }
        }

        // One-tap Peer selector (Mac / Linux hosts in the same Tailnet)
        let selectablePeers = ts.peers.filter { !$0.ipv4.isEmpty }
        if !selectablePeers.isEmpty {
            ForEach(selectablePeers.prefix(6)) { peer in
                Button {
                    tailscaleIPInput = peer.ipv4
                    Task { await saveAndConnectViaTailscale() }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: peer.osIcon)
                            .font(.subheadline)
                            .foregroundStyle(peer.online ? AgyTheme.accent : .secondary)
                            .frame(width: 20)

                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(peer.displayName)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(.primary)
                                Circle()
                                    .fill(peer.online ? AgyTheme.success : Color.secondary.opacity(0.3))
                                    .frame(width: 6, height: 6)
                            }
                            Text(peer.ipv4)
                                .font(AgyTheme.monoSmall)
                                .foregroundStyle(.secondary)
                        }

                        Spacer()

                        if tailscaleIPInput == peer.ipv4 {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundStyle(AgyTheme.success)
                        } else {
                            Text("选用")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(AgyTheme.accent)
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        }
    }

    @ViewBuilder
    private var officialAppTailscaleRows: some View {
        let isConnectedViaOfficial = store.transport.status.isConnected && store.transport.status.track == .tailscaleSystem
        let hasSys = isConnectedViaOfficial || store.transport.hasSystemTailscaleInterface()
        HStack(spacing: 10) {
            Circle()
                .fill(hasSys ? AgyTheme.success : AgyTheme.accent)
                .frame(width: 8, height: 8)
            Text("官方 Tailscale App")
            Spacer()
            Text(isConnectedViaOfficial ? "已连通" : (hasSys ? "已开启" : "需在系统打开"))
                .font(.caption.weight(.medium))
                .foregroundStyle(hasSys ? AgyTheme.success : .secondary)
        }

        Button {
            if let url = URL(string: "tailscale://") {
                openURL(url)
            }
        } label: {
            HStack {
                Image(systemName: "arrow.up.forward.app")
                Text("打开 iPhone 官方 Tailscale App")
                    .font(.subheadline.weight(.medium))
                Spacer()
            }
        }
    }

    private var tsShortStatus: String {
        switch ts.state {
        case .stopped: return "未登录"
        case .starting: return "启动中..."
        case .needsLogin: return "等待授权"
        case .needsMachineAuth: return "待管理员批准"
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

    // MARK: - 5. Paired Computers & Secondary Advanced Page

    private var pairedComputersSection: some View {
        Section("已配对电脑") {
            ForEach(store.hosts) { host in
                Button {
                    Task { await store.connect(to: host) }
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(host.hostName)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.primary)
                            Text(verbatim: host.tailscaleHostname.map { "\($0) · \(host.lanHost)" } ?? "\(host.lanHost):\(String(host.lanPort))")
                                .font(AgyTheme.monoSmall)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if host.hostId == store.activeHost?.hostId {
                            Image(systemName: "checkmark")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(AgyTheme.accent)
                        }
                    }
                }
                .swipeActions {
                    Button(role: .destructive) {
                        Task { await store.removeHost(host) }
                    } label: {
                        Label("移除", systemImage: "trash")
                    }
                }
            }
            Button {
                dismiss()
                store.isShowingPairingSheet = true
            } label: {
                Label("添加新电脑", systemImage: "plus.circle")
            }
        }
    }

    private var advancedLinkSection: some View {
        Section {
            NavigationLink {
                AdvancedHostSettingsView(store: store)
            } label: {
                Label("高级设置", systemImage: "gearshape")
            }
        }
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

// MARK: - Secondary Advanced Settings (Keeps Main Settings Ultra-Clean)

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
        Form {
            Section("宿主机执行策略") {
                Picker("工具审批", selection: $store.hostSettings.toolExecutionPolicy) {
                    Text("每次询问").tag("request-review")
                    Text("沙箱自动").tag("proceed-in-sandbox")
                    Text("严格模式").tag("strict")
                    Text("全部自动").tag("always-proceed")
                }
                Toggle("终端沙箱", isOn: $store.hostSettings.terminalSandboxEnabled)
                Toggle("任务时阻止休眠", isOn: $store.hostSettings.keepAwakeOnActiveRun)
                Button("同步到宿主机") {
                    Task {
                        await store.saveHostSettings(forceKeepAwake: store.hostSettings.keepAwakeOnActiveRun)
                        AgyHaptics.success()
                    }
                }
            }

            Section("内置 Tailscale 高级参数") {
                LabeledContent("设备名") {
                    TextField("agy-go-ios", text: $tsHostnameInput)
                        .multilineTextAlignment(.trailing)
                        .font(AgyTheme.monoSmall)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                LabeledContent("Auth Key") {
                    SecureField(ts.hasSavedAuthKey ? "已保存" : "可选", text: $tsAuthKeyInput)
                        .multilineTextAlignment(.trailing)
                        .font(AgyTheme.monoSmall)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                LabeledContent("Control URL") {
                    TextField(kDefaultControlURL, text: $tsControlURLInput)
                        .multilineTextAlignment(.trailing)
                        .font(AgyTheme.monoSmall)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                Button("应用并重启内置节点") {
                    Task {
                        await ts.start(
                            authKey: tsAuthKeyInput.isEmpty ? nil : tsAuthKeyInput,
                            hostname: tsHostnameInput,
                            controlURL: tsControlURLInput
                        )
                        AgyHaptics.success()
                    }
                }
            }

            Section("中继与指纹") {
                TextField("E2EE Relay URL (可选)", text: $relayUrlInput)
                    .font(AgyTheme.monoSmall)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                LabeledContent("SPKI 指纹") {
                    Text(String((store.activeHost?.spkiSha256 ?? "--").prefix(18)) + "...")
                        .font(AgyTheme.monoSmall)
                        .foregroundStyle(.secondary)
                }
                Button("保存 Relay 地址") {
                    Task {
                        guard var host = store.activeHost else { return }
                        let trimmed = relayUrlInput.trimmingCharacters(in: .whitespacesAndNewlines)
                        host.relayUrl = trimmed.isEmpty ? nil : trimmed
                        await store.saveAndConnectHost(host)
                        AgyHaptics.success()
                    }
                }
            }
        }
        .navigationTitle("高级设置")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            tsHostnameInput = ts.nodeHostname
            tsControlURLInput = ts.controlURL
            relayUrlInput = store.activeHost?.relayUrl ?? ""
        }
    }
}

extension URL: @retroactive Identifiable {
    public var id: String { absoluteString }
}
