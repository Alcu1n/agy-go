import SwiftUI
import CoreImage.CIFilterBuiltins
import IOKit.pwr_mgt
import AppKit

struct BridgeHealth: Codable, Sendable {
    let ok: Bool
    let hostId: String
    let hostName: String
    let protocolVersion: String
    let agyVersion: String
    let spkiSha256: String
    let keepAwake: Bool
    let tailscaleHostname: String?
    let pairedDeviceCount: Int
    let demoMode: Bool
}

@MainActor
@Observable
final class MenuBarBridgeState {
    var health: BridgeHealth?
    var qrPayloadString: String = ""
    var keepAwakeAssertionActive = false
    var statusMessage = "正在连接本地 Agy-Go Bridge..."
    var bridgePort: Int = 47831

    private var assertionID: IOPMAssertionID = 0
    private var pollTask: Task<Void, Never>?

    init() {
        startPolling()
    }

    func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    func refresh() async {
        guard let url = URL(string: "http://127.0.0.1:\(bridgePort)/health") else { return }
        do {
            let (data, _) = try await URLSession.shared.data(from: url)
            health = try JSONDecoder().decode(BridgeHealth.self, from: data)
            statusMessage = "在线 · LAN & Tailscale 就绪"
            if qrPayloadString.isEmpty {
                await refreshQR()
            }
        } catch {
            health = nil
            statusMessage = "未检测到运行中的 agy-bridge (:\(bridgePort))"
        }
    }

    func refreshQR() async {
        guard let url = URL(string: "http://127.0.0.1:\(bridgePort)/v1/pair/qr") else { return }
        do {
            let (data, _) = try await URLSession.shared.data(from: url)
            if let str = String(data: data, encoding: .utf8) {
                qrPayloadString = str
            }
        } catch {
            // Keep existing
        }
    }

    func toggleKeepAwake() {
        if keepAwakeAssertionActive {
            if assertionID != 0 {
                IOPMAssertionRelease(assertionID)
                assertionID = 0
            }
            keepAwakeAssertionActive = false
        } else {
            let reason = "Agy Go Remote Session Keep-Awake" as CFString
            let result = IOPMAssertionCreateWithName(
                kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                IOPMAssertionLevel(kIOPMAssertionLevelOn),
                reason,
                &assertionID
            )
            keepAwakeAssertionActive = (result == kIOReturnSuccess)
        }
    }

    func copyQRPayload() {
        guard !qrPayloadString.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(qrPayloadString, forType: .string)
    }

    func generateQRImage() -> NSImage? {
        guard !qrPayloadString.isEmpty, let data = qrPayloadString.data(using: .utf8) else { return nil }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = data
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 7, y: 7))
        let rep = NSCIImageRep(ciImage: scaled)
        let img = NSImage(size: rep.size)
        img.addRepresentation(rep)
        return img
    }
}

@main
struct AgyBridgeMenuBarApp: App {
    @State private var state = MenuBarBridgeState()

    var body: some Scene {
        MenuBarExtra("Agy Go Bridge", systemImage: state.health != nil ? "antenna.radiowaves.left.and.right" : "wifi.slash") {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Circle()
                        .fill(state.health != nil ? Color.green : Color.orange)
                        .frame(width: 8, height: 8)
                    Text(state.health?.hostName ?? "Agy-Go Bridge")
                        .font(.headline)
                    Spacer()
                    Text(state.health != nil ? "v\(state.health!.protocolVersion)" : "离线")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                }

                Text(state.statusMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)

                if let health = state.health {
                    Divider()
                    VStack(alignment: .leading, spacing: 4) {
                        LabeledContent("Antigravity CLI", value: health.agyVersion)
                        LabeledContent("已配对设备", value: "\(health.pairedDeviceCount) 台")
                        LabeledContent("Tailscale", value: health.tailscaleHostname ?? "未启用")
                    }
                    .font(.caption)

                    if let qrImage = state.generateQRImage() {
                        Divider()
                        HStack {
                            Spacer()
                            Image(nsImage: qrImage)
                                .interpolation(.none)
                                .resizable()
                                .frame(width: 156, height: 156)
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                            Spacer()
                        }
                        HStack {
                            Button("刷新配对码") {
                                Task { await state.refreshQR() }
                            }
                            Spacer()
                            Button("复制配对 JSON") {
                                state.copyQRPayload()
                            }
                        }
                        .font(.caption)
                    }
                }

                Divider()
                Toggle("防休眠远程值守 (Keep Awake)", isOn: Binding(
                    get: { state.keepAwakeAssertionActive },
                    set: { _ in state.toggleKeepAwake() }
                ))
                .font(.caption)

                HStack {
                    Button("立即刷新") {
                        Task { await state.refresh() }
                    }
                    Spacer()
                    Button("退出") {
                        NSApplication.shared.terminate(nil)
                    }
                }
                .font(.caption)
            }
            .padding(14)
            .frame(width: 280)
        }
        .menuBarExtraStyle(.window)
    }
}
