import Foundation
import AppKit
import CoreImage.CIFilterBuiltins
import IOKit.pwr_mgt
import Observation

struct PairedDeviceInfo: Codable, Identifiable, Sendable {
    let clientId: String
    let clientName: String
    let pairedAtMs: Int64
    let lastSeenMs: Int64

    var id: String { clientId }

    var relativeLastSeen: String {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let diffSec = max(0, (nowMs - lastSeenMs) / 1000)
        if diffSec < 60 { return "刚刚" }
        if diffSec < 3600 { return "\(diffSec / 60) 分钟前" }
        if diffSec < 86400 { return "\(diffSec / 3600) 小时前" }
        let days = diffSec / 86400
        if days < 30 { return "\(days) 天前" }
        let fmt = DateFormatter()
        fmt.dateFormat = "MM/dd"
        return fmt.string(from: Date(timeIntervalSince1970: Double(lastSeenMs) / 1000.0))
    }

    var iconName: String {
        let lower = clientName.lowercased()
        if lower.contains("ipad") { return "ipad" }
        if lower.contains("mac") { return "macbook" }
        return "iphone"
    }
}

struct AdminStatus: Codable, Sendable {
    let ok: Bool
    let pid: Int
    let mode: String
    let hostId: String
    let hostName: String
    let lanIp: String
    let tailscaleIp: String?
    let httpPort: Int
    let tlsPort: Int?
    let tlsEnabled: Bool
    let protocolVersion: String
    let agyVersion: String
    let uptimeSec: Int
    let keepAwake: Bool
    let projectCount: Int
    let conversationCount: Int
    let activeRunCount: Int
    let pairedDevices: [PairedDeviceInfo]
    let pairingCode: String
    let pairingExpiresAtMs: Int64
    let pairingDeepLink: String
    let pairingQrJson: String
    let spkiSha256: String
}

enum BridgeServicePhase: Equatable {
    case starting
    case online
    case offline
    case error(String)
}

@MainActor
@Observable
final class BridgeManager {
    static let bridgeAgentLabel = "com.agygo.bridge"
    static let menuBarAgentLabel = "com.agygo.menubar"
    static let defaultPort = 47831
    static let pairingTotalSeconds: Double = 300

    var phase: BridgeServicePhase = .starting
    var status: AdminStatus?
    var autoStartEnabled: Bool = false
    var keepAwakeLocal: Bool = false
    var bridgePort: Int = BridgeManager.defaultPort
    var isRotatingPairing: Bool = false
    var isPerformingServiceAction: Bool = false
    var lastErrorMessage: String?
    var copiedFeedback: String?
    var pendingRevokeClientId: String?
    var selectedTab: Int = 0 // 0: 配对与服务, 1: 已配对
    var nowDate: Date = Date()

    private var pollTask: Task<Void, Never>?
    private var tickTask: Task<Void, Never>?
    private var copyResetTask: Task<Void, Never>?
    private var assertionID: IOPMAssertionID = 0
    private var qrImageCache: (payload: String, image: NSImage)?
    private var hasAutoRotatedExpired = false

    let repoRoot: String
    let nodeBinary: String
    let logFileURL: URL
    let bridgePlistURL: URL
    let menuBarPlistURL: URL

    init() {
        let infoRepo = Bundle.main.infoDictionary?["AgyRepoPath"] as? String
        let resolvedRepo = Self.discoverRepoRoot(preferred: infoRepo)
        self.repoRoot = resolvedRepo
        self.nodeBinary = Self.discoverNodeBinary()
        let home = FileManager.default.homeDirectoryForCurrentUser
        self.logFileURL = home.appendingPathComponent("Library/Logs/agy-go-bridge.log")
        self.bridgePlistURL = home.appendingPathComponent("Library/LaunchAgents/\(Self.bridgeAgentLabel).plist")
        self.menuBarPlistURL = home.appendingPathComponent("Library/LaunchAgents/\(Self.menuBarAgentLabel).plist")
        self.autoStartEnabled = FileManager.default.fileExists(atPath: bridgePlistURL.path)

        startLoops()
    }

    private static func discoverRepoRoot(preferred: String?) -> String {
        let fm = FileManager.default
        if let preferred, !preferred.isEmpty, fm.fileExists(atPath: "\(preferred)/bridge-node/src/index.ts") {
            return preferred
        }
        let candidates = [
            "/Volumes/DevSSD/Coding/Agy Go",
            fm.currentDirectoryPath
        ]
        for path in candidates where fm.fileExists(atPath: "\(path)/bridge-node/src/index.ts") {
            return path
        }
        return "/Volumes/DevSSD/Coding/Agy Go"
    }

    private static func discoverNodeBinary() -> String {
        let candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node"
        ]
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return path
        }
        return "node"
    }

    func startLoops() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: .seconds(2.5))
            }
        }
        tickTask?.cancel()
        tickTask = Task { [weak self] in
            while !Task.isCancelled {
                await MainActor.run {
                    guard let self else { return }
                    self.nowDate = Date()
                    if let expMs = self.status?.pairingExpiresAtMs, expMs > 0 {
                        let remaining = (Double(expMs) - self.nowDate.timeIntervalSince1970 * 1000) / 1000
                        if remaining <= 1 && !self.hasAutoRotatedExpired && !self.isRotatingPairing && self.phase == .online {
                            self.hasAutoRotatedExpired = true
                            Task { await self.rotatePairing() }
                        }
                    }
                }
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    var pairingRemainingSeconds: Int {
        guard let expMs = status?.pairingExpiresAtMs, expMs > 0 else { return 0 }
        let rem = (Double(expMs) - nowDate.timeIntervalSince1970 * 1000) / 1000
        return max(0, Int(ceil(rem)))
    }

    var pairingProgress: Double {
        let rem = Double(pairingRemainingSeconds)
        return max(0, min(1, rem / Self.pairingTotalSeconds))
    }

    var formattedCountdown: String {
        let sec = pairingRemainingSeconds
        return String(format: "%d:%02d", sec / 60, sec % 60)
    }

    var formattedPairingCode: String {
        let raw = status?.pairingCode ?? ""
        guard raw.count == 6 else { return raw.isEmpty ? "——— ———" : raw }
        let idx = raw.index(raw.startIndex, offsetBy: 3)
        return "\(raw[..<idx]) \(raw[idx...])"
    }

    var effectiveKeepAwake: Bool {
        status?.keepAwake ?? keepAwakeLocal
    }

    var uptimeText: String {
        guard let sec = status?.uptimeSec else { return "—" }
        if sec < 60 { return "\(sec)s" }
        if sec < 3600 { return "\(sec / 60)m" }
        let h = sec / 3600
        let m = (sec % 3600) / 60
        return m > 0 ? "\(h)h \(m)m" : "\(h)h"
    }

    var shortDeviceList: [PairedDeviceInfo] {
        status?.pairedDevices ?? []
    }

    func refresh() async {
        autoStartEnabled = FileManager.default.fileExists(atPath: bridgePlistURL.path)
        guard let url = URL(string: "http://127.0.0.1:\(bridgePort)/v1/admin/status") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2.0
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                phase = .offline
                status = nil
                return
            }
            let decoded = try JSONDecoder().decode(AdminStatus.self, from: data)
            status = decoded
            phase = .online
            lastErrorMessage = nil
            if pairingRemainingSeconds > 5 {
                hasAutoRotatedExpired = false
            }
        } catch {
            // Check legacy /health in case an older bridge instance is still running on :47831
            if await isLegacyBridgeAlive() {
                phase = .error("检测到旧版桥接服务，点击重启以升级配对码与可视化控制")
            } else if !isPerformingServiceAction {
                phase = .offline
            }
            status = nil
        }
    }

    private func isLegacyBridgeAlive() async -> Bool {
        guard let url = URL(string: "http://127.0.0.1:\(bridgePort)/health") else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.2
        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            return (resp as? HTTPURLResponse)?.statusCode == 200
        } catch {
            return false
        }
    }

    func rotatePairing() async {
        guard !isRotatingPairing else { return }
        isRotatingPairing = true
        defer { isRotatingPairing = false }
        guard let url = URL(string: "http://127.0.0.1:\(bridgePort)/v1/admin/rotate-pairing") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 3.0
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            if let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                status = try JSONDecoder().decode(AdminStatus.self, from: data)
                hasAutoRotatedExpired = false
                flashFeedback("已刷新配对码")
            }
        } catch {
            lastErrorMessage = "刷新配对码失败"
        }
    }

    func revokeDevice(clientId: String) async {
        pendingRevokeClientId = nil
        guard let url = URL(string: "http://127.0.0.1:\(bridgePort)/v1/admin/devices/revoke") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["clientId": clientId])
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            if let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                struct RevokeResp: Codable { let revoked: Bool }
                _ = try? JSONDecoder().decode(RevokeResp.self, from: data)
                await refresh()
                flashFeedback("已移除设备授权")
            }
        } catch {
            lastErrorMessage = "移除设备失败"
        }
    }

    func setKeepAwake(_ enabled: Bool) async {
        keepAwakeLocal = enabled
        applyLocalIOPMAssertion(enabled)
        guard let url = URL(string: "http://127.0.0.1:\(bridgePort)/v1/admin/keep-awake") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["enabled": enabled])
        _ = try? await URLSession.shared.data(for: req)
        await refresh()
    }

    private func applyLocalIOPMAssertion(_ enabled: Bool) {
        if enabled {
            if assertionID == 0 {
                let reason = "Agy Go Remote Session Keep-Awake" as CFString
                let res = IOPMAssertionCreateWithName(
                    kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                    IOPMAssertionLevel(kIOPMAssertionLevelOn),
                    reason,
                    &assertionID
                )
                if res != kIOReturnSuccess {
                    assertionID = 0
                }
            }
        } else if assertionID != 0 {
            IOPMAssertionRelease(assertionID)
            assertionID = 0
        }
    }

    // MARK: - LaunchAgent Zero-Touch Service Management

    func startBridgeService() async {
        isPerformingServiceAction = true
        phase = .starting
        lastErrorMessage = nil
        defer { isPerformingServiceAction = false }

        do {
            if !FileManager.default.fileExists(atPath: bridgePlistURL.path) {
                try writeBridgeLaunchAgentPlist()
            }
            let uid = getuid()
            let domain = "gui/\(uid)"
            // Ensure no stale manual bridge holds :47831
            await runProcess("/bin/launchctl", ["bootstrap", domain, bridgePlistURL.path])
            await runProcess("/bin/launchctl", ["kickstart", "-k", "\(domain)/\(Self.bridgeAgentLabel)"])
            autoStartEnabled = true

            for _ in 0..<18 {
                try? await Task.sleep(for: .milliseconds(300))
                await refresh()
                if phase == .online {
                    flashFeedback("服务已启动")
                    return
                }
            }
            if phase != .online {
                lastErrorMessage = "启动超时，请点击「日志」排查"
                phase = .offline
            }
        } catch {
            lastErrorMessage = "启动失败：\(error.localizedDescription)"
            phase = .offline
        }
    }

    func restartBridgeService() async {
        isPerformingServiceAction = true
        phase = .starting
        defer { isPerformingServiceAction = false }

        let uid = getuid()
        let domain = "gui/\(uid)"
        if FileManager.default.fileExists(atPath: bridgePlistURL.path) {
            await runProcess("/bin/launchctl", ["kickstart", "-k", "\(domain)/\(Self.bridgeAgentLabel)"])
        } else {
            await startBridgeService()
            return
        }
        for _ in 0..<16 {
            try? await Task.sleep(for: .milliseconds(300))
            await refresh()
            if phase == .online {
                flashFeedback("服务已重启")
                return
            }
        }
    }

    func stopBridgeService() async {
        isPerformingServiceAction = true
        defer { isPerformingServiceAction = false }
        let uid = getuid()
        let domain = "gui/\(uid)"
        await runProcess("/bin/launchctl", ["bootout", "\(domain)/\(Self.bridgeAgentLabel)"])
        try? await Task.sleep(for: .milliseconds(300))
        status = nil
        phase = .offline
        flashFeedback("服务已停止")
    }

    func setAutoStart(_ enabled: Bool) async {
        let uid = getuid()
        let domain = "gui/\(uid)"
        if enabled {
            do {
                try writeBridgeLaunchAgentPlist()
                try writeMenuBarLaunchAgentPlist()
                await runProcess("/bin/launchctl", ["bootstrap", domain, bridgePlistURL.path])
                autoStartEnabled = true
                flashFeedback("已开启开机无感自启")
                await refresh()
            } catch {
                lastErrorMessage = "无法写入开机启动项：\(error.localizedDescription)"
            }
        } else {
            await runProcess("/bin/launchctl", ["bootout", "\(domain)/\(Self.bridgeAgentLabel)"])
            try? FileManager.default.removeItem(at: bridgePlistURL)
            try? FileManager.default.removeItem(at: menuBarPlistURL)
            autoStartEnabled = false
            flashFeedback("已关闭开机自启")
        }
    }

    private func writeBridgeLaunchAgentPlist() throws {
        let parent = bridgePlistURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: logFileURL.deletingLastPathComponent(), withIntermediateDirectories: true)

        let entryScript = "\(repoRoot)/bridge-node/src/index.ts"
        let plist: [String: Any] = [
            "Label": Self.bridgeAgentLabel,
            "ProgramArguments": [
                nodeBinary,
                "--experimental-strip-types",
                entryScript,
                "start",
                "--port", String(bridgePort),
                "--no-tls",
                "--workspace", repoRoot
            ],
            "WorkingDirectory": "\(repoRoot)/bridge-node",
            "EnvironmentVariables": [
                "PATH": "/opt/homebrew/bin:/usr/local/bin:/Users/\(NSUserName())/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                "HOME": FileManager.default.homeDirectoryForCurrentUser.path
            ],
            "RunAtLoad": true,
            "KeepAlive": true,
            "ThrottleInterval": 3,
            "StandardOutPath": logFileURL.path,
            "StandardErrorPath": logFileURL.path
        ]
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try data.write(to: bridgePlistURL, options: .atomic)
    }

    private func writeMenuBarLaunchAgentPlist() throws {
        let appExec = "/Applications/Agy Go Bridge.app/Contents/MacOS/AgyBridgeMenuBar"
        guard FileManager.default.isExecutableFile(atPath: appExec) else { return }
        let plist: [String: Any] = [
            "Label": Self.menuBarAgentLabel,
            "ProgramArguments": [appExec],
            "RunAtLoad": true,
            "LimitLoadToSessionType": "Aqua"
        ]
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try data.write(to: menuBarPlistURL, options: .atomic)
    }

    @discardableResult
    private func runProcess(_ launchPath: String, _ arguments: [String]) async -> Int32 {
        await withCheckedContinuation { continuation in
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: launchPath)
            proc.arguments = arguments
            proc.standardOutput = Pipe()
            proc.standardError = Pipe()
            proc.terminationHandler = { p in
                continuation.resume(returning: p.terminationStatus)
            }
            do {
                try proc.run()
            } catch {
                continuation.resume(returning: -1)
            }
        }
    }

    // MARK: - Copy, Links & Utilities

    func copy(_ text: String, feedback: String) {
        guard !text.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        flashFeedback(feedback)
    }

    func flashFeedback(_ message: String) {
        copiedFeedback = message
        copyResetTask?.cancel()
        copyResetTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1.8))
            await MainActor.run {
                if self?.copiedFeedback == message {
                    self?.copiedFeedback = nil
                }
            }
        }
    }

    func openLogs() {
        if !FileManager.default.fileExists(atPath: logFileURL.path) {
            try? "".write(to: logFileURL, atomically: true, encoding: .utf8)
        }
        NSWorkspace.shared.open(logFileURL)
    }

    func openAntigravity() {
        let appURL = URL(fileURLWithPath: "/Applications/Antigravity.app")
        if FileManager.default.fileExists(atPath: appURL.path) {
            NSWorkspace.shared.openApplication(at: appURL, configuration: NSWorkspace.OpenConfiguration())
        }
    }

    func qrImage(for payload: String) -> NSImage? {
        guard !payload.isEmpty else { return nil }
        if let cached = qrImageCache, cached.payload == payload {
            return cached.image
        }
        guard let data = payload.data(using: .utf8) else { return nil }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = data
        filter.correctionLevel = "M"
        guard let raw = filter.outputImage else { return nil }

        // High-contrast deep graphite modules on pure white for crisp readability and optical harmony
        let colorFilter = CIFilter.falseColor()
        colorFilter.inputImage = raw
        colorFilter.color0 = CIColor(red: 0.055, green: 0.067, blue: 0.095)
        colorFilter.color1 = CIColor(red: 1, green: 1, blue: 1)
        let colored = colorFilter.outputImage ?? raw

        let scaled = colored.transformed(by: CGAffineTransform(scaleX: 12, y: 12))
        let ctx = CIContext(options: [.useSoftwareRenderer: false])
        guard let cg = ctx.createCGImage(scaled, from: scaled.extent) else { return nil }
        let image = NSImage(cgImage: cg, size: NSSize(width: scaled.extent.width, height: scaled.extent.height))
        qrImageCache = (payload, image)
        return image
    }

    /// Generates a crisp macOS template menu bar icon matching the Agy Go split-prism emblem.
    static func makeMenuBarTemplateImage() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { rect in
            let w = rect.width
            let h = rect.height
            let gap = w * 0.055

            // Left prism wing
            let left = NSBezierPath()
            left.move(to: NSPoint(x: w * 0.5 - gap, y: h * 0.90))
            left.line(to: NSPoint(x: w * 0.12, y: h * 0.25))
            left.line(to: NSPoint(x: w * 0.5 - gap, y: h * 0.42))
            left.close()
            NSColor.labelColor.setFill()
            left.fill()

            // Right prism wing
            let right = NSBezierPath()
            right.move(to: NSPoint(x: w * 0.5 + gap, y: h * 0.90))
            right.line(to: NSPoint(x: w * 0.88, y: h * 0.25))
            right.line(to: NSPoint(x: w * 0.5 + gap, y: h * 0.42))
            right.close()
            NSColor.labelColor.withAlphaComponent(0.72).setFill()
            right.fill()

            // Horizon arc
            let arc = NSBezierPath()
            arc.move(to: NSPoint(x: w * 0.20, y: h * 0.11))
            arc.curve(
                to: NSPoint(x: w * 0.80, y: h * 0.11),
                controlPoint1: NSPoint(x: w * 0.38, y: h * 0.22),
                controlPoint2: NSPoint(x: w * 0.62, y: h * 0.22)
            )
            arc.lineWidth = 1.4
            arc.lineCapStyle = .round
            NSColor.labelColor.withAlphaComponent(0.88).setStroke()
            arc.stroke()
            return true
        }
        image.isTemplate = true
        return image
    }
}
