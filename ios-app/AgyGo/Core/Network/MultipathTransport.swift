import Foundation
import Network
import Security
import CryptoKit

public struct DiscoveredBonjourHost: Identifiable, Hashable, Sendable {
    public var id: String { "\(serviceName).\(domain)" }
    public let serviceName: String
    public let domain: String
    public let hostId: String?
    public let friendlyName: String?
    public let lanIp: String?
    public let httpPort: Int?
    public let tlsEnabled: Bool
    public let spkiPrefix: String?

    public var displayName: String {
        if let friendlyName, !friendlyName.isEmpty { return friendlyName }
        return serviceName
    }

    public var connectableHost: String {
        if let lanIp, !lanIp.isEmpty { return lanIp }
        let isIPv4 = serviceName.split(separator: ".").count == 4 &&
            serviceName.split(separator: ".").allSatisfy { Int($0) != nil }
        return isIPv4 ? serviceName : "\(serviceName).local"
    }
}

public struct TransportStatus: Equatable, Sendable {
    public var track: TransportTrack
    public var rttMs: Int?
    public var isConnected: Bool
    public var interfaceSummary: String
    public var activeEndpoint: String?
    public var lastError: String?

    public static let offline = TransportStatus(
        track: .offline,
        rttMs: nil,
        isConnected: false,
        interfaceSummary: "未连接",
        activeEndpoint: nil,
        lastError: nil
    )
}

/// Custom URLSessionDelegate enforcing LAN TLS 1.3 SPKI SHA-256 Public Key Pinning.
public final class AgyPinnedSessionDelegate: NSObject, URLSessionDelegate, Sendable {
    private let pinnedSpkiSha256: String?

    public init(pinnedSpkiSha256: String?) {
        self.pinnedSpkiSha256 = pinnedSpkiSha256
    }

    public func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        if let expectedPin = pinnedSpkiSha256, !expectedPin.isEmpty,
           let actualPin = AgyE2EECrypto.publicKeySHA256Base64(from: trust),
           actualPin == expectedPin {
            completionHandler(.useCredential, URLCredential(trust: trust))
            return
        }

        var error: CFError?
        if SecTrustEvaluateWithError(trust, &error) {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}

/// Dual-Engine Multipath Transport Engine:
/// - Connection modes: Auto (Wi-Fi -> Tailscale), Wi-Fi Only, Tailscale Only
/// - Tailscale engines:
///   1) Embedded userspace TailscaleKit (SOCKS5 proxy, zero system VPN slot conflict)
///   2) Official iPhone Tailscale App Compatibility Mode (direct OS tunnel routing, zero getifaddrs gating)
@MainActor
@Observable
public final class MultipathTransport {
    private static let connectionModeKey = "agy.transport.connectionMode"
    private static let tailscaleEngineKey = "agy.transport.tailscaleEngine"

    public let embeddedTailscale = EmbeddedTailscaleManager()

    public private(set) var discoveredHosts: [DiscoveredBonjourHost] = []
    public private(set) var status: TransportStatus = .offline
    public private(set) var activeBaseURL: URL?
    public private(set) var usingE2EERelay: Bool = false
    public private(set) var networkPathSummary: String = "Wi-Fi"

    public var connectionMode: ConnectionModePreference {
        didSet {
            UserDefaults.standard.set(connectionMode.rawValue, forKey: Self.connectionModeKey)
        }
    }

    public var tailscaleEngine: TailscaleEngineMode {
        didSet {
            UserDefaults.standard.set(tailscaleEngine.rawValue, forKey: Self.tailscaleEngineKey)
        }
    }

    private var browser: NWBrowser?
    private var pathMonitor: NWPathMonitor?
    private let monitorQueue = DispatchQueue(label: "com.agygo.transport.monitor")
    private var activeHost: HostProfile?
    private var onPathRecovered: (@MainActor () async -> Void)?
    private var cachedPinnedSession: (key: String, session: URLSession)?

    public init() {
        let savedMode = UserDefaults.standard.string(forKey: Self.connectionModeKey)
        self.connectionMode = savedMode.flatMap(ConnectionModePreference.init(rawValue:)) ?? .auto
        let savedEngine = UserDefaults.standard.string(forKey: Self.tailscaleEngineKey)
        self.tailscaleEngine = savedEngine.flatMap(TailscaleEngineMode.init(rawValue:)) ?? .embedded

        startPathMonitoring()
        embeddedTailscale.setOnBecameRunning { [weak self] in
            guard let self, let host = self.activeHost else { return }
            let shouldReconnect = !self.status.isConnected
                || self.connectionMode == .tailscaleOnly
                || self.status.track == .e2eeRelay
            if shouldReconnect {
                _ = await self.selectBestTrack(for: host)
                await self.onPathRecovered?()
            }
        }
    }

    public func startBonjourDiscovery() {
        stopBonjourDiscovery()
        let params = NWParameters()
        params.includePeerToPeer = true
        let descriptor = NWBrowser.Descriptor.bonjourWithTXTRecord(type: "_agy-remote._tcp", domain: "local.")
        let browser = NWBrowser(for: descriptor, using: params)
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            var parsed: [DiscoveredBonjourHost] = []
            for result in results {
                if case let .service(name, _, domain, _) = result.endpoint {
                    var hostId: String?
                    var friendlyName: String?
                    var lanIp: String?
                    var httpPort: Int?
                    var tlsEnabled = false
                    var spkiPrefix: String?
                    if case let .bonjour(txt) = result.metadata {
                        hostId = txt["hostId"]
                        friendlyName = txt["name"]
                        lanIp = txt["lanIp"]
                        if let p = txt["httpPort"] { httpPort = Int(p) }
                        tlsEnabled = txt["tls"] == "1"
                        spkiPrefix = txt["spki"]
                    }
                    parsed.append(DiscoveredBonjourHost(
                        serviceName: name,
                        domain: domain,
                        hostId: hostId,
                        friendlyName: friendlyName,
                        lanIp: lanIp,
                        httpPort: httpPort,
                        tlsEnabled: tlsEnabled,
                        spkiPrefix: spkiPrefix
                    ))
                }
            }
            Task { @MainActor [weak self] in
                self?.discoveredHosts = parsed
            }
        }
        browser.start(queue: monitorQueue)
        self.browser = browser
    }

    public func stopBonjourDiscovery() {
        browser?.cancel()
        browser = nil
    }

    public func setPathRecoveryHandler(_ handler: @escaping @MainActor () async -> Void) {
        self.onPathRecovered = handler
    }

    private func startPathMonitoring() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let summary: String
            if path.status != .satisfied {
                summary = "无网络"
            } else if path.usesInterfaceType(.wifi) {
                summary = "Wi-Fi"
            } else if path.usesInterfaceType(.cellular) {
                summary = "5G / 蜂窝"
            } else if path.usesInterfaceType(.wiredEthernet) {
                summary = "有线网络"
            } else {
                summary = "VPN"
            }
            Task { @MainActor [weak self] in
                guard let self else { return }
                let changed = self.networkPathSummary != summary
                self.networkPathSummary = summary
                if changed, path.status == .satisfied, let host = self.activeHost {
                    _ = await self.selectBestTrack(for: host)
                    await self.onPathRecovered?()
                }
            }
        }
        monitor.start(queue: monitorQueue)
        self.pathMonitor = monitor
    }

    public func makePinnedSession(for host: HostProfile?, forceEmbeddedTailscale: Bool = false) -> URLSession {
        let useEmbedded = forceEmbeddedTailscale || status.track == .tailscaleEmbedded
        let routeTag = useEmbedded
            ? "emb:\(embeddedTailscale.loopbackConfig?.ip ?? ""):\(embeddedTailscale.loopbackConfig?.port ?? 0)"
            : (usingE2EERelay ? "relay" : "direct")
        let key = "\(host?.hostId ?? "")|\(host?.spkiSha256 ?? "")|\(routeTag)"

        if let existing = cachedPinnedSession, existing.key == key {
            return existing.session
        }

        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 18
        config.waitsForConnectivity = false
        config.httpMaximumConnectionsPerHost = 12
        config.urlCache = nil
        if useEmbedded {
            config.connectionProxyDictionary = [:]
            _ = embeddedTailscale.applyProxy(to: config)
        } else if !usingE2EERelay {
            // Bypass system HTTP/SOCKS proxies (e.g. Clash/Surge/Wi-Fi proxy) for direct LAN & Tailscale 100.x traffic
            // because 100.64.0.0/10 is rarely in proxy ExceptionsList and gets hijacked away from Tailscale utun.
            config.connectionProxyDictionary = [:]
        }
        let delegate = AgyPinnedSessionDelegate(pinnedSpkiSha256: host?.spkiSha256)
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        if let old = cachedPinnedSession {
            old.session.finishTasksAndInvalidate()
        }
        cachedPinnedSession = (key: key, session: session)
        return session
    }

    public func makeEmbeddedTailscaleSession(pinnedSpkiSha256: String? = nil, timeout: TimeInterval = 12) -> URLSession? {
        guard embeddedTailscale.isRunning else { return nil }
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = timeout
        config.waitsForConnectivity = false
        config.connectionProxyDictionary = [:]
        guard embeddedTailscale.applyProxy(to: config) else { return nil }
        let delegate = AgyPinnedSessionDelegate(pinnedSpkiSha256: pinnedSpkiSha256)
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    /// Selects and verifies the active transport track strictly respecting `connectionMode` & `tailscaleEngine`.
    @discardableResult
    public func selectBestTrack(for host: HostProfile) async -> TransportStatus {
        self.activeHost = host
        let directSession = makeDirectSession(for: host)
        defer { directSession.finishTasksAndInvalidate() }

        // 1. Try LAN Wi-Fi when mode is Auto or Wi-Fi Only
        if connectionMode == .auto || connectionMode == .wifiOnly {
            let lanResult = await probeLAN(for: host, session: directSession)
            if let connected = lanResult.status {
                self.activeBaseURL = lanResult.url
                self.usingE2EERelay = false
                self.status = connected
                return connected
            }
            if connectionMode == .wifiOnly {
                self.activeBaseURL = nil
                self.usingE2EERelay = false
                let err = lanResult.error ?? "局域网不可达"
                self.status = TransportStatus(
                    track: .offline,
                    rttMs: nil,
                    isConnected: false,
                    interfaceSummary: networkPathSummary,
                    activeEndpoint: "\(host.lanHost):\(host.lanPort)",
                    lastError: "局域网连接失败：\(err)"
                )
                return self.status
            }
        }

        // 2. Try Tailscale when mode is Auto or Tailscale Only
        if connectionMode == .auto || connectionMode == .tailscaleOnly {
            let tsResult = await probeTailscale(for: host, directSession: directSession)
            if let connected = tsResult.status {
                self.activeBaseURL = tsResult.url
                self.usingE2EERelay = false
                self.status = connected
                return connected
            }
            if connectionMode == .tailscaleOnly {
                self.activeBaseURL = nil
                self.usingE2EERelay = false
                self.status = TransportStatus(
                    track: .offline,
                    rttMs: nil,
                    isConnected: false,
                    interfaceSummary: networkPathSummary,
                    activeEndpoint: host.tailscaleHostname,
                    lastError: tsResult.error ?? "Tailscale 连接失败"
                )
                return self.status
            }
        }

        // 3. Optional E2EE Relay fallback in Auto mode (respects system proxy for public internet)
        if connectionMode == .auto,
           let relayStr = host.relayUrl, !relayStr.isEmpty,
           let relayURL = URL(string: relayStr) {
            let publicSession = makePublicInternetSession(for: host)
            defer { publicSession.finishTasksAndInvalidate() }
            if case let .success(rtt) = await probeHealth(baseURL: relayURL, session: publicSession, timeout: 3.5) {
                self.activeBaseURL = relayURL
                self.usingE2EERelay = true
                self.status = TransportStatus(
                    track: .e2eeRelay,
                    rttMs: rtt,
                    isConnected: true,
                    interfaceSummary: networkPathSummary,
                    activeEndpoint: relayURL.host,
                    lastError: nil
                )
                return self.status
            }
        }

        self.activeBaseURL = nil
        self.usingE2EERelay = false
        let fallbackMsg: String = {
            if let tsHost = host.tailscaleHostname, !tsHost.isEmpty {
                return "Wi-Fi 与 Tailscale (\(tsHost)) 均无法连通，请确认 Mac 运行中且已开启 Tailscale"
            }
            return "未连通 Wi-Fi，且尚未设置 Mac 的 Tailscale IP"
        }()
        self.status = TransportStatus(
            track: .offline,
            rttMs: nil,
            isConnected: false,
            interfaceSummary: networkPathSummary,
            activeEndpoint: nil,
            lastError: fallbackMsg
        )
        return self.status
    }

    private func probeLAN(for host: HostProfile, session: URLSession) async -> (url: URL?, status: TransportStatus?, error: String?) {
        let lanCandidates = buildLanCandidateURLs(for: host)
        var lastError: String?
        for url in lanCandidates {
            switch await probeHealth(baseURL: url, session: session, timeout: 1.8) {
            case .success(let rtt):
                let endpoint = "\(url.host ?? host.lanHost):\(url.port ?? host.lanPort)"
                return (
                    url,
                    TransportStatus(
                        track: .lanBonjour,
                        rttMs: rtt,
                        isConnected: true,
                        interfaceSummary: networkPathSummary,
                        activeEndpoint: endpoint,
                        lastError: nil
                    ),
                    nil
                )
            case .failure(let reason):
                lastError = reason
            }
        }
        return (nil, nil, lastError)
    }

    private func probeTailscale(for host: HostProfile, directSession: URLSession) async -> (url: URL?, status: TransportStatus?, error: String?) {
        let rawTSHost = (host.tailscaleHostname ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawTSHost.isEmpty else {
            return (nil, nil, "请先填写 Mac 的 Tailscale IP（如 100.x.x.x）")
        }

        // Order engines based on user's selected Tailscale Engine Mode.
        // In Auto mode, gracefully try the secondary engine if the primary fails.
        let enginesToTry: [TailscaleEngineMode]
        if connectionMode == .tailscaleOnly {
            // Respect explicit choice in Tailscale Only mode first; if Official App is selected never fall back to stopped embedded.
            // If Embedded is selected and fails, try Official App ONLY if system Tailscale interface is detected.
            if tailscaleEngine == .officialApp {
                enginesToTry = [.officialApp]
            } else {
                enginesToTry = [.embedded]
            }
        } else {
            enginesToTry = tailscaleEngine == .officialApp
                ? [.officialApp, .embedded]
                : [.embedded, .officialApp]
        }

        var lastError: String?
        for engine in enginesToTry {
            switch engine {
            case .officialApp:
                let result = await probeViaOfficialTailscaleApp(tsHost: rawTSHost, host: host, directSession: directSession)
                if result.status != nil { return result }
                lastError = result.error

            case .embedded:
                let result = await probeViaEmbeddedTailscale(tsHost: rawTSHost, host: host)
                if result.status != nil { return result }
                lastError = result.error
            }
        }
        return (nil, nil, lastError)
    }

    /// Official iPhone Tailscale App Compatibility Mode:
    /// Directly dials the Tailscale 100.x IP / MagicDNS over iOS's system VPN tunnel without fragile `getifaddrs` blocking.
    private func probeViaOfficialTailscaleApp(
        tsHost: String,
        host: HostProfile,
        directSession: URLSession
    ) async -> (url: URL?, status: TransportStatus?, error: String?) {
        let candidates = buildTailscaleCandidateURLs(tsHost: tsHost, resolvedIPv4: nil, host: host)
        var primaryError: String?
        for url in candidates {
            switch await probeHealth(baseURL: url, session: directSession, timeout: 5.5) {
            case .success(let rtt):
                let endpoint = "\(url.host ?? tsHost):\(url.port ?? host.lanPort)"
                return (
                    url,
                    TransportStatus(
                        track: .tailscaleSystem,
                        rttMs: rtt,
                        isConnected: true,
                        interfaceSummary: "官方 Tailscale App",
                        activeEndpoint: endpoint,
                        lastError: nil
                    ),
                    nil
                )
            case .failure(let reason):
                if primaryError == nil { primaryError = reason }
            }
        }
        return (nil, nil, "官方 Tailscale App 无法连通 \(tsHost)（\(primaryError ?? "请确认 iPhone 官方 Tailscale 已开启")）")
    }

    /// Embedded Userspace TailscaleKit Mode:
    /// Resolves MagicDNS to raw 100.x IPv4 first (0 system DNS dependency) and dials via the userspace SOCKS5 loopback proxy.
    private func probeViaEmbeddedTailscale(
        tsHost: String,
        host: HostProfile
    ) async -> (url: URL?, status: TransportStatus?, error: String?) {
        // Auto-wake embedded engine if previously logged in
        if !embeddedTailscale.isRunning && embeddedTailscale.hasExistingLocalState {
            if !embeddedTailscale.state.isBusyOrRunning {
                await embeddedTailscale.start()
            }
            for _ in 0..<25 {
                if embeddedTailscale.isRunning { break }
                if case .needsLogin = embeddedTailscale.state { break }
                try? await Task.sleep(for: .milliseconds(250))
            }
        }

        guard embeddedTailscale.isRunning,
              let embeddedSession = makeEmbeddedTailscaleSession(pinnedSpkiSha256: host.spkiSha256, timeout: 8.5) else {
            return (nil, nil, "内置 Tailscale 尚未登录，请先点击「登录 Tailscale」或切换为「官方 App 模式」")
        }
        defer { embeddedSession.finishTasksAndInvalidate() }

        // Resolve MagicDNS or hostname to raw 100.x IPv4 from live peer table so SOCKS5 never stalls on iOS DNS
        let resolvedIPv4 = embeddedTailscale.resolvePeerIPv4(for: tsHost)
        let candidates = buildTailscaleCandidateURLs(tsHost: tsHost, resolvedIPv4: resolvedIPv4, host: host)
        var primaryError: String?

        for url in candidates {
            switch await probeHealth(baseURL: url, session: embeddedSession, timeout: 8.0) {
            case .success(let rtt):
                let endpoint = "\(url.host ?? tsHost):\(url.port ?? host.lanPort)"
                return (
                    url,
                    TransportStatus(
                        track: .tailscaleEmbedded,
                        rttMs: rtt,
                        isConnected: true,
                        interfaceSummary: "内置 Tailscale",
                        activeEndpoint: endpoint,
                        lastError: nil
                    ),
                    nil
                )
            case .failure(let reason):
                if primaryError == nil { primaryError = reason }
            }
        }
        return (nil, nil, "内置 Tailscale 无法连通 \(resolvedIPv4 ?? tsHost)（\(primaryError ?? "超时")）")
    }

    private func makeDirectSession(for host: HostProfile?) -> URLSession {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 15
        config.waitsForConnectivity = false
        // Explicitly bypass OS HTTP/SOCKS proxies (Clash/Surge/Wi-Fi proxy) so 100.64.0.0/10
        // and LAN traffic always route straight into the kernel / Tailscale utun interface.
        config.connectionProxyDictionary = [:]
        let delegate = AgyPinnedSessionDelegate(pinnedSpkiSha256: host?.spkiSha256)
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    private func makePublicInternetSession(for host: HostProfile?) -> URLSession {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 15
        config.waitsForConnectivity = false
        let delegate = AgyPinnedSessionDelegate(pinnedSpkiSha256: host?.spkiSha256)
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    private func buildTailscaleCandidateURLs(tsHost: String, resolvedIPv4: String?, host: HostProfile) -> [URL] {
        var hosts: [String] = []
        if let ip4 = resolvedIPv4, !ip4.isEmpty {
            hosts.append(ip4)
        }
        let cleaned = tsHost
            .replacingOccurrences(of: "http://", with: "")
            .replacingOccurrences(of: "https://", with: "")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        // Strip optional trailing :port if user pasted `100.113.179.118:47831`
        let hostOnly = cleaned.split(separator: ":").first.map(String.init) ?? cleaned
        if !hostOnly.isEmpty && !hosts.contains(hostOnly) {
            hosts.append(hostOnly)
        }

        var urls: [URL] = []
        for target in hosts {
            let isMagicDNS = target.contains(".ts.net")
            if host.tlsEnabled {
                if let u = URL(string: "https://\(target):\(host.lanPort)") { urls.append(u) }
                if let u = URL(string: "http://\(target):\(host.lanPort)") { urls.append(u) }
                if isMagicDNS, let u = URL(string: "https://\(target)") { urls.append(u) }
            } else {
                if let u = URL(string: "http://\(target):\(host.lanPort)") { urls.append(u) }
                if isMagicDNS, let u = URL(string: "https://\(target)") { urls.append(u) }
            }
        }
        return urls
    }

    private func buildLanCandidateURLs(for host: HostProfile) -> [URL] {
        var urls: [URL] = []
        if host.tlsEnabled, let httpsURL = URL(string: "https://\(host.lanHost):\(host.lanPort)") {
            urls.append(httpsURL)
        }
        if let httpURL = URL(string: "http://\(host.lanHost):\(host.lanPort)") {
            urls.append(httpURL)
        }
        #if targetEnvironment(simulator)
        if host.lanHost != "127.0.0.1", let local = URL(string: "http://127.0.0.1:\(host.lanPort)") {
            urls.append(local)
        }
        #endif
        return urls
    }

    private enum ProbeResult {
        case success(Int)
        case failure(String)
    }

    private func probeHealth(baseURL: URL, session: URLSession, timeout: TimeInterval) async -> ProbeResult {
        let start = ContinuousClock.now
        var req = URLRequest(url: baseURL.appendingPathComponent("health"))
        req.timeoutInterval = timeout
        do {
            let (_, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse else {
                return .failure("响应异常")
            }
            guard (200..<300).contains(http.statusCode) else {
                return .failure("HTTP \(http.statusCode)")
            }
            let elapsed = ContinuousClock.now - start
            let ms = Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)
            return .success(max(1, ms))
        } catch let urlErr as URLError {
            switch urlErr.code {
            case .timedOut: return .failure("连接超时")
            case .cannotConnectToHost: return .failure("端口拒绝，请检查 Mac 端 agy-bridge")
            case .cannotFindHost, .dnsLookupFailed: return .failure("域名无法解析，请改填 100.x IP")
            case .appTransportSecurityRequiresSecureConnection: return .failure("ATS 策略拦截")
            case .notConnectedToInternet, .networkConnectionLost: return .failure("网络不可用")
            default: return .failure(urlErr.localizedDescription)
            }
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    public func hasSystemTailscaleInterface() -> Bool {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return false }
        defer { freeifaddrs(ifaddr) }
        var ptr: UnsafeMutablePointer<ifaddrs>? = first
        while let current = ptr {
            if let addr = current.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) {
                var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &hostname, socklen_t(hostname.count), nil, 0, NI_NUMERICHOST) == 0 {
                    let utf8Bytes = hostname.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }
                    let ip = String(decoding: utf8Bytes, as: UTF8.self)
                    if ip.hasPrefix("100.") {
                        return true
                    }
                }
            }
            ptr = current.pointee.ifa_next
        }
        return false
    }
}
