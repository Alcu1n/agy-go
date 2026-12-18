import Foundation
import Network
import OSLog
import TailscaleKit
import UIKit

public enum EmbeddedTailscaleState: Equatable, Sendable {
    case stopped
    case starting
    case needsLogin
    case needsMachineAuth
    case running
    case error(String)

    public var isRunning: Bool {
        if case .running = self { return true }
        return false
    }

    public var isBusyOrRunning: Bool {
        switch self {
        case .starting, .needsLogin, .needsMachineAuth, .running:
            return true
        case .stopped, .error:
            return false
        }
    }

    public var label: String {
        switch self {
        case .stopped: return "未启动"
        case .starting: return "正在接入 Tailnet..."
        case .needsLogin: return "等待 Tailscale 授权登录"
        case .needsMachineAuth: return "等待 Tailnet 管理员批准设备"
        case .running: return "已连接（免占用系统 VPN）"
        case .error(let msg): return "异常：\(msg)"
        }
    }
}

public struct TailscalePeerDevice: Identifiable, Hashable, Sendable {
    public let id: String
    public let nodeId: Int64
    public let hostName: String
    public let dnsName: String
    public let ipv4: String
    public let os: String
    public let online: Bool

    public var connectableHost: String {
        // Always prefer raw 100.x IPv4 first: zero DNS dependency across both userspace SOCKS5 & official Tailscale VPN
        if !ipv4.isEmpty { return ipv4 }
        return dnsName
    }

    public var displayName: String {
        if !hostName.isEmpty { return hostName }
        if !dnsName.isEmpty {
            return dnsName.split(separator: ".").first.map(String.init) ?? dnsName
        }
        return ipv4
    }

    public var osIcon: String {
        let lower = os.lowercased()
        if lower.contains("macos") || lower.contains("darwin") { return "laptopcomputer" }
        if lower.contains("linux") { return "server.rack" }
        if lower.contains("windows") { return "pc" }
        if lower.contains("ios") { return "iphone" }
        if lower.contains("android") { return "smartphone" }
        return "desktopcomputer"
    }
}

private struct EmbeddedTailscaleLogSink: TailscaleKit.LogSink {
    private static let logger = Logger(subsystem: "com.agygo.remote", category: "TailscaleKit")
    var logFileHandle: Int32? { nil }

    func log(_ message: String) {
        Self.logger.debug("\(message, privacy: .public)")
    }
}

private struct IPNBusSnapshot: Sendable {
    var ipnState: Ipn.State?
    var browseURL: URL?
    var loginFinished: Bool = false
    var errorMessage: String?
    var selfIPv4: String?
    var selfDNSName: String?
    var tailnetName: String?
    var peers: [TailscalePeerDevice]?
}

/// Ordered IPN Bus consumer actor that tracks peer diffs and emits clean immutable snapshots.
private actor EmbeddedTailscaleIPNConsumer: MessageConsumer {
    private var peersById: [Tailcfg.NodeID: TailscalePeerDevice] = [:]
    private var selfNodeId: Tailcfg.NodeID?
    private let onSnapshot: @Sendable (IPNBusSnapshot) async -> Void
    private let onError: @Sendable (String) async -> Void

    init(
        onSnapshot: @escaping @Sendable (IPNBusSnapshot) async -> Void,
        onError: @escaping @Sendable (String) async -> Void
    ) {
        self.onSnapshot = onSnapshot
        self.onError = onError
    }

    func notify(_ notify: Ipn.Notify) async {
        var snapshot = IPNBusSnapshot()
        var peersDirty = false

        if let state = notify.State {
            snapshot.ipnState = state
        }
        if let rawURL = notify.BrowseToURL, !rawURL.isEmpty, let url = URL(string: rawURL) {
            snapshot.browseURL = url
        }
        if notify.LoginFinished != nil {
            snapshot.loginFinished = true
        }
        if let err = notify.ErrMessage, !err.isEmpty {
            snapshot.errorMessage = err
        }

        if let initial = notify.InitialStatus {
            snapshot.tailnetName = initial.CurrentTailnet?.Name
            if let selfStatus = initial.SelfStatus {
                selfNodeId = selfStatus.NodeID
                snapshot.selfDNSName = Self.cleanDNS(selfStatus.DNSName)
                snapshot.selfIPv4 = Self.extractIPv4(from: selfStatus.TailscaleIPs) ?? Self.extractIPv4(from: initial.TailscaleIPs)
            } else {
                snapshot.selfIPv4 = Self.extractIPv4(from: initial.TailscaleIPs)
            }

            peersById.removeAll(keepingCapacity: true)
            if let peerMap = initial.Peer {
                for (_, peer) in peerMap {
                    guard peer.NodeID != selfNodeId else { continue }
                    let device = Self.makePeerDevice(from: peer)
                    peersById[peer.NodeID] = device
                }
            }
            peersDirty = true
        }

        if let selfNode = notify.SelfChange {
            selfNodeId = selfNode.ID
            snapshot.selfDNSName = Self.cleanDNS(selfNode.Name)
            if let ip4 = Self.extractIPv4(from: selfNode.Addresses) {
                snapshot.selfIPv4 = ip4
            }
        }

        if let changed = notify.PeersChanged {
            for node in changed where node.ID != selfNodeId {
                peersById[node.ID] = Self.makePeerDevice(from: node)
            }
            peersDirty = true
        }

        if let removed = notify.PeersRemoved {
            for id in removed {
                peersById.removeValue(forKey: id)
            }
            peersDirty = true
        }

        if let patches = notify.PeerChangedPatch {
            for patch in patches {
                if let existing = peersById[patch.NodeID] {
                    let updatedOnline = patch.Online ?? existing.online
                    peersById[patch.NodeID] = TailscalePeerDevice(
                        id: existing.id,
                        nodeId: existing.nodeId,
                        hostName: existing.hostName,
                        dnsName: existing.dnsName,
                        ipv4: existing.ipv4,
                        os: existing.os,
                        online: updatedOnline
                    )
                    peersDirty = true
                }
            }
        }

        if peersDirty {
            snapshot.peers = Self.sortedPeers(Array(peersById.values))
        }

        await onSnapshot(snapshot)
    }

    nonisolated func error(_ error: any Error) {
        let description = error.localizedDescription
        Task {
            await onError(description)
        }
    }

    static func makePeerDevice(from status: IpnState.PeerStatus) -> TailscalePeerDevice {
        TailscalePeerDevice(
            id: status.ID.isEmpty ? String(status.NodeID) : status.ID,
            nodeId: status.NodeID,
            hostName: status.HostName,
            dnsName: cleanDNS(status.DNSName),
            ipv4: extractIPv4(from: status.TailscaleIPs) ?? "",
            os: status.OS,
            online: status.Online
        )
    }

    static func makePeerDevice(from node: Tailcfg.Node) -> TailscalePeerDevice {
        let hostName = node.Hostinfo.Hostname ?? node.ComputedName
        return TailscalePeerDevice(
            id: node.StableID.isEmpty ? String(node.ID) : node.StableID,
            nodeId: node.ID,
            hostName: hostName,
            dnsName: cleanDNS(node.Name),
            ipv4: extractIPv4(from: node.Addresses) ?? "",
            os: node.Hostinfo.OS ?? "",
            online: node.Online ?? false
        )
    }

    static func cleanDNS(_ raw: String) -> String {
        raw.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    }

    static func extractIPv4(from list: [String]?) -> String? {
        guard let list else { return nil }
        for item in list {
            let stripped = item.split(separator: "/").first.map(String.init) ?? item
            if stripped.contains(".") && !stripped.contains(":") {
                return stripped
            }
        }
        return nil
    }

    static func sortedPeers(_ list: [TailscalePeerDevice]) -> [TailscalePeerDevice] {
        list.sorted { lhs, rhs in
            if lhs.online != rhs.online { return lhs.online && !rhs.online }
            let lhsMac = lhs.os.lowercased().contains("mac")
            let rhsMac = rhs.os.lowercased().contains("mac")
            if lhsMac != rhsMac { return lhsMac && !rhsMac }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }
    }
}

/// Manages an embedded userspace Tailscale (`tsnet` via official `TailscaleKit`) node inside Agy Go.
/// Traffic is routed through a per-URLSession SOCKS5 loopback proxy — zero conflict with iOS's single system VPN slot.
@MainActor
@Observable
public final class EmbeddedTailscaleManager {
    private static let enabledKey = "agy.tsnet.enabled"
    private static let hostnameKey = "agy.tsnet.hostname"
    private static let controlURLKey = "agy.tsnet.controlURL"
    private static let authKeyAccount = "com.agygo.tsnet.authkey"

    public private(set) var state: EmbeddedTailscaleState = .stopped
    public private(set) var selfIPv4: String?
    public private(set) var selfDNSName: String?
    public private(set) var tailnetName: String?
    public private(set) var authURL: URL?
    public private(set) var peers: [TailscalePeerDevice] = []
    public private(set) var loopbackConfig: TailscaleNode.LoopbackConfig?
    public private(set) var lastError: String?

    public var autoStartEnabled: Bool {
        didSet {
            UserDefaults.standard.set(autoStartEnabled, forKey: Self.enabledKey)
        }
    }

    public var nodeHostname: String {
        didSet {
            UserDefaults.standard.set(nodeHostname, forKey: Self.hostnameKey)
        }
    }

    public var controlURL: String {
        didSet {
            UserDefaults.standard.set(controlURL, forKey: Self.controlURLKey)
        }
    }

    public var isRunning: Bool {
        state.isRunning && loopbackConfig != nil
    }

    public var hasExistingLocalState: Bool {
        FileManager.default.fileExists(atPath: stateDirectoryURL.appendingPathComponent("tailscaled.state").path)
    }

    /// Resolves a saved Tailscale MagicDNS hostname (or short device name) to its 100.x IPv4 from live Tailnet peers
    /// so userspace SOCKS5 dialing never stalls on iOS system DNS when system Tailscale VPN is off.
    public func resolvePeerIPv4(for hostOrDNS: String) -> String? {
        let cleaned = hostOrDNS.trimmingCharacters(in: CharacterSet(charactersIn: ". ")).lowercased()
        guard !cleaned.isEmpty else { return nil }
        if cleaned.hasPrefix("100.") { return cleaned }
        for peer in peers where !peer.ipv4.isEmpty {
            let dns = peer.dnsName.lowercased()
            let host = peer.hostName.lowercased()
            let shortDNS = dns.split(separator: ".").first.map(String.init) ?? ""
            if dns == cleaned || host == cleaned || shortDNS == cleaned {
                return peer.ipv4
            }
        }
        return nil
    }

    public var hasSavedAuthKey: Bool {
        guard let data = AgyE2EECrypto.readKeychainData(account: Self.authKeyAccount),
              let str = String(data: data, encoding: .utf8) else {
            return false
        }
        return !str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var node: TailscaleNode?
    private var localAPIClient: LocalAPIClient?
    private var busProcessor: MessageProcessor?
    private var upTask: Task<Void, Never>?
    private var busReconnectTask: Task<Void, Never>?
    private var onBecameRunning: (@MainActor () async -> Void)?
    private let logSink = EmbeddedTailscaleLogSink()
    private let stateDirectoryURL: URL

    public init(stateDirectoryURL: URL? = nil) {
        self.autoStartEnabled = UserDefaults.standard.bool(forKey: Self.enabledKey)
        let savedHost = UserDefaults.standard.string(forKey: Self.hostnameKey)
        self.nodeHostname = (savedHost?.isEmpty == false) ? savedHost! : Self.defaultNodeHostname()
        let savedControl = UserDefaults.standard.string(forKey: Self.controlURLKey)
        self.controlURL = (savedControl?.isEmpty == false) ? savedControl! : kDefaultControlURL

        if let stateDirectoryURL {
            self.stateDirectoryURL = stateDirectoryURL
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.stateDirectoryURL = appSupport.appendingPathComponent("tailscale-tsnet", isDirectory: true)
        }
    }

    public func setOnBecameRunning(_ handler: @escaping @MainActor () async -> Void) {
        self.onBecameRunning = handler
    }

    public func autoStartIfEnabled() async {
        guard autoStartEnabled, node == nil else { return }
        await start(authKey: loadStoredAuthKey())
    }

    public func start(authKey: String? = nil, hostname: String? = nil, controlURL: String? = nil) async {
        if let hostname {
            let cleaned = Self.sanitizeHostname(hostname)
            if !cleaned.isEmpty { self.nodeHostname = cleaned }
        }
        if let controlURL {
            let trimmed = controlURL.trimmingCharacters(in: .whitespacesAndNewlines)
            self.controlURL = trimmed.isEmpty ? kDefaultControlURL : trimmed
        }

        let effectiveAuthKey: String?
        if let authKey {
            let trimmed = authKey.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                effectiveAuthKey = nil
            } else {
                saveAuthKey(trimmed)
                effectiveAuthKey = trimmed
            }
        } else {
            effectiveAuthKey = loadStoredAuthKey()
        }

        await teardownNode(preserveStateFiles: true)

        state = .starting
        lastError = nil
        authURL = nil
        autoStartEnabled = true

        do {
            try ensureStateDirectory()
            let config = TailscaleKit.Configuration(
                hostName: Self.sanitizeHostname(nodeHostname),
                path: stateDirectoryURL.path,
                authKey: effectiveAuthKey,
                controlURL: self.controlURL.isEmpty ? kDefaultControlURL : self.controlURL,
                ephemeral: false
            )

            let createdNode = try TailscaleNode(config: config, logger: logSink)
            self.node = createdNode

            let loopback = try await createdNode.loopback()
            self.loopbackConfig = loopback

            let client = LocalAPIClient(localNode: createdNode, logger: logSink)
            self.localAPIClient = client

            try await startIPNBusWatcher(client: client)

            // `up()` blocks until interactive OAuth or authKey login succeeds; run concurrently so UI receives `BrowseToURL`.
            upTask = Task { [weak self] in
                do {
                    try await createdNode.up()
                    guard !Task.isCancelled else { return }
                    await self?.handleNodeUpSucceeded(node: createdNode)
                } catch {
                    guard !Task.isCancelled else { return }
                    self?.handleFatalError(error.localizedDescription)
                }
            }
        } catch {
            handleFatalError(error.localizedDescription)
        }
    }

    public func triggerInteractiveLogin() async {
        guard let localAPIClient else {
            await start(authKey: nil)
            return
        }
        do {
            try await localAPIClient.startLoginInteractive()
        } catch {
            lastError = "请求 Tailscale 网页登录失败：\(error.localizedDescription)"
        }
    }

    public func stop() async {
        autoStartEnabled = false
        await teardownNode(preserveStateFiles: true)
        state = .stopped
        authURL = nil
        lastError = nil
    }

    /// Fully disconnects and removes local tsnet identity + saved Auth Key so user can switch Tailscale accounts.
    public func signOutAndReset() async {
        autoStartEnabled = false
        if let localAPIClient {
            try? await localAPIClient.resetAuth()
        }
        await teardownNode(preserveStateFiles: false)
        _ = AgyE2EECrypto.deleteKeychainData(account: Self.authKeyAccount)
        try? FileManager.default.removeItem(at: stateDirectoryURL)
        selfIPv4 = nil
        selfDNSName = nil
        tailnetName = nil
        peers = []
        authURL = nil
        lastError = nil
        state = .stopped
    }

    /// Called when iOS returns from background: verifies node via in-memory LocalAPI (`statusJSON`) and repairs bus watch if needed.
    public func handleSceneDidBecomeActive() async {
        guard let node else {
            if autoStartEnabled {
                await start(authKey: loadStoredAuthKey())
            }
            return
        }
        do {
            try await refreshFromStatusJSON(node: node)
            if busProcessor == nil, let client = localAPIClient {
                try? await startIPNBusWatcher(client: client)
            }
        } catch {
            if autoStartEnabled {
                await start(authKey: loadStoredAuthKey())
            }
        }
    }

    public func refreshStatusNow() async {
        guard let node else { return }
        try? await refreshFromStatusJSON(node: node)
    }

    /// Configures a URLSessionConfiguration to tunnel traffic through the embedded userspace Tailscale SOCKS5 proxy.
    /// Returns `true` when proxy configuration was applied.
    @discardableResult
    public func applyProxy(to config: URLSessionConfiguration) -> Bool {
        guard isRunning, let loopback = loopbackConfig else { return false }
        return Self.applyLoopbackProxy(loopback, to: config)
    }

    public static func applyLoopbackProxy(
        _ loopback: TailscaleNode.LoopbackConfig,
        to config: URLSessionConfiguration
    ) -> Bool {
        guard let ip = loopback.ip,
              let portInt = loopback.port,
              let port = NWEndpoint.Port(rawValue: UInt16(portInt)) else {
            return false
        }
        let endpoint = NWEndpoint.hostPort(host: NWEndpoint.Host(ip), port: port)
        let proxyConfig = ProxyConfiguration(socksv5Proxy: endpoint)
        proxyConfig.applyCredential(username: "tsnet", password: loopback.proxyCredential)
        config.proxyConfigurations = [proxyConfig]
        return true
    }

    // MARK: - Internal Helpers

    private func startIPNBusWatcher(client: LocalAPIClient) async throws {
        await busProcessor?.cancel()
        busProcessor = nil

        let consumer = EmbeddedTailscaleIPNConsumer(
            onSnapshot: { [weak self] snapshot in
                await self?.applySnapshot(snapshot)
            },
            onError: { [weak self] message in
                await self?.scheduleBusReconnect(reason: message)
            }
        )
        let mask: Ipn.NotifyWatchOpt = [.initialState, .prefs, .initialStatus, .peerChanges, .peerPatches]
        self.busProcessor = try await client.watchIPNBus(mask: mask, consumer: consumer)
    }

    private func applySnapshot(_ snapshot: IPNBusSnapshot) {
        let wasRunning = state.isRunning

        if let url = snapshot.browseURL {
            authURL = url
            if !state.isRunning {
                state = .needsLogin
            }
        }
        if snapshot.loginFinished {
            authURL = nil
        }
        if let err = snapshot.errorMessage, !err.isEmpty {
            lastError = err
        }
        if let ip4 = snapshot.selfIPv4, !ip4.isEmpty {
            selfIPv4 = ip4
        }
        if let dns = snapshot.selfDNSName, !dns.isEmpty {
            selfDNSName = dns
        }
        if let net = snapshot.tailnetName, !net.isEmpty {
            tailnetName = net
        }
        if let peers = snapshot.peers {
            self.peers = peers
        }

        if let ipnState = snapshot.ipnState {
            switch ipnState {
            case .Running:
                state = .running
                authURL = nil
                lastError = nil
            case .NeedsLogin:
                state = .needsLogin
            case .NeedsMachineAuth:
                state = .needsMachineAuth
            case .Starting, .NoState:
                if !state.isRunning { state = .starting }
            case .Stopped, .InUseOtherUser:
                if node != nil {
                    state = .starting
                } else {
                    state = .stopped
                }
            @unknown default:
                break
            }
        }

        if !wasRunning && state.isRunning {
            Task { [weak self] in
                if let node = self?.node {
                    try? await self?.refreshFromStatusJSON(node: node)
                }
                await self?.onBecameRunning?()
            }
        }
    }

    private func handleNodeUpSucceeded(node: TailscaleNode) async {
        guard self.node === node else { return }
        if let ips = try? await node.addrs(), let ip4 = ips.ip4, !ip4.isEmpty {
            self.selfIPv4 = ip4
        }
        try? await refreshFromStatusJSON(node: node)
        let wasRunning = state.isRunning
        state = .running
        authURL = nil
        lastError = nil
        if !wasRunning {
            await onBecameRunning?()
        }
    }

    private func refreshFromStatusJSON(node: TailscaleNode) async throws {
        let data = try await node.statusJSON()
        let status = try JSONDecoder().decode(IpnState.Status.self, from: data)
        if let name = status.CurrentTailnet?.Name, !name.isEmpty {
            tailnetName = name
        }
        if let ip4 = EmbeddedTailscaleIPNConsumer.extractIPv4(from: status.TailscaleIPs)
            ?? EmbeddedTailscaleIPNConsumer.extractIPv4(from: status.SelfStatus?.TailscaleIPs) {
            selfIPv4 = ip4
        }
        if let selfDNS = status.SelfStatus?.DNSName, !selfDNS.isEmpty {
            selfDNSName = EmbeddedTailscaleIPNConsumer.cleanDNS(selfDNS)
        }
        if !status.AuthURL.isEmpty, let url = URL(string: status.AuthURL), status.BackendState != "Running" {
            authURL = url
        }
        let selfId = status.SelfStatus?.NodeID
        if let peerMap = status.Peer {
            let devices = peerMap.values
                .filter { $0.NodeID != selfId }
                .map { EmbeddedTailscaleIPNConsumer.makePeerDevice(from: $0) }
            peers = EmbeddedTailscaleIPNConsumer.sortedPeers(devices)
        }
        switch status.BackendState {
        case "Running":
            state = .running
            authURL = nil
        case "NeedsLogin":
            state = .needsLogin
        case "NeedsMachineAuth":
            state = .needsMachineAuth
        default:
            break
        }
    }

    private func scheduleBusReconnect(reason: String) {
        guard node != nil, busReconnectTask == nil else { return }
        logSink.log("IPN bus disconnected (\(reason)); scheduling reconnect...")
        busReconnectTask = Task { [weak self] in
            defer {
                Task { @MainActor [weak self] in
                    self?.busReconnectTask = nil
                }
            }
            var delaySec: UInt64 = 1
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(delaySec))
                guard let self, let client = self.localAPIClient, self.node != nil else { return }
                do {
                    try await self.startIPNBusWatcher(client: client)
                    return
                } catch {
                    delaySec = min(delaySec * 2, 16)
                }
            }
        }
    }

    private func handleFatalError(_ message: String) {
        lastError = message
        state = .error(message)
    }

    private func teardownNode(preserveStateFiles: Bool) async {
        upTask?.cancel()
        upTask = nil
        busReconnectTask?.cancel()
        busReconnectTask = nil
        await busProcessor?.cancel()
        busProcessor = nil
        localAPIClient = nil
        loopbackConfig = nil
        if let existing = node {
            self.node = nil
            try? await existing.close()
        }
        if !preserveStateFiles {
            try? FileManager.default.removeItem(at: stateDirectoryURL)
        }
    }

    private func ensureStateDirectory() throws {
        var url = stateDirectoryURL
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }

    private func saveAuthKey(_ key: String) {
        _ = AgyE2EECrypto.saveKeychainData(Data(key.utf8), account: Self.authKeyAccount)
    }

    private func loadStoredAuthKey() -> String? {
        guard let data = AgyE2EECrypto.readKeychainData(account: Self.authKeyAccount),
              let str = String(data: data, encoding: .utf8),
              !str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return str
    }

    public static func defaultNodeHostname() -> String {
        let base = sanitizeHostname(UIDevice.current.name)
        return base.isEmpty ? "agy-go-ios" : "agy-\(base)"
    }

    public static func sanitizeHostname(_ raw: String) -> String {
        let lowered = raw.lowercased()
        let allowed = lowered.unicodeScalars.map { scalar -> Character in
            let v = scalar.value
            let isAsciiAlphaNum = (v >= 48 && v <= 57) || (v >= 97 && v <= 122)
            return isAsciiAlphaNum ? Character(scalar) : "-"
        }
        let collapsed = String(allowed)
            .replacingOccurrences(of: "-+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return String(collapsed.prefix(48))
    }
}
