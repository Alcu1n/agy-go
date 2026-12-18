import SwiftUI

public struct PairingSheetView: View {
    @Bindable var store: AgyAppStore
    @Environment(\.dismiss) private var dismiss

    @State private var qrJsonInput: String = ""
    @State private var manualHost: String = ""
    @State private var manualPort: String = "47831"
    @State private var isPairing = false
    @State private var errorMessage: String?
    @State private var presentedAuthURL: URL?

    private var ts: EmbeddedTailscaleManager {
        store.transport.embeddedTailscale
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section {
                    if store.transport.discoveredHosts.isEmpty {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("正在通过 Bonjour 扫描局域网宿主机 (_agy-remote._tcp)...")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                    } else {
                        ForEach(store.transport.discoveredHosts) { discovered in
                            Button {
                                manualHost = discovered.connectableHost
                                if let p = discovered.httpPort { manualPort = String(p) }
                                Task { await quickPairDirect(preferEmbeddedTailscale: false) }
                            } label: {
                                HStack {
                                    Image(systemName: "desktopcomputer")
                                        .foregroundStyle(AgyTheme.accent)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(discovered.serviceName)
                                            .font(.subheadline.weight(.semibold))
                                        Text("Bonjour LAN · \(discovered.connectableHost)")
                                            .font(AgyTheme.monoSmall)
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Text("连接")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(AgyTheme.accent)
                                }
                            }
                        }
                    }
                } header: {
                    Text("局域网自动发现")
                }

                Section {
                    if !ts.state.isBusyOrRunning {
                        Button {
                            Task {
                                AgyHaptics.mediumTap()
                                await ts.start()
                            }
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "network.badge.shield.half.filled")
                                    .foregroundStyle(AgyTheme.accent)
                                Text("登录内置 Tailscale 自动发现 Mac")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    } else if let authURL = ts.authURL {
                        Button {
                            presentedAuthURL = authURL
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "safari.fill")
                                    .foregroundStyle(AgyTheme.accent)
                                Text("打开网页完成 Tailscale 登录")
                                    .font(.subheadline.weight(.semibold))
                                Spacer()
                                Image(systemName: "arrow.up.right")
                                    .font(.caption)
                            }
                        }
                    } else if !ts.isRunning {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("正在接入 Tailnet...")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                    } else if ts.peers.isEmpty {
                        HStack {
                            Text("已在线 (\(ts.selfIPv4 ?? "100.x"))，暂未发现设备")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("刷新") {
                                Task { await ts.refreshStatusNow() }
                            }
                            .font(.caption)
                        }
                    } else {
                        ForEach(ts.peers.filter { !$0.ipv4.isEmpty }.prefix(6)) { peer in
                            Button {
                                manualHost = peer.ipv4
                                store.transport.tailscaleEngine = .embedded
                                Task { await quickPairDirect(preferEmbeddedTailscale: true) }
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: peer.osIcon)
                                        .foregroundStyle(peer.online ? AgyTheme.success : .secondary)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(peer.displayName)
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(.primary)
                                            Circle()
                                                .fill(peer.online ? AgyTheme.success : Color.secondary.opacity(0.35))
                                                .frame(width: 6, height: 6)
                                        }
                                        Text(peer.ipv4)
                                            .font(AgyTheme.monoSmall)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                    Spacer()
                                    Text("连接")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(AgyTheme.accent)
                                }
                            }
                            .disabled(isPairing)
                        }
                    }
                } header: {
                    Text("Tailscale 远程连接")
                }

                Section {
                    TextEditor(text: $qrJsonInput)
                        .font(AgyTheme.monoSmall)
                        .frame(minHeight: 88)
                    Button {
                        Task { await pairViaQR() }
                    } label: {
                        HStack {
                            Spacer()
                            if isPairing { ProgressView() }
                            Text("零信任配对 (SPKI + X25519)")
                                .font(.subheadline.weight(.semibold))
                            Spacer()
                        }
                    }
                    .disabled(qrJsonInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isPairing)
                } header: {
                    Text("扫码 / 粘贴宿主机配对二维码数据")
                } footer: {
                    Text("在 Mac 上运行 agy-bridge start 或打开 AgyBridge Menu Bar 复制配对 JSON 粘贴于此。")
                }

                Section {
                    HStack {
                        Text("地址")
                        Spacer()
                        TextField("192.168.1.x 或 Tailscale 主机名", text: $manualHost)
                            .multilineTextAlignment(.trailing)
                            .font(AgyTheme.monoFont)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    HStack {
                        Text("端口")
                        Spacer()
                        TextField("47831", text: $manualPort)
                            .multilineTextAlignment(.trailing)
                            .font(AgyTheme.monoFont)
                            .keyboardType(.numberPad)
                    }
                    Button("一键拉取配对并连接") {
                        Task { await quickPairDirect(preferEmbeddedTailscale: false) }
                    }
                    .disabled(isPairing)
                } header: {
                    Text("快速直连 / Tailscale MagicDNS")
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(AgyTheme.danger)
                    }
                }
            }
            .navigationTitle("配对 Antigravity 宿主机")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .onAppear {
                store.transport.startBonjourDiscovery()
            }
            .onChange(of: ts.authURL) { _, newURL in
                presentedAuthURL = newURL
            }
            .sheet(item: $presentedAuthURL) { url in
                TailscaleSafariAuthSheet(url: url)
                    .ignoresSafeArea()
            }
        }
    }

    private func pairViaQR() async {
        isPairing = true
        errorMessage = nil
        do {
            try await store.pairWithQRString(qrJsonInput)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
        isPairing = false
    }

    private func quickPairDirect(preferEmbeddedTailscale: Bool) async {
        isPairing = true
        errorMessage = nil
        let port = Int(manualPort) ?? 47831
        let ok = await store.tryAutoConnectLocalBridge(
            host: manualHost.trimmingCharacters(in: .whitespaces),
            port: port,
            preferEmbeddedTailscale: preferEmbeddedTailscale
        )
        isPairing = false
        if ok {
            dismiss()
        } else {
            errorMessage = "无法连接到 \(manualHost):\(port)，请确认宿主机已运行 agy-bridge"
        }
    }
}
