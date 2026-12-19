import Foundation

public enum AgyAPIError: Error, LocalizedError {
    case notConnected
    case unauthorized
    case serverError(String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .notConnected: return "尚未连接到任何 Antigravity 宿主机"
        case .unauthorized: return "设备授权已失效，请重新扫码配对"
        case .serverError(let msg): return "宿主机返回错误: \(msg)"
        case .decodingError(let msg): return "数据解析失败: \(msg)"
        }
    }
}

public struct PairResponseModel: Codable, Sendable {
    public let authToken: String
    public let hostId: String
    public let hostName: String
    public let spkiSha256: String
    public let hostX25519PubKey: String
    public let tailscaleHostname: String
    public let relayChannelId: String
}

private struct RelayCallRequest: Codable {
    let clientPublicKey: String
    let box: AgyEncryptedBox
}

private struct RelayCallResponse: Codable {
    let box: AgyEncryptedBox
}

private struct RelayDecryptedEnvelope<T: Decodable>: Decodable {
    let ok: Bool
    let result: T?
    let error: String?
}

/// Unified ConnectRPC HTTP+JSON, E2EE Relay, and SSE Streaming Client for Agy Go.
public final class AgyAPIClient: Sendable {
    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        return d
    }()
    private let encoder: JSONEncoder = {
        let e = JSONEncoder()
        return e
    }()

    public init() {}

    public func pair(
        qr: PairingQRPayload,
        clientId: String,
        clientName: String,
        overrideHost: String? = nil,
        sessionOverride: URLSession? = nil
    ) async throws -> HostProfile {
        let scheme = qr.tlsEnabled ? "https" : "http"
        var candidates: [URL] = []
        if let overrideHost, !overrideHost.isEmpty,
           let custom = URL(string: "\(scheme)://\(overrideHost):\(qr.lanPort)") {
            candidates.append(custom)
        }
        if let primary = URL(string: "\(scheme)://\(qr.lanHost):\(qr.lanPort)") {
            candidates.append(primary)
        }
        if let tsHost = qr.tailscaleHostname, !tsHost.isEmpty {
            if let tsURL = URL(string: "\(scheme)://\(tsHost):\(qr.lanPort)") {
                candidates.append(tsURL)
            }
            if let tsHTTPS = URL(string: "https://\(tsHost)") {
                candidates.append(tsHTTPS)
            }
        }
        #if targetEnvironment(simulator)
        if sessionOverride == nil, let local = URL(string: "http://127.0.0.1:\(qr.lanPort)") {
            candidates.append(local)
        }
        #endif

        let pubKey = AgyE2EECrypto.devicePublicKeyBase64()
        var payload: [String: String] = [
            "clientId": clientId,
            "clientName": clientName,
            "clientPublicKey": pubKey
        ]
        if !qr.pairingSecret.isEmpty {
            payload["pairingSecret"] = qr.pairingSecret
        }
        if let code = qr.pairingCode, !code.isEmpty {
            payload["pairingCode"] = code
        }
        let bodyData = try JSONSerialization.data(withJSONObject: payload)
        let session: URLSession
        if let sessionOverride {
            session = sessionOverride
        } else {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = 6
            config.connectionProxyDictionary = [:]
            session = URLSession(
                configuration: config,
                delegate: AgyPinnedSessionDelegate(pinnedSpkiSha256: qr.spkiSha256.isEmpty ? nil : qr.spkiSha256),
                delegateQueue: nil
            )
        }

        var lastError: Error = AgyAPIError.notConnected
        for baseURL in candidates {
            do {
                var req = URLRequest(url: baseURL.appendingPathComponent("v1/pair"))
                req.httpMethod = "POST"
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                req.httpBody = bodyData
                let (data, resp) = try await session.data(for: req)
                guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    if let errObj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let friendly = errObj["error"] as? String, !friendly.isEmpty {
                        throw AgyAPIError.serverError(friendly)
                    }
                    let msg = String(data: data, encoding: .utf8) ?? "配对失败"
                    throw AgyAPIError.serverError(msg)
                }
                let paired = try decoder.decode(PairResponseModel.self, from: data)
                let resolvedTailscaleHost: String? = {
                    if !paired.tailscaleHostname.isEmpty { return paired.tailscaleHostname }
                    if let qrTS = qr.tailscaleHostname, !qrTS.isEmpty { return qrTS }
                    if let overrideHost, !overrideHost.isEmpty,
                       (overrideHost.hasSuffix(".ts.net") || overrideHost.hasPrefix("100.")) {
                        return overrideHost
                    }
                    return nil
                }()
                return HostProfile(
                    hostId: paired.hostId,
                    hostName: paired.hostName,
                    lanHost: qr.lanHost.isEmpty ? (baseURL.host ?? "") : qr.lanHost,
                    lanPort: baseURL.port ?? qr.lanPort,
                    tlsEnabled: baseURL.scheme == "https",
                    spkiSha256: paired.spkiSha256,
                    authToken: paired.authToken,
                    hostX25519PubKey: paired.hostX25519PubKey,
                    tailscaleHostname: resolvedTailscaleHost,
                    relayUrl: qr.relayUrl,
                    relayChannelId: paired.relayChannelId.isEmpty ? qr.relayChannelId : paired.relayChannelId,
                    lastConnectedMs: Int64(Date().timeIntervalSince1970 * 1000)
                )
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    public func fetchLocalQRPayload(host: String, port: Int, session: URLSession? = nil) async throws -> PairingQRPayload {
        guard let url = URL(string: "http://\(host):\(port)/v1/pair/qr") else {
            throw AgyAPIError.notConnected
        }
        let activeSession: URLSession
        if let session {
            activeSession = session
        } else {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = 8
            config.connectionProxyDictionary = [:]
            activeSession = URLSession(configuration: config)
        }
        var req = URLRequest(url: url)
        req.timeoutInterval = 8
        let (data, resp) = try await activeSession.data(for: req)
        guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw AgyAPIError.serverError("无法获取配对二维码数据")
        }
        return try decoder.decode(PairingQRPayload.self, from: data)
    }

    public func rpc<Response: Decodable>(
        method: String,
        body: [String: Any] = [:],
        host: HostProfile,
        baseURL: URL,
        usingRelay: Bool,
        session: URLSession
    ) async throws -> Response {
        let bodyData = try JSONSerialization.data(withJSONObject: body)
        return try await rpcData(method: method, bodyData: bodyData, host: host, baseURL: baseURL, usingRelay: usingRelay, session: session)
    }

    public func rpcData<Response: Decodable>(
        method: String,
        bodyData: Data = Data("{}".utf8),
        host: HostProfile,
        baseURL: URL,
        usingRelay: Bool,
        session: URLSession
    ) async throws -> Response {
        if usingRelay {
            return try await callViaE2EERelay(method: method, bodyData: bodyData, host: host, relayBaseURL: baseURL, session: session)
        }
        let url = baseURL.appendingPathComponent("agy.remote.v1.RemoteControlService/\(method)")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "Connect-Protocol-Version")
        req.setValue("Bearer \(host.authToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = bodyData

        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw AgyAPIError.notConnected }
        if http.statusCode == 401 { throw AgyAPIError.unauthorized }
        guard (200..<300).contains(http.statusCode) else {
            throw AgyAPIError.serverError(String(data: data, encoding: .utf8) ?? "HTTP \(http.statusCode)")
        }
        do {
            return try decoder.decode(Response.self, from: data)
        } catch {
            throw AgyAPIError.decodingError("\(method): \(error.localizedDescription)")
        }
    }

    private func callViaE2EERelay<Response: Decodable>(
        method: String,
        bodyData: Data,
        host: HostProfile,
        relayBaseURL: URL,
        session: URLSession
    ) async throws -> Response {
        guard let channelId = host.relayChannelId, !channelId.isEmpty else {
            throw AgyAPIError.notConnected
        }
        let privateKey = AgyE2EECrypto.loadOrCreateDevicePrivateKey()
        let bodyObj = (try? JSONSerialization.jsonObject(with: bodyData)) ?? [:]
        let innerPayload: [String: Any] = ["method": method, "body": bodyObj]
        let plaintext = try JSONSerialization.data(withJSONObject: innerPayload)
        let box = try AgyE2EECrypto.encrypt(
            plaintext: plaintext,
            privateKey: privateKey,
            peerPublicKeyBase64: host.hostX25519PubKey
        )

        let url = relayBaseURL.appendingPathComponent("v1/relay/\(channelId)/client/call")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try encoder.encode(
            RelayCallRequest(clientPublicKey: AgyE2EECrypto.devicePublicKeyBase64(), box: box)
        )

        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw AgyAPIError.serverError("E2EE Relay HTTP 错误")
        }
        let relayResp = try decoder.decode(RelayCallResponse.self, from: data)
        let decrypted = try AgyE2EECrypto.decrypt(
            box: relayResp.box,
            privateKey: privateKey,
            peerPublicKeyBase64: host.hostX25519PubKey
        )
        let envelope = try decoder.decode(RelayDecryptedEnvelope<Response>.self, from: decrypted)
        if envelope.ok, let result = envelope.result {
            return result
        }
        throw AgyAPIError.serverError(envelope.error ?? "Relay RPC failed")
    }

    /// Server-Sent Events real-time conversation stream with monotonic cursor resume (`afterSequence`),
    /// `stream_reset` handling, and heartbeat frames for stale-socket watchdog detection.
    public func subscribeEvents(
        conversationId: String,
        afterSequence: UInt64,
        host: HostProfile,
        baseURL: URL,
        session: URLSession
    ) -> AsyncThrowingStream<EventStreamFrame, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                var comps = URLComponents(url: baseURL.appendingPathComponent("v1/events/stream"), resolvingAgainstBaseURL: false)
                comps?.queryItems = [
                    URLQueryItem(name: "conversationId", value: conversationId),
                    URLQueryItem(name: "afterSequence", value: String(afterSequence))
                ]
                guard let url = comps?.url else {
                    continuation.finish(throwing: AgyAPIError.notConnected)
                    return
                }
                var req = URLRequest(url: url)
                req.timeoutInterval = 3600
                req.setValue("Bearer \(host.authToken)", forHTTPHeaderField: "Authorization")
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")

                do {
                    let (bytes, resp) = try await session.bytes(for: req)
                    guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                        continuation.finish(throwing: AgyAPIError.serverError("SSE Stream 握手失败"))
                        return
                    }
                    var currentEventName = "agent_event"
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if line.hasPrefix(":") {
                            continuation.yield(.heartbeat)
                            continue
                        }
                        if line.hasPrefix("event: ") {
                            currentEventName = String(line.dropFirst(7)).trimmingCharacters(in: .whitespacesAndNewlines)
                            continue
                        }
                        guard line.hasPrefix("data: ") else { continue }
                        let jsonStr = String(line.dropFirst(6))
                        guard let data = jsonStr.data(using: .utf8) else { continue }

                        if currentEventName == "stream_reset" {
                            struct ResetMsg: Decodable { let reason: String? }
                            let reason = (try? decoder.decode(ResetMsg.self, from: data))?.reason ?? "reset"
                            continuation.yield(.streamReset(reason: reason))
                            currentEventName = "agent_event"
                            continue
                        }

                        if let envelope = try? decoder.decode(AgentEventEnvelope.self, from: data) {
                            continuation.yield(.event(envelope))
                        }
                        currentEventName = "agent_event"
                    }
                    continuation.finish()
                } catch {
                    if !Task.isCancelled {
                        continuation.finish(throwing: error)
                    } else {
                        continuation.finish()
                    }
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Global Workspace SSE stream: delivers instant project/conversation creation, title updates,
    /// desktop run states, and active desktop focus changes without manual pull-to-refresh.
    public func subscribeWorkspace(
        host: HostProfile,
        baseURL: URL,
        session: URLSession
    ) -> AsyncThrowingStream<WorkspaceStreamFrame, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                let url = baseURL.appendingPathComponent("v1/workspace/stream")
                var req = URLRequest(url: url)
                req.timeoutInterval = 3600
                req.setValue("Bearer \(host.authToken)", forHTTPHeaderField: "Authorization")
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")

                do {
                    let (bytes, resp) = try await session.bytes(for: req)
                    guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                        continuation.finish(throwing: AgyAPIError.serverError("Workspace SSE 握手失败"))
                        return
                    }
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if line.hasPrefix(":") {
                            continuation.yield(.heartbeat)
                            continue
                        }
                        guard line.hasPrefix("data: ") else { continue }
                        let jsonStr = String(line.dropFirst(6))
                        if let data = jsonStr.data(using: .utf8),
                           let snap = try? decoder.decode(WorkspaceSnapshotPayload.self, from: data) {
                            continuation.yield(.snapshot(snap))
                        }
                    }
                    continuation.finish()
                } catch {
                    if !Task.isCancelled {
                        continuation.finish(throwing: error)
                    } else {
                        continuation.finish()
                    }
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Real-time PTY terminal output stream.
    public func subscribeTerminal(
        terminalId: String,
        afterSeq: UInt64,
        host: HostProfile,
        baseURL: URL,
        session: URLSession
    ) -> AsyncThrowingStream<TerminalChunkItem, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                var comps = URLComponents(url: baseURL.appendingPathComponent("v1/terminals/\(terminalId)/stream"), resolvingAgainstBaseURL: false)
                comps?.queryItems = [URLQueryItem(name: "afterSeq", value: String(afterSeq))]
                guard let url = comps?.url else {
                    continuation.finish(throwing: AgyAPIError.notConnected)
                    return
                }
                var req = URLRequest(url: url)
                req.timeoutInterval = 3600
                req.setValue("Bearer \(host.authToken)", forHTTPHeaderField: "Authorization")
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")

                do {
                    let (bytes, resp) = try await session.bytes(for: req)
                    guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                        continuation.finish(throwing: AgyAPIError.serverError("Terminal SSE 连接失败"))
                        return
                    }
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        guard line.hasPrefix("data: ") else { continue }
                        let jsonStr = String(line.dropFirst(6))
                        if let data = jsonStr.data(using: .utf8),
                           let chunk = try? decoder.decode(TerminalChunkItem.self, from: data) {
                            continuation.yield(chunk)
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
