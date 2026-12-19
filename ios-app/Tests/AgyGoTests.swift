import XCTest
import SwiftUI
import UIKit
import CryptoKit
import TailscaleKit
@testable import Agy_Go

final class AgyGoTests: XCTestCase {
    func testE2EECryptoRoundtrip() throws {
        let hostKey = Curve25519.KeyAgreement.PrivateKey()
        let clientKey = Curve25519.KeyAgreement.PrivateKey()

        let message = Data("{\"method\":\"SendPrompt\",\"text\":\"refactor diff viewer\"}".utf8)
        let box = try AgyE2EECrypto.encrypt(
            plaintext: message,
            privateKey: clientKey,
            peerPublicKeyBase64: hostKey.publicKey.rawRepresentation.base64EncodedString()
        )
        let decrypted = try AgyE2EECrypto.decrypt(
            box: box,
            privateKey: hostKey,
            peerPublicKeyBase64: clientKey.publicKey.rawRepresentation.base64EncodedString()
        )
        XCTAssertEqual(decrypted, message)
    }

    func testPairingDeepLinkParser() {
        let urlString = "agygo://pair?v=1&id=agy-abc123&n=alcuin%E7%9A%84Mac+Mini&h=192.168.1.202&p=47831&tls=0&s=secretXYZ&c=232327&t=100.113.179.118&pin=pinHash%3D"
        let parsed = PairingDeepLinkParser.parse(urlString)
        XCTAssertNotNil(parsed)
        XCTAssertEqual(parsed?.hostId, "agy-abc123")
        XCTAssertEqual(parsed?.hostName, "alcuin的Mac Mini")
        XCTAssertEqual(parsed?.lanHost, "192.168.1.202")
        XCTAssertEqual(parsed?.lanPort, 47831)
        XCTAssertEqual(parsed?.pairingSecret, "secretXYZ")
        XCTAssertEqual(parsed?.pairingCode, "232327")
        XCTAssertEqual(parsed?.tailscaleHostname, "100.113.179.118")
        XCTAssertEqual(parsed?.spkiSha256, "pinHash=")
    }

    func testLocalEventStoreCursorAndOutbox() async {
        let tmpURL = FileManager.default.temporaryDirectory.appendingPathComponent("agy_test_\(UUID().uuidString).sqlite")
        defer { try? FileManager.default.removeItem(at: tmpURL) }

        let store = LocalEventStore(databaseURL: tmpURL)
        let evt1 = AgentEventEnvelope(
            sequence: 10,
            timestampMs: 1000,
            conversationId: "conv_1",
            turnId: "t1",
            payload: .textDelta(delta: "Hello ", completed: false)
        )
        let evt2 = AgentEventEnvelope(
            sequence: 11,
            timestampMs: 1001,
            conversationId: "conv_1",
            turnId: "t1",
            payload: .textDelta(delta: "World", completed: true)
        )
        await store.appendEvents([evt1, evt2], hostId: "host_1")
        let lastSeq = await store.lastSeenSequence(hostId: "host_1", conversationId: "conv_1")
        XCTAssertEqual(lastSeq, 11)

        let loaded = await store.loadEvents(hostId: "host_1", conversationId: "conv_1")
        XCTAssertEqual(loaded.count, 2)

        let draft = OutboxDraft(clientMsgId: "m1", conversationId: "conv_1", text: "offline test", references: [], createdAtMs: 2000)
        await store.enqueueOutbox(draft, hostId: "host_1")
        let pending = await store.loadOutbox(hostId: "host_1")
        XCTAssertEqual(pending.count, 1)
        await store.removeOutbox(clientMsgId: "m1")
        let cleared = await store.loadOutbox(hostId: "host_1")
        XCTAssertTrue(cleared.isEmpty)
    }

    func testMarkdownBlockParserSplitsCodeTablesAndLists() {
        let md = """
        ### 架构验证
        - 支持局域网直连
        - 支持 Tailscale

        ```swift
        let x = 42
        ```

        | Track | RTT |
        | :--- | ---: |
        | LAN | 3ms |
        """
        let blocks = MarkdownBlockParser.parse(md, turnPrefix: "t1")
        XCTAssertEqual(blocks.count, 4)
        if case .heading(let level, _) = blocks[0].kind {
            XCTAssertEqual(level, 3)
        } else {
            XCTFail("Expected heading")
        }
        if case .bulletList(let items) = blocks[1].kind {
            XCTAssertEqual(items.count, 2)
        } else {
            XCTFail("Expected bullet list")
        }
        if case .codeBlock(let lang, _) = blocks[2].kind {
            XCTAssertEqual(lang, "swift")
        } else {
            XCTFail("Expected code block")
        }
        if case .table(let headers, let rows) = blocks[3].kind {
            XCTAssertEqual(headers, ["Track", "RTT"])
            XCTAssertEqual(rows.count, 1)
        } else {
            XCTFail("Expected table")
        }
    }

    func testUnifiedDiffParserTracksLineNumbers() {
        let diff = """
        --- a/Foo.swift
        +++ b/Foo.swift
        @@ -10,3 +10,4 @@
         let a = 1
        -let b = 2
        +let b = 3
        +let c = 4
        """
        let parsed = UnifiedDiffParser.parse(diff)
        XCTAssertEqual(parsed.count, 5)
        XCTAssertEqual(parsed[0].kind, .hunkHeader)
        XCTAssertEqual(parsed[2].kind, .removed)
        XCTAssertEqual(parsed[2].oldNumber, 11)
        XCTAssertEqual(parsed[3].kind, .added)
        XCTAssertEqual(parsed[3].newNumber, 11)
        XCTAssertEqual(parsed[4].newNumber, 12)
    }

    func testAnsiTerminalRendererStripsEscapesCleanly() {
        let raw = "\u{001B}[1m\u{001B}[7m%\u{001B}[27m\u{001B}[0malcuin@mac Agy Go % \u{001B}[K\u{001B}[?2004hls -la\r\nREADME.md"
        let clean = AnsiTerminalRenderer.render(raw)
        XCTAssertFalse(clean.contains("[1m"))
        XCTAssertFalse(clean.contains("[?2004h"))
        XCTAssertTrue(clean.contains("alcuin@mac Agy Go % ls -la\nREADME.md"))
    }

    @MainActor
    func testEmbeddedTailscaleNodeStartsLoopbackAndAppliesProxy() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("agy_tsnet_test_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        XCTAssertEqual(EmbeddedTailscaleManager.sanitizeHostname("小莱 iPhone 16 Pro!"), "iphone-16-pro")

        let config = TailscaleKit.Configuration(
            hostName: "agy-go-unit-test",
            path: tmpDir.path,
            authKey: nil,
            controlURL: kDefaultControlURL,
            ephemeral: true
        )
        let node = try TailscaleNode(config: config, logger: nil)
        defer {
            Task { try? await node.close() }
        }

        let loopback = try await node.loopback()
        XCTAssertFalse(loopback.address.isEmpty)
        XCTAssertNotNil(loopback.ip)
        XCTAssertNotNil(loopback.port)
        XCTAssertFalse(loopback.proxyCredential.isEmpty)

        let sessionConfig = URLSessionConfiguration.ephemeral
        let applied = EmbeddedTailscaleManager.applyLoopbackProxy(loopback, to: sessionConfig)
        XCTAssertTrue(applied)
        XCTAssertEqual(sessionConfig.proxyConfigurations.count, 1)

        // Verify in-memory LocalAPI statusJSON works cleanly without network login
        let statusData = try await node.statusJSON()
        let status = try JSONDecoder().decode(IpnState.Status.self, from: statusData)
        XCTAssertFalse(status.Version.isEmpty)
    }

    @MainActor
    func testVariableBlurActivatesNativeCoreAnimationFilter() {
        let blurView = VariableBlurUIView(maxBlurRadius: 24, direction: .blurredBottomClearTop, startOffset: 0.06)
        XCTAssertTrue(blurView.isUsingNativeVariableBlur, "Native CAFilter(variableBlur) should be active on iOS backdrop layer")
        for subview in blurView.subviews.dropFirst() {
            XCTAssertTrue(subview.isHidden || subview.alpha == 0)
        }
    }

    func testFilePreviewRequestParsesFileAndAgyFileLineAnchors() throws {
        let fileURL = try XCTUnwrap(URL(string: "file:///Volumes/DevSSD/Coding/Agy%20Go/ios-app/AgyGo/Features/ChatCanvas/ChatCanvasView.swift#L45-L60"))
        let req1 = try XCTUnwrap(FilePreviewRequest.from(url: fileURL))
        XCTAssertTrue(req1.path.hasSuffix("ChatCanvasView.swift"))
        XCTAssertEqual(req1.highlightStartLine, 45)
        XCTAssertEqual(req1.highlightEndLine, 60)

        let agyURL = try XCTUnwrap(URL(string: "agyfile://open?path=bridge-node/src/server.ts%23L12"))
        let req2 = try XCTUnwrap(FilePreviewRequest.from(url: agyURL))
        XCTAssertEqual(req2.path, "bridge-node/src/server.ts")
        XCTAssertEqual(req2.highlightStartLine, 12)
        XCTAssertEqual(req2.highlightEndLine, 12)
    }

    @MainActor
    func testMultipathOfficialTailscaleModeConnectsWithoutIfaddrsGating() async {
        let transport = MultipathTransport()
        let prevMode = transport.connectionMode
        let prevEngine = transport.tailscaleEngine
        defer {
            transport.connectionMode = prevMode
            transport.tailscaleEngine = prevEngine
        }

        // Verify explicit Tailscale Official App mode never falls back to LAN and parses errors clearly
        transport.connectionMode = .tailscaleOnly
        transport.tailscaleEngine = .officialApp
        let emptyHost = HostProfile(
            hostId: "test_host",
            hostName: "TestMac",
            lanHost: "127.0.0.1",
            lanPort: 47831,
            tlsEnabled: false,
            spkiSha256: "",
            authToken: "t",
            hostX25519PubKey: "",
            tailscaleHostname: nil,
            relayUrl: nil,
            relayChannelId: nil,
            lastConnectedMs: 0
        )
        let missingIPStatus = await transport.selectBestTrack(for: emptyHost)
        XCTAssertFalse(missingIPStatus.isConnected)
        XCTAssertTrue(missingIPStatus.lastError?.contains("Tailscale IP") == true)

        // Verify Info.plist ATS contract: NSAllowsArbitraryLoads must be true WITHOUT NSAllowsLocalNetworking
        // (Apple iOS 10+ ignores NSAllowsArbitraryLoads if NSAllowsLocalNetworking is present, blocking 100.64.0.0/10!)
        let ats = Bundle.main.object(forInfoDictionaryKey: "NSAppTransportSecurity") as? [String: Any]
        XCTAssertEqual(ats?["NSAllowsArbitraryLoads"] as? Bool, true)
        XCTAssertNil(ats?["NSAllowsLocalNetworking"], "NSAllowsLocalNetworking disables NSAllowsArbitraryLoads on iOS 10+ and breaks Tailscale 100.x HTTP!")

        // Verify raw HTTP over 100.x CGNAT IP never fails with ATS error and connects when host is reachable
        var liveHost = emptyHost
        liveHost.tailscaleHostname = "100.113.179.118"
        let liveStatus = await transport.selectBestTrack(for: liveHost)
        XCTAssertFalse(liveStatus.lastError?.contains("ATS") == true, "ATS must never block Tailscale 100.x: \(liveStatus.lastError ?? "")")
        if liveStatus.isConnected {
            XCTAssertEqual(liveStatus.track, .tailscaleSystem)
            XCTAssertNotNil(liveStatus.rttMs)
        }
    }

    @MainActor
    func testVariableBlurSelfHealsWhenUIKitResetsBackdropFilters() {
        let blurView = VariableBlurUIView(
            maxBlurRadius: 26,
            direction: .blurredBottomClearTop,
            startOffset: 0.0
        )
        blurView.frame = CGRect(x: 0, y: 0, width: 393, height: 140)
        blurView.layoutIfNeeded()
        XCTAssertTrue(blurView.isUsingNativeVariableBlur)

        guard let backdropLayer = blurView.subviews.first?.layer,
              let originalFilter = (backdropLayer.filters as? [NSObject])?.first else {
            XCTFail("Expected native variableBlur filter on backdrop layer")
            return
        }

        // Simulate UIKit resetting filters to nil (which causes the hard uniform-blur seam bug)
        backdropLayer.filters = nil
        let restoredAfterNil = (backdropLayer.filters as? [NSObject]) ?? []
        XCTAssertEqual(restoredAfterNil.count, 1)
        XCTAssertTrue(restoredAfterNil.first === originalFilter, "KVO guard must synchronously restore variableBlur filter when cleared by UIKit")

        // Simulate UIKit replacing filters with a uniform gaussianBlur filter
        if let filterClass = NSClassFromString("CAFilter") as? NSObject.Type,
           let gaussian = filterClass.perform(NSSelectorFromString("filterWithType:"), with: "gaussianBlur")?.takeUnretainedValue() as? NSObject {
            backdropLayer.filters = [gaussian]
            let restoredAfterOverride = (backdropLayer.filters as? [NSObject]) ?? []
            XCTAssertEqual(restoredAfterOverride.count, 1)
            XCTAssertTrue(restoredAfterOverride.first === originalFilter, "KVO guard must synchronously reject uniform gaussianBlur override")
        }
    }

    func testMarkdownCacheAndIncrementalStreamingAchieveOver20xSpeedup() {
        MarkdownRenderCache.shared.clearAll()

        var sample = ""
        for i in 0..<10 {
            sample += "## Section \(i): Architecture & Runtime\n\n"
            sample += "Edited `ChatCanvasView.swift#L\(10 + i)` and verified **zero main-thread drops** with `VariableBlurView.swift`.\n\n"
            sample += "- First bullet with inline `code_\(i)` and **bold**\n- Second bullet verifying `MultipathTransport.swift`\n\n"
            sample += "```swift\npublic struct Worker\(i): Sendable {\n    let count = \(i * 42)\n    func run(input: String) async -> Bool {\n        return input.isEmpty == false // comment \(i)\n    }\n}\n```\n\n"
        }

        // Cold render (parse + inline AttributedString + syntax highlighting for every block)
        let coldStart = ContinuousClock.now
        let coldBlocks = MarkdownRenderCache.shared.blocks(for: sample, turnPrefix: "bench_turn", isStreaming: false)
        for block in coldBlocks {
            switch block.kind {
            case let .heading(_, t), let .paragraph(t), let .quote(t), let .callout(_, t):
                _ = MarkdownRenderCache.shared.inlineAttributed(t)
            case .divider:
                break
            case let .bulletList(items):
                for item in items { _ = MarkdownRenderCache.shared.inlineAttributed(item) }
            case let .codeBlock(lang, code):
                _ = MarkdownRenderCache.shared.highlightedCode(code, language: lang)
            case let .table(h, rows):
                for x in h { _ = MarkdownRenderCache.shared.inlineAttributed(x) }
                for r in rows { for c in r { _ = MarkdownRenderCache.shared.inlineAttributed(c) } }
            }
        }
        let coldDuration = ContinuousClock.now - coldStart

        // Warm re-render (switching back into conversation / SwiftUI re-evaluation)
        let warmStart = ContinuousClock.now
        let warmBlocks = MarkdownRenderCache.shared.blocks(for: sample, turnPrefix: "bench_turn", isStreaming: false)
        for block in warmBlocks {
            switch block.kind {
            case let .heading(_, t), let .paragraph(t), let .quote(t), let .callout(_, t):
                _ = MarkdownRenderCache.shared.inlineAttributed(t)
            case .divider:
                break
            case let .bulletList(items):
                for item in items { _ = MarkdownRenderCache.shared.inlineAttributed(item) }
            case let .codeBlock(lang, code):
                _ = MarkdownRenderCache.shared.highlightedCode(code, language: lang)
            case let .table(h, rows):
                for x in h { _ = MarkdownRenderCache.shared.inlineAttributed(x) }
                for r in rows { for c in r { _ = MarkdownRenderCache.shared.inlineAttributed(c) } }
            }
        }
        let warmDuration = ContinuousClock.now - warmStart

        XCTAssertEqual(coldBlocks, warmBlocks)
        let coldNs = Double(coldDuration.components.seconds) * 1e9 + Double(coldDuration.components.attoseconds) / 1e9
        let warmNs = max(1.0, Double(warmDuration.components.seconds) * 1e9 + Double(warmDuration.components.attoseconds) / 1e9)
        let speedup = coldNs / warmNs
        print(String(format: "[PerfBenchmark] Markdown cold=%.2fms warm=%.3fms speedup=%.1fx", coldNs / 1e6, warmNs / 1e6, speedup))
        XCTAssertGreaterThan(speedup, 20.0, "Warm cached markdown pipeline should be >20x faster (got \(speedup)x)")

        // Incremental streaming append: ensure frozen prefix blocks stay identical while tail grows
        let streamSeed = sample + "Streaming tail paragraph"
        let b1 = MarkdownRenderCache.shared.blocks(for: streamSeed, turnPrefix: "stream_bench", isStreaming: true)
        let b2 = MarkdownRenderCache.shared.blocks(for: streamSeed + " with more tokens...", turnPrefix: "stream_bench", isStreaming: true)
        XCTAssertEqual(b1.count, b2.count)
        XCTAssertEqual(Array(b1.dropLast()), Array(b2.dropLast()))
    }

    func testChatTurnReducerFoldsLargeEventLogAndKeepsStableRevisions() {
        var events: [AgentEventEnvelope] = []
        var seq: UInt64 = 1
        for round in 0..<20 {
            events.append(AgentEventEnvelope(
                sequence: seq,
                timestampMs: Int64(seq * 100),
                conversationId: "conv_perf",
                turnId: "u_\(round)",
                payload: .userMessage(clientMsgId: "msg_\(round)", text: "Prompt \(round)\nLine 2\nLine 3", references: [])
            ))
            seq += 1
            for chunk in 0..<25 {
                events.append(AgentEventEnvelope(
                    sequence: seq,
                    timestampMs: Int64(seq * 100),
                    conversationId: "conv_perf",
                    turnId: "a_\(round)",
                    payload: .textDelta(delta: "chunk_\(chunk) ", completed: chunk == 24)
                ))
                seq += 1
            }
        }

        let start = ContinuousClock.now
        let snapshot = ChatTurnReducer.build(from: events, prewarmMarkdown: false)
        let elapsed = ContinuousClock.now - start
        let elapsedMs = Double(elapsed.components.seconds) * 1000.0 + Double(elapsed.components.attoseconds) / 1e15
        print(String(format: "[PerfBenchmark] ChatTurnReducer 520 events folded in %.2fms into %d turns", elapsedMs, snapshot.turns.count))

        XCTAssertEqual(snapshot.turns.count, 40)
        XCTAssertEqual(snapshot.lastSequence, seq - 1)
        XCTAssertEqual(snapshot.turns[0].userLineCount, 3)
        XCTAssertTrue(snapshot.turns[1].assistantCompleted)
        XCTAssertLessThan(elapsedMs, 50.0)
    }

    func testChronologicalSegmentsPreserveInterleavedDesktopOrderAndInPlaceToolUpdates() {
        let events: [AgentEventEnvelope] = [
            AgentEventEnvelope(sequence: 1, timestampMs: 100, conversationId: "c1", turnId: "step_0", payload: .userMessage(clientMsgId: "u1", text: "审查架构", references: [])),
            AgentEventEnvelope(sequence: 2, timestampMs: 110, conversationId: "c1", turnId: "step_2", payload: .thinkingDelta(delta: "先读核心代码", completed: true)),
            AgentEventEnvelope(sequence: 3, timestampMs: 120, conversationId: "c1", turnId: "step_2", payload: .toolCall(ToolCallRecord(callId: "step_tool_3", toolName: "read_file", category: "read", summary: "server.ts", argumentsJson: "{}", outputPreview: "", status: "running", durationMs: 0))),
            AgentEventEnvelope(sequence: 4, timestampMs: 130, conversationId: "c1", turnId: "step_2", payload: .toolCall(ToolCallRecord(callId: "step_tool_3", toolName: "read_file", category: "read", summary: "server.ts", argumentsJson: "{}", outputPreview: "100 lines loaded", status: "succeeded", durationMs: 85, exitCode: 0))),
            AgentEventEnvelope(sequence: 5, timestampMs: 140, conversationId: "c1", turnId: "step_2", payload: .textDelta(delta: "已完成第一阶段读取。", completed: true)),
            AgentEventEnvelope(sequence: 6, timestampMs: 150, conversationId: "c1", turnId: "step_4", payload: .stepsUpdated([StepChecklistItem(title: "检查同步", status: "done"), StepChecklistItem(title: "运行测试", status: "in_progress")])),
            AgentEventEnvelope(sequence: 7, timestampMs: 160, conversationId: "c1", turnId: "step_5", payload: .textDelta(delta: "最终结论：全部通过。", completed: true)),
            AgentEventEnvelope(sequence: 8, timestampMs: 170, conversationId: "c1", turnId: "step_6", payload: .syncNotice(kind: "desktop_locked_needs_handoff", title: "需要接力", message: "一键接力", pendingPrompt: "继续", conversationId: "c1"))
        ]

        let snapshot = ChatTurnReducer.build(from: events, prewarmMarkdown: false)
        XCTAssertEqual(snapshot.turns.count, 2)
        let segs = snapshot.turns[1].segments
        XCTAssertEqual(segs.count, 6)

        if case let .toolGroup(_, _, tools) = segs[1] {
            XCTAssertEqual(tools.count, 1, "In-place tool update must not duplicate tool rows")
            XCTAssertEqual(tools[0].status, "succeeded")
            XCTAssertEqual(tools[0].outputPreview, "100 lines loaded")
            XCTAssertEqual(tools[0].durationMs, 85)
        } else {
            XCTFail("Expected toolGroup at index 1")
        }

        if case let .markdown(_, _, text1, _) = segs[2],
           case let .markdown(_, _, text2, _) = segs[4] {
            XCTAssertEqual(text1, "已完成第一阶段读取。")
            XCTAssertEqual(text2, "最终结论：全部通过。")
        } else {
            XCTFail("Expected separate markdown segments for distinct planner steps")
        }

        if case let .steps(_, items) = segs[3] {
            XCTAssertEqual(items.count, 2)
        } else {
            XCTFail("Expected steps segment at index 3")
        }

        if case let .notice(_, notice) = segs[5] {
            XCTAssertEqual(notice.kind, "desktop_locked_needs_handoff")
            XCTAssertEqual(notice.pendingPrompt, "继续")
        } else {
            XCTFail("Expected syncNotice segment at index 5")
        }
    }

    @MainActor
    func testGaussianBackdropBlurDrivesLinearRadiusAndSelfHeals() {
        let backdrop = GaussianBackdropUIView(blurRadius: 0)
        backdrop.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        backdrop.layoutIfNeeded()
        XCTAssertTrue(backdrop.isUsingNativeGaussianBlur)

        backdrop.setBlurRadius(19.0)
        backdrop.setBlurRadius(38.0)

        guard let backdropLayer = backdrop.subviews.first?.layer,
              let filters = backdropLayer.filters as? [NSObject],
              let activeFilter = filters.first else {
            XCTFail("Expected native gaussianBlur filter on backdrop layer")
            return
        }
        let radius = activeFilter.value(forKey: "inputRadius") as? CGFloat
        XCTAssertEqual(radius ?? -1, 38.0, accuracy: 0.01)
        XCTAssertEqual(backdropLayer.value(forKey: "scale") as? CGFloat ?? -1, 1.0, accuracy: 0.01)
        XCTAssertGreaterThanOrEqual(filters.count, 1)

        // KVO guard must restore gaussianBlur filter stack if UIKit resets it during presentation transitions
        backdropLayer.filters = nil
        let restored = (backdropLayer.filters as? [NSObject]) ?? []
        XCTAssertEqual(restored.count, filters.count)
        XCTAssertTrue(restored.first === activeFilter)
    }

    func testChatTurnReducerDeduplicatesSequencesAndSettlesSpinnersOnCancel() {
        let convId = "conv_cancel_dedup"
        let textEvt = AgentEventEnvelope(
            sequence: 10,
            timestampMs: 1_700_000_000_000,
            conversationId: convId,
            turnId: "step_387",
            payload: .textDelta(delta: "正在执行模拟器全量单元测试。", completed: true)
        )
        let runningToolEvt = AgentEventEnvelope(
            sequence: 11,
            timestampMs: 1_700_000_000_100,
            conversationId: convId,
            turnId: "step_398",
            payload: .toolCall(ToolCallRecord(
                callId: "step_tool_399",
                toolName: "call_mcp_tool",
                category: "mcp",
                summary: "xcode/XcodeOpenWorkspace",
                argumentsJson: "{}",
                outputPreview: "",
                status: "running",
                durationMs: 0
            ))
        )
        let openThinkingEvt = AgentEventEnvelope(
            sequence: 12,
            timestampMs: 1_700_000_000_150,
            conversationId: convId,
            turnId: "step_398",
            payload: .thinkingDelta(delta: "思考中...", completed: false)
        )
        let cancelIdleEvt = AgentEventEnvelope(
            sequence: 13,
            timestampMs: 1_700_000_000_500,
            conversationId: convId,
            turnId: "cancel_1",
            payload: .runStateChanged(state: .idle, focus: "已中止", errorMessage: nil)
        )

        // Feed duplicate sequence 10 three times (simulating overlapping SSE reconnect batches)
        let snap = ChatTurnReducer.build(
            from: [textEvt, textEvt, textEvt, runningToolEvt, openThinkingEvt, cancelIdleEvt],
            prewarmMarkdown: false
        )

        XCTAssertEqual(snap.turns.count, 1)
        let assistant = snap.turns[0]
        // Text must appear ONCE, never tripled!
        XCTAssertEqual(assistant.assistantMarkdown, "正在执行模拟器全量单元测试。")
        XCTAssertEqual(assistant.toolCalls.first?.status, "rejected")
        XCTAssertEqual(assistant.toolCalls.first?.outputPreview, "任务已中止")
        XCTAssertTrue(assistant.thinkingCompleted)
        for seg in assistant.segments {
            if case let .toolGroup(_, _, tools) = seg {
                XCTAssertTrue(tools.allSatisfy { $0.status == "rejected" })
            }
            if case let .thinking(_, _, _, done) = seg {
                XCTAssertTrue(done)
            }
        }
    }

    func testUserMessageMergesDesktopMediaAttachmentsWithoutDuplicatingBubble() {
        let convId = "conv_img_merge"
        // PreInvocation hook arrives first with bare text
        let hookEvt = AgentEventEnvelope(
            sequence: 1,
            timestampMs: 1_700_000_000_000,
            conversationId: convId,
            turnId: "hook_user_1",
            payload: .userMessage(clientMsgId: "desktop_hook_1", text: "看下这张截图", references: [], attachments: [])
        )
        // Transcript USER_INPUT arrives 120ms later with the desktop-uploaded image attachment
        let media = MessageAttachment(
            id: "media_401_0",
            fileName: "media_test.png",
            mimeType: "image/png",
            path: "/Users/alcuin/.gemini/antigravity/brain/c/media_test.png"
        )
        let transcriptEvt = AgentEventEnvelope(
            sequence: 2,
            timestampMs: 1_700_000_000_120,
            conversationId: convId,
            turnId: "step_401",
            payload: .userMessage(clientMsgId: "desktop_step_401", text: "看下这张截图", references: [], attachments: [media])
        )

        let snap = ChatTurnReducer.build(from: [hookEvt, transcriptEvt], prewarmMarkdown: false)
        XCTAssertEqual(snap.turns.count, 1, "Desktop media follow-up must merge into existing user bubble without duplicating")
        XCTAssertEqual(snap.turns[0].attachments.count, 1)
        XCTAssertEqual(snap.turns[0].attachments[0].path, media.path)
    }

    @MainActor
    func testLiquidGlassModelPickerLayoutAndSingleLinePill() {
        // Verify compact effort label & single-line pill sizing for longest model name + medium effort
        XCTAssertEqual(ModelDisplayStyle.shortModelName("Gemini 4 Hydrogen"), "Hydrogen")
        XCTAssertEqual(ModelDisplayStyle.shortEffortLabel("medium"), "med")

        let popover = LiquidGlassModelPickerPopover(
            models: ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Gemini Helium"],
            selectedModel: .constant("Gemini 4 Hydrogen"),
            selectedEffort: .constant("medium"),
            onDismiss: {}
        )
        let host = UIHostingController(rootView: popover)
        host.view.frame = CGRect(x: 0, y: 0, width: 286, height: 290)
        host.view.layoutIfNeeded()
        let fitted = host.sizeThatFits(in: CGSize(width: 286, height: 600))
        XCTAssertGreaterThan(fitted.width, 240)
        XCTAssertLessThanOrEqual(fitted.width, 286)
        XCTAssertGreaterThan(fitted.height, 180)
        XCTAssertLessThan(fitted.height, 340)

        // Optional visual proof capture when invoked with AGY_VISUAL_PROOF_DIR
        if let outDir = ProcessInfo.processInfo.environment["AGY_VISUAL_PROOF_DIR"], !outDir.isEmpty,
           let windowScene = UIApplication.shared.connectedScenes.first(where: { $0 is UIWindowScene }) as? UIWindowScene {
            let scenes: [(String, UIUserInterfaceStyle, Color)] = [
                ("model_popover_proof_light.png", .light, Color(red: 0.94, green: 0.95, blue: 0.97)),
                ("model_popover_proof_dark.png", .dark, Color(red: 0.06, green: 0.07, blue: 0.09))
            ]
            for (fileName, style, bg) in scenes {
                let previewRoot = ZStack(alignment: .bottomTrailing) {
                    bg.ignoresSafeArea()
                    VStack(alignment: .trailing, spacing: 10) {
                        LiquidGlassModelPickerPopover(
                            models: ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Gemini Helium"],
                            selectedModel: .constant("Gemini 4 Hydrogen"),
                            selectedEffort: .constant("medium"),
                            onDismiss: {}
                        )
                        // Simulated bottom toolbar row on 393pt iPhone with keyboard focus button visible
                        HStack(spacing: 3) {
                            ForEach(["at", "slash.circle", "photo", "mic"], id: \.self) { icon in
                                Image(systemName: icon)
                                    .font(.system(size: 14.5, weight: .medium))
                                    .foregroundStyle(.primary.opacity(0.76))
                                    .frame(width: 30, height: 30)
                            }
                            Image(systemName: "keyboard.chevron.compact.down")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(AgyTheme.accent)
                                .frame(width: 30, height: 28)
                                .background(AgyTheme.accent.opacity(0.14), in: Capsule())
                            Spacer(minLength: 4)
                            let tint = ModelDisplayStyle.accent(for: "Gemini 4 Hydrogen")
                            HStack(spacing: 4.5) {
                                Circle().fill(tint).frame(width: 5.5, height: 5.5)
                                Text(ModelDisplayStyle.shortModelName("Gemini 4 Hydrogen"))
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                Text(ModelDisplayStyle.shortEffortLabel("medium"))
                                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                    .foregroundStyle(AgyTheme.subtleText)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.system(size: 8, weight: .bold))
                                    .foregroundStyle(AgyTheme.subtleText)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(tint.opacity(0.14), in: Capsule())
                            .overlay(Capsule().strokeBorder(tint.opacity(0.45), lineWidth: 0.85))
                            .fixedSize(horizontal: true, vertical: false)
                            .layoutPriority(1)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .agyFloatingGlass(interactive: false, cornerRadius: 24)
                    }
                    .padding(16)
                }

                let vc = UIHostingController(rootView: previewRoot)
                vc.overrideUserInterfaceStyle = style
                let window = UIWindow(windowScene: windowScene)
                window.frame = CGRect(x: 0, y: 0, width: 393, height: 420)
                window.overrideUserInterfaceStyle = style
                window.rootViewController = vc
                window.windowLevel = .alert + 1
                window.makeKeyAndVisible()
                vc.view.frame = window.bounds
                vc.view.setNeedsLayout()
                vc.view.layoutIfNeeded()
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))

                let renderer = UIGraphicsImageRenderer(size: window.bounds.size)
                let img = renderer.image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                if let png = img.pngData() {
                    try? png.write(to: URL(fileURLWithPath: outDir).appendingPathComponent(fileName))
                }
                window.isHidden = true
            }
        }
    }

    @MainActor
    func testAccountQuotaModelMatchingAndSnapshotRendering() throws {
        let now = Date()
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]

        let json = """
        {
          "planName": "Pro",
          "accountName": "Alcuin M.K",
          "maskedEmail": "al***@g***.com",
          "description": "Within each group, models share a weekly limit and a 5-hour limit.",
          "source": "desktop_ls",
          "fetchedAtMs": \(Int64(now.timeIntervalSince1970 * 1000)),
          "stale": false,
          "groups": [
            {
              "id": "gemini",
              "name": "Gemini Models",
              "description": "Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen",
              "buckets": [
                {
                  "id": "gemini-weekly",
                  "name": "Weekly Limit Remaining",
                  "window": "weekly",
                  "remainingFraction": 0.34,
                  "resetTime": "\(iso.string(from: now.addingTimeInterval(4 * 86_400 + 17 * 3_600)))"
                },
                {
                  "id": "gemini-5h",
                  "name": "Five Hour Limit Remaining",
                  "window": "5h",
                  "remainingFraction": 0.29,
                  "resetTime": "\(iso.string(from: now.addingTimeInterval(1 * 3_600 + 42 * 60)))"
                }
              ]
            },
            {
              "id": "third_party",
              "name": "Claude and GPT models",
              "description": "Claude Opus 5.5, Claude Sonnet 5.5",
              "buckets": [
                {
                  "id": "3p-weekly",
                  "name": "Weekly Limit Remaining",
                  "window": "weekly",
                  "remainingFraction": 0.54,
                  "resetTime": "\(iso.string(from: now.addingTimeInterval(2 * 86_400 + 21 * 3_600)))"
                },
                {
                  "id": "3p-5h",
                  "name": "Five Hour Limit Remaining",
                  "window": "5h",
                  "remainingFraction": 1.0
                }
              ]
            }
          ]
        }
        """

        let quota = try JSONDecoder().decode(AccountQuotaSummary.self, from: Data(json.utf8))
        XCTAssertEqual(quota.planName, "Pro")
        XCTAssertEqual(quota.sourceBadgeTitle, "桌面实时")
        XCTAssertEqual(quota.preferredGroup(selectedId: nil, activeModel: "Gemini 4 Neon")?.id, "gemini")
        XCTAssertEqual(quota.preferredGroup(selectedId: nil, activeModel: "Claude Opus 5.5")?.id, "third_party")
        XCTAssertEqual(quota.preferredGroup(selectedId: "third_party", activeModel: "Gemini 4 Neon")?.id, "third_party")
        XCTAssertEqual(quota.groups[0].fiveHourBucket?.remainingPercent, 29)
        XCTAssertEqual(quota.groups[0].weeklyBucket?.remainingPercent, 34)
        XCTAssertEqual(quota.groups[1].fiveHourBucket?.compactResetLabel(now: now), "已满额")
        XCTAssertEqual(QuotaVisualStyle.statusAccessibilityWord(for: 0.12), "紧张")
        XCTAssertEqual(QuotaVisualStyle.statusAccessibilityWord(for: 0.29), "偏低")
        XCTAssertEqual(QuotaVisualStyle.statusAccessibilityWord(for: 0.54), "充裕")

        let prefixedGroup = QuotaGroupItem(
            id: "gemini",
            name: "Gemini Models",
            description: "Models within this group: Gemini Neon, Orchestrator (Carbon)",
            buckets: []
        )
        XCTAssertEqual(prefixedGroup.cleanDescription, "Gemini Neon, Orchestrator (Carbon)")

        // Optional pixel verification artifacts when AGY_RENDER_PREVIEW_DIR is set
        if let outDir = ProcessInfo.processInfo.environment["AGY_RENDER_PREVIEW_DIR"], !outDir.isEmpty {
            try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
            guard let windowScene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else {
                return
            }

            let store = AgyAppStore()
            store.projects = [
                ProjectItem(id: "p1", name: "Agy Go", rootPath: "/Volumes/DevSSD/Coding/Agy Go", gitBranch: "main", dirtyFileCount: 3, lastActiveMs: Int64(now.timeIntervalSince1970 * 1000)),
                ProjectItem(id: "p2", name: "DesignTokens", rootPath: "/Volumes/DevSSD/Coding/Tokens", gitBranch: "feat/rings", dirtyFileCount: 0, lastActiveMs: Int64(now.timeIntervalSince1970 * 1000) - 3_600_000)
            ]
            store.conversations = [
                ConversationItem(
                    id: "c1", projectId: "p1", title: "侧边栏底部配额双圆环设计",
                    summary: "已接入 RetrieveUserQuotaSummary", runState: .running,
                    model: "Gemini 4 Neon", effort: "high", pinned: true, starred: false,
                    archived: false, tags: [], groupId: "", latestSequence: 12,
                    createdAtMs: Int64(now.timeIntervalSince1970 * 1000) - 600_000,
                    updatedAtMs: Int64(now.timeIntervalSince1970 * 1000) - 30_000,
                    source: "desktop_mirror", desktopLocked: true, desktopRelayActive: true
                ),
                ConversationItem(
                    id: "c2", projectId: "p1", title: "Liquid Glass 模型选择器验收",
                    summary: "", runState: .idle,
                    model: "Claude Opus 5.5", effort: "medium", pinned: false, starred: false,
                    archived: false, tags: [], groupId: "", latestSequence: 8,
                    createdAtMs: Int64(now.timeIntervalSince1970 * 1000) - 7_200_000,
                    updatedAtMs: Int64(now.timeIntervalSince1970 * 1000) - 1_800_000,
                    source: "desktop_mirror"
                )
            ]
            store.activeProjectId = "p1"
            store.activeConversationId = "c1"
            store.expandedProjectIds = ["p1"]
            store.accountQuota = quota
            store.selectedQuotaGroupId = "gemini"

            let renders: [(String, UIUserInterfaceStyle, CGSize, AnyView)] = [
                ("quota-sidebar-dark.png", .dark, CGSize(width: 312, height: 640), AnyView(WorkspaceSidebarView(store: store))),
                ("quota-sidebar-light.png", .light, CGSize(width: 312, height: 640), AnyView(WorkspaceSidebarView(store: store))),
                ("quota-sheet-dark.png", .dark, CGSize(width: 393, height: 680), AnyView(AccountQuotaDetailSheet(store: store))),
                ("quota-sheet-light.png", .light, CGSize(width: 393, height: 680), AnyView(AccountQuotaDetailSheet(store: store)))
            ]

            for (fileName, style, size, rootView) in renders {
                let vc = UIHostingController(rootView: rootView)
                vc.overrideUserInterfaceStyle = style
                let window = UIWindow(windowScene: windowScene)
                window.frame = CGRect(origin: .zero, size: size)
                window.overrideUserInterfaceStyle = style
                window.rootViewController = vc
                window.windowLevel = .alert + 1
                window.makeKeyAndVisible()
                vc.view.frame = window.bounds
                vc.view.setNeedsLayout()
                vc.view.layoutIfNeeded()
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.25))

                let renderer = UIGraphicsImageRenderer(size: window.bounds.size)
                let img = renderer.image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                if let png = img.pngData() {
                    try? png.write(to: URL(fileURLWithPath: outDir).appendingPathComponent(fileName))
                }
                window.isHidden = true
            }
        }
    }

    func testSidebarCollapsedFoldersStayCollapsedAcrossWorkspaceSnapshots() async {
        await MainActor.run {
            let store = AgyAppStore()
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let projects = [
                ProjectItem(id: "p1", name: "Agy Go", rootPath: "/tmp/p1", gitBranch: "main", dirtyFileCount: 0, lastActiveMs: nowMs),
                ProjectItem(id: "p2", name: "Tests", rootPath: "/tmp/p2", gitBranch: "main", dirtyFileCount: 0, lastActiveMs: nowMs)
            ]

            // First bootstrap expands default folders once
            store.applyProjectsList(projects, hostId: "host-1")
            XCTAssertEqual(store.expandedProjectIds, ["p1", "p2"])

            // User manually collapses all folders
            store.toggleProjectExpanded("p1")
            store.toggleProjectExpanded("p2")
            XCTAssertTrue(store.expandedProjectIds.isEmpty)

            // Subsequent SSE workspace snapshots / reconnect refreshes for the same host MUST NOT re-expand
            store.applyProjectsList(projects, hostId: "host-1")
            XCTAssertTrue(store.expandedProjectIds.isEmpty)
        }
    }
}
