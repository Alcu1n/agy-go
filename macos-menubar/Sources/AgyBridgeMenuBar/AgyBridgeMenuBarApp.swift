import SwiftUI
import AppKit

private enum BridgePalette {
    static let accent = Color(red: 0.38, green: 0.52, blue: 1.00)
    static let online = Color(red: 0.19, green: 0.78, blue: 0.49)
    static let warning = Color(red: 0.96, green: 0.69, blue: 0.18)
    static let danger = Color(red: 0.93, green: 0.34, blue: 0.36)
}

/// Bespoke geometric emblem matching Agy Go iOS app icon.
struct AgyPrismEmblem: View {
    var size: CGFloat = 20
    var tint: Color = BridgePalette.accent

    var body: some View {
        Canvas { ctx, canvasSize in
            let w = canvasSize.width
            let h = canvasSize.height
            let gap = w * 0.048

            var left = Path()
            left.move(to: CGPoint(x: w * 0.5 - gap, y: h * 0.08))
            left.addLine(to: CGPoint(x: w * 0.12, y: h * 0.73))
            left.addLine(to: CGPoint(x: w * 0.5 - gap, y: h * 0.57))
            left.closeSubpath()
            ctx.fill(left, with: .color(tint))

            var right = Path()
            right.move(to: CGPoint(x: w * 0.5 + gap, y: h * 0.08))
            right.addLine(to: CGPoint(x: w * 0.88, y: h * 0.73))
            right.addLine(to: CGPoint(x: w * 0.5 + gap, y: h * 0.57))
            right.closeSubpath()
            ctx.fill(right, with: .color(tint.opacity(0.62)))

            var arc = Path()
            arc.move(to: CGPoint(x: w * 0.21, y: h * 0.89))
            arc.addQuadCurve(
                to: CGPoint(x: w * 0.79, y: h * 0.89),
                control: CGPoint(x: w * 0.5, y: h * 0.78)
            )
            ctx.stroke(arc, with: .color(tint.opacity(0.78)), style: StrokeStyle(lineWidth: max(1.2, w * 0.068), lineCap: .round))
        }
        .frame(width: size, height: size)
    }
}

struct BridgePopoverView: View {
    @Bindable var manager: BridgeManager
    @Environment(\.openWindow) private var openWindow
    @State private var isHoveringQR = false

    var body: some View {
        VStack(spacing: 0) {
            headerBar

            Divider().opacity(0.5)

            if let toast = manager.copiedFeedback {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(BridgePalette.online)
                    Text(toast)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(.primary)
                }
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity)
                .background(BridgePalette.online.opacity(0.11))
                .transition(.move(edge: .top).combined(with: .opacity))
            }

            if let err = manager.lastErrorMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(BridgePalette.danger)
                    Text(err)
                        .font(.system(size: 11))
                        .foregroundStyle(BridgePalette.danger)
                        .lineLimit(2)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(BridgePalette.danger.opacity(0.08))
            }

            Group {
                switch manager.phase {
                case .online:
                    onlineContent
                case .starting:
                    startingContent
                case .offline:
                    offlineContent(message: "后台桥接服务未运行，启动后手机即可局域网或 Tailscale 自动连接。")
                case .error(let msg):
                    offlineContent(message: msg)
                }
            }
            .animation(.easeOut(duration: 0.2), value: manager.phase)
            .animation(.easeOut(duration: 0.18), value: manager.selectedTab)

            Divider().opacity(0.5)

            footerControls
        }
        .frame(width: 344)
        .animation(.easeOut(duration: 0.18), value: manager.copiedFeedback)
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(BridgePalette.accent.opacity(0.14))
                    .frame(width: 30, height: 30)
                AgyPrismEmblem(size: 17, tint: statusTint)
            }

            VStack(alignment: .leading, spacing: 1) {
                Text(manager.status?.hostName ?? "Agy Go Bridge")
                    .font(.system(size: 13.5, weight: .semibold))
                    .lineLimit(1)

                HStack(spacing: 5) {
                    Circle()
                        .fill(statusTint)
                        .frame(width: 6, height: 6)
                    Text(statusSubtitle)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            if manager.phase == .online {
                Button {
                    openSpotlight()
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 11, weight: .semibold))
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.borderless)
                .help("放大配对二维码")

                Button {
                    Task { await manager.restartBridgeService() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11.5, weight: .semibold))
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.borderless)
                .disabled(manager.isPerformingServiceAction)
                .help("重启后台服务")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private var statusTint: Color {
        switch manager.phase {
        case .online: return BridgePalette.online
        case .starting: return BridgePalette.warning
        case .offline, .error: return Color.secondary
        }
    }

    private var statusSubtitle: String {
        switch manager.phase {
        case .online:
            if let runs = manager.status?.activeRunCount, runs > 0 {
                return "在线 · \(runs) 个任务运行中"
            }
            return "在线 · 运行 \(manager.uptimeText)"
        case .starting:
            return "正在启动服务…"
        case .offline:
            return "已停止"
        case .error:
            return "需要升级"
        }
    }

    // MARK: - Online Content

    private var onlineContent: some View {
        VStack(spacing: 12) {
            Picker("", selection: $manager.selectedTab) {
                Text("扫码配对").tag(0)
                Text("已配对 (\(manager.shortDeviceList.count))").tag(1)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(.horizontal, 14)
            .padding(.top, 10)

            if manager.selectedTab == 0 {
                pairingTab
            } else {
                devicesTab
            }
        }
        .padding(.bottom, 12)
    }

    private var pairingTab: some View {
        VStack(spacing: 12) {
            // Crisp QR Stage
            Button {
                openSpotlight()
            } label: {
                ZStack {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(Color.white)
                        .frame(width: 176, height: 176)
                        .shadow(color: Color.black.opacity(0.10), radius: 10, x: 0, y: 3)

                    if let link = manager.status?.pairingDeepLink,
                       let img = manager.qrImage(for: link) {
                        Image(nsImage: img)
                            .interpolation(.none)
                            .resizable()
                            .scaledToFit()
                            .frame(width: 152, height: 152)
                    } else {
                        ProgressView()
                            .controlSize(.small)
                    }

                    if isHoveringQR {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(Color.black.opacity(0.55))
                            .frame(width: 176, height: 176)
                        VStack(spacing: 4) {
                            Image(systemName: "viewfinder")
                                .font(.system(size: 18, weight: .semibold))
                            Text("点击放大扫码")
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                        .foregroundStyle(.white)
                    }
                }
            }
            .buttonStyle(.plain)
            .onHover { isHoveringQR = $0 }
            .help("点击弹出大图配对窗口，支持 iPhone 系统相机直接扫码")

            Text("用 iPhone 系统相机或 Agy Go 扫码即连")
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)

            // 6-Digit Pairing Code + Countdown Bar
            VStack(spacing: 6) {
                HStack(spacing: 8) {
                    Text(manager.formattedPairingCode)
                        .font(.system(size: 21, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .tracking(1.0)
                        .foregroundStyle(.primary)

                    Spacer()

                    Button {
                        if let code = manager.status?.pairingCode {
                            manager.copy(code, feedback: "已复制 6 位配对码")
                        }
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .buttonStyle(.borderless)
                    .help("复制 6 位配对码")

                    Button {
                        if let link = manager.status?.pairingDeepLink {
                            manager.copy(link, feedback: "已复制配对链接")
                        }
                    } label: {
                        Image(systemName: "link")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .buttonStyle(.borderless)
                    .help("复制 agygo:// 一键配对链接")

                    Button {
                        Task { await manager.rotatePairing() }
                    } label: {
                        if manager.isRotatingPairing {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.triangle.2.circlepath")
                                .font(.system(size: 11.5, weight: .medium))
                        }
                    }
                    .buttonStyle(.borderless)
                    .help("刷新配对码")
                }

                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color.primary.opacity(0.08))
                        Capsule()
                            .fill(manager.pairingRemainingSeconds < 45 ? BridgePalette.warning : BridgePalette.accent)
                            .frame(width: max(2, geo.size.width * manager.pairingProgress))
                    }
                }
                .frame(height: 3)

                HStack {
                    Text("一次性配对码")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.tertiary)
                    Spacer()
                    Text("\(manager.formattedCountdown) 后自动刷新")
                        .font(.system(size: 10.5, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .padding(.horizontal, 14)

            // Network Endpoints Strip
            VStack(spacing: 4) {
                if let lan = manager.status?.lanIp, let port = manager.status?.httpPort {
                    endpointRow(
                        icon: "wifi",
                        label: "局域网",
                        value: "\(lan):\(port)",
                        copyToast: "已复制局域网地址"
                    )
                }
                if let ts = manager.status?.tailscaleIp, !ts.isEmpty {
                    endpointRow(
                        icon: "network",
                        label: "Tailscale",
                        value: ts,
                        copyToast: "已复制 Tailscale IP"
                    )
                }
            }
            .padding(.horizontal, 14)

            if let st = manager.status {
                HStack(spacing: 6) {
                    Text("\(st.projectCount) 个项目")
                    Text("·").foregroundStyle(.quaternary)
                    Text("\(st.conversationCount) 条会话")
                    Text("·").foregroundStyle(.quaternary)
                    Text("Antigravity \(st.agyVersion)")
                }
                .font(.system(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(.secondary)
            }
        }
    }

    private func endpointRow(icon: String, label: String, value: String, copyToast: String) -> some View {
        Button {
            manager.copy(value, feedback: copyToast)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
                    .frame(width: 14)
                Text(label)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                Spacer()
                Text(value)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(.primary)
                Image(systemName: "doc.on.doc")
                    .font(.system(size: 9.5))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5.5)
            .background(Color.primary.opacity(0.03), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    // MARK: - Devices Tab

    private var devicesTab: some View {
        VStack(spacing: 8) {
            if manager.shortDeviceList.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "iphone.badge.play")
                        .font(.system(size: 26))
                        .foregroundStyle(.tertiary)
                    Text("暂无已配对手机")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(.secondary)
                    Button("去扫码配对") {
                        manager.selectedTab = 0
                    }
                    .controlSize(.small)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 36)
            } else {
                ScrollView {
                    VStack(spacing: 4) {
                        ForEach(manager.shortDeviceList) { dev in
                            HStack(spacing: 10) {
                                Image(systemName: dev.iconName)
                                    .font(.system(size: 14))
                                    .foregroundStyle(BridgePalette.accent)
                                    .frame(width: 22)

                                VStack(alignment: .leading, spacing: 1) {
                                    Text(dev.clientName)
                                        .font(.system(size: 12.5, weight: .medium))
                                        .lineLimit(1)
                                    Text("最近活跃 · \(dev.relativeLastSeen)")
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(.secondary)
                                }

                                Spacer()

                                if manager.pendingRevokeClientId == dev.clientId {
                                    HStack(spacing: 4) {
                                        Button("确认") {
                                            Task { await manager.revokeDevice(clientId: dev.clientId) }
                                        }
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(BridgePalette.danger)
                                        .buttonStyle(.borderless)

                                        Button("取消") {
                                            manager.pendingRevokeClientId = nil
                                        }
                                        .font(.system(size: 11))
                                        .foregroundStyle(.secondary)
                                        .buttonStyle(.borderless)
                                    }
                                } else {
                                    Button("移除") {
                                        manager.pendingRevokeClientId = dev.clientId
                                    }
                                    .font(.system(size: 11))
                                    .foregroundStyle(.secondary)
                                    .buttonStyle(.borderless)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        }
                    }
                    .padding(.horizontal, 14)
                }
                .frame(maxHeight: 230)
            }
        }
    }

    // MARK: - Offline & Starting States

    private var startingContent: some View {
        VStack(spacing: 12) {
            ProgressView()
                .controlSize(.regular)
            Text("正在启动 Agy Go 桥接服务…")
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    }

    private func offlineContent(message: String) -> some View {
        VStack(spacing: 14) {
            AgyPrismEmblem(size: 38, tint: .secondary.opacity(0.5))
            Text(message)
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .lineSpacing(3)
                .padding(.horizontal, 20)

            Button {
                Task { await manager.startBridgeService() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "play.fill")
                        .font(.system(size: 11))
                    Text("一键启动后台服务")
                        .font(.system(size: 12.5, weight: .semibold))
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 7)
            }
            .buttonStyle(.borderedProminent)
            .tint(BridgePalette.accent)
            .disabled(manager.isPerformingServiceAction)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 34)
    }

    // MARK: - Footer Controls

    private var footerControls: some View {
        VStack(spacing: 9) {
            HStack {
                Toggle(isOn: Binding(
                    get: { manager.autoStartEnabled },
                    set: { enabled in Task { await manager.setAutoStart(enabled) } }
                )) {
                    Text("开机无感自启")
                        .font(.system(size: 12))
                }
                .toggleStyle(.switch)
                .controlSize(.mini)

                Spacer(minLength: 14)

                Toggle(isOn: Binding(
                    get: { manager.effectiveKeepAwake },
                    set: { enabled in Task { await manager.setKeepAwake(enabled) } }
                )) {
                    Text("防休眠")
                        .font(.system(size: 12))
                }
                .toggleStyle(.switch)
                .controlSize(.mini)
            }

            HStack(spacing: 12) {
                if manager.phase == .online {
                    footerLink("停止", icon: "stop.circle") {
                        Task { await manager.stopBridgeService() }
                    }
                }
                footerLink("日志", icon: "doc.text") {
                    manager.openLogs()
                }
                footerLink("Antigravity", icon: "arrow.up.forward.app") {
                    manager.openAntigravity()
                }
                Spacer()
                footerLink("退出", icon: "power") {
                    NSApplication.shared.terminate(nil)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private func footerLink(_ title: String, icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 3.5) {
                Image(systemName: icon)
                    .font(.system(size: 10.5))
                Text(title)
                    .font(.system(size: 11.5))
            }
            .foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
    }

    private func openSpotlight() {
        openWindow(id: "pairing-spotlight")
        NSApplication.shared.activate(ignoringOtherApps: true)
    }
}

/// Large floating QR spotlight window for effortless cross-desk scanning with iPhone Camera.
struct PairingSpotlightView: View {
    @Bindable var manager: BridgeManager

    var body: some View {
        VStack(spacing: 18) {
            HStack(spacing: 10) {
                AgyPrismEmblem(size: 22, tint: BridgePalette.accent)
                VStack(alignment: .leading, spacing: 1) {
                    Text("连接你的 iPhone")
                        .font(.system(size: 16, weight: .semibold))
                    Text(manager.status?.hostName ?? "Agy Go Bridge")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }

            ZStack {
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(Color.white)
                    .frame(width: 268, height: 268)
                    .shadow(color: Color.black.opacity(0.14), radius: 16, x: 0, y: 6)

                if let link = manager.status?.pairingDeepLink,
                   let img = manager.qrImage(for: link) {
                    Image(nsImage: img)
                        .interpolation(.none)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 232, height: 232)
                } else {
                    ProgressView()
                }
            }

            VStack(spacing: 8) {
                Text(manager.formattedPairingCode)
                    .font(.system(size: 30, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .tracking(1.6)

                Text("iPhone 系统相机扫码即连\n或在 Agy Go 输入上方 6 位配对码")
                    .font(.system(size: 12.5))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)

                Text("\(manager.formattedCountdown) 后自动刷新")
                    .font(.system(size: 11, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(.tertiary)
            }

            HStack(spacing: 10) {
                Button {
                    if let link = manager.status?.pairingDeepLink {
                        manager.copy(link, feedback: "已复制配对链接")
                    }
                } label: {
                    Label("复制链接", systemImage: "link")
                }
                .controlSize(.large)

                Button {
                    Task { await manager.rotatePairing() }
                } label: {
                    Label("刷新", systemImage: "arrow.triangle.2.circlepath")
                }
                .controlSize(.large)
                .buttonStyle(.borderedProminent)
                .tint(BridgePalette.accent)
            }

            if let toast = manager.copiedFeedback {
                Text(toast)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(BridgePalette.online)
            }
        }
        .padding(24)
        .frame(width: 368, height: 528)
    }
}

@main
struct AgyBridgeMenuBarApp: App {
    @State private var manager = BridgeManager()

    init() {
        // Optional headless preview snapshot mode for visual acceptance verification
        if let idx = CommandLine.arguments.firstIndex(of: "--snapshot"),
           idx + 1 < CommandLine.arguments.count {
            let outDir = CommandLine.arguments[idx + 1]
            Task { @MainActor in
                await Self.renderSnapshots(to: outDir)
                exit(0)
            }
        }
    }

    var body: some Scene {
        MenuBarExtra {
            BridgePopoverView(manager: manager)
        } label: {
            Image(nsImage: BridgeManager.makeMenuBarTemplateImage())
                .accessibilityLabel("Agy Go Bridge")
        }
        .menuBarExtraStyle(.window)

        Window("扫码配对 · Agy Go", id: "pairing-spotlight") {
            PairingSpotlightView(manager: manager)
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentSize)
    }

    @MainActor
    private static func renderSnapshots(to outDir: String) async {
        let fm = FileManager.default
        try? fm.createDirectory(atPath: outDir, withIntermediateDirectories: true)

        let mgr = BridgeManager()
        await mgr.refresh()
        mgr.autoStartEnabled = fm.fileExists(atPath: mgr.bridgePlistURL.path)

        func capture<V: View>(_ view: V, name: String, width: CGFloat, appearance: NSAppearance.Name) {
            let nsAppearance = NSAppearance(named: appearance)
            NSApplication.shared.appearance = nsAppearance
            let isDark = (appearance == .darkAqua)
            let bgColor = isDark
                ? Color(red: 0.11, green: 0.12, blue: 0.15)
                : Color(red: 0.96, green: 0.97, blue: 0.985)
            let wrapped = view
                .frame(width: width)
                .background(bgColor)
                .environment(\.colorScheme, isDark ? .dark : .light)

            let hosting = NSHostingView(rootView: wrapped)
            hosting.appearance = nsAppearance
            let fitting = hosting.fittingSize
            let targetSize = NSSize(width: width, height: max(fitting.height, 260))
            hosting.frame = NSRect(origin: .zero, size: targetSize)

            let window = NSWindow(
                contentRect: NSRect(origin: NSPoint(x: -5000, y: -5000), size: targetSize),
                styleMask: [.borderless],
                backing: .buffered,
                defer: false
            )
            window.appearance = nsAppearance
            window.isOpaque = true
            window.backgroundColor = isDark
                ? NSColor(red: 0.11, green: 0.12, blue: 0.15, alpha: 1)
                : NSColor(red: 0.96, green: 0.97, blue: 0.985, alpha: 1)
            window.contentView = hosting
            window.displayIfNeeded()
            hosting.layoutSubtreeIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.12))

            let outPath = "\(outDir)/\(name)"
            nsAppearance?.performAsCurrentDrawingAppearance {
                if let rep = hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds) {
                    hosting.cacheDisplay(in: hosting.bounds, to: rep)
                    if let png = rep.representation(using: .png, properties: [:]) {
                        try? png.write(to: URL(fileURLWithPath: outPath))
                    }
                }
            }
            window.orderOut(nil)
        }

        mgr.selectedTab = 0
        capture(BridgePopoverView(manager: mgr), name: "macos_popover_online_dark.png", width: 344, appearance: .darkAqua)
        capture(BridgePopoverView(manager: mgr), name: "macos_popover_online_light.png", width: 344, appearance: .aqua)

        mgr.selectedTab = 1
        capture(BridgePopoverView(manager: mgr), name: "macos_popover_devices_dark.png", width: 344, appearance: .darkAqua)

        mgr.selectedTab = 0
        capture(PairingSpotlightView(manager: mgr), name: "macos_spotlight_dark.png", width: 368, appearance: .darkAqua)

        let offlineMgr = BridgeManager()
        offlineMgr.phase = .offline
        offlineMgr.status = nil
        capture(BridgePopoverView(manager: offlineMgr), name: "macos_popover_offline_dark.png", width: 344, appearance: .darkAqua)
    }
}
