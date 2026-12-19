import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AgyBridgeServer } from "../src/server.ts";
import {
  maskEmailAddress,
  parseGenericStepContent,
  parseQuotaSummaryPayload,
  resolveAcpModelId,
  validateLoopbackOrigin
} from "../src/antigravity-adapter.ts";
import { classifyRisk } from "../src/security.ts";

describe("Agy-Go Bridge Daemon E2E", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bridge-test-"));
  const server = new AgyBridgeServer({
    port: 0,
    dataDir: tmpDir,
    workspaces: [path.resolve(process.cwd(), "..")],
    demoMode: true
  });
  let baseUrl = "";
  let authToken = "";
  let clientPrivKey: crypto.KeyObject;
  let clientRawPubBase64 = "";

  after(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("boots, pairs with one-time QR secret, and enforces auth token", async () => {
    const { port } = await server.start();
    baseUrl = `http://127.0.0.1:${port}`;

    // Unauthenticated RPC must be rejected
    const unauthRes = await fetch(`${baseUrl}/agy.remote.v1.RemoteControlService/ListProjects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(unauthRes.status, 401);

    // Pair with one-time QR secret
    const qr = server.getPairingQRPayload();
    const pairKeys = crypto.generateKeyPairSync("x25519");
    clientPrivKey = pairKeys.privateKey;
    const pubDer = pairKeys.publicKey.export({ type: "spki", format: "der" });
    clientRawPubBase64 = pubDer.subarray(pubDer.length - 32).toString("base64");

    const pairRes = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingSecret: qr.pairingSecret,
        clientId: "ios_test_device",
        clientName: "iPhone 17 Test",
        clientPublicKey: clientRawPubBase64
      })
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as { authToken: string; hostId: string; hostX25519PubKey: string };
    assert.ok(paired.authToken.startsWith("agy_tok_"));
    assert.equal(paired.hostId, qr.hostId);
    authToken = paired.authToken;

    // Verify E2EE roundtrip compatible with CryptoKit X25519 + ChaCha20-Poly1305
    const box = server.security.encryptE2EE(clientRawPubBase64, "secret-diff-payload");
    const decrypted = server.security.decryptE2EE(clientRawPubBase64, box).toString("utf8");
    assert.equal(decrypted, "secret-diff-payload");
    assert.ok(clientPrivKey);

    // Verify 6-digit PIN pairing, deep link, admin loopback status & rotate/revoke
    assert.ok(qr.pairingCode && /^\d{6}$/.test(qr.pairingCode));
    assert.ok(qr.deepLink && qr.deepLink.startsWith("agygo://pair?"));
    const adminRes = await fetch(`${baseUrl}/v1/admin/status`);
    assert.equal(adminRes.status, 200);
    const adminJson = (await adminRes.json()) as { ok: boolean; pairingCode: string; pairedDevices: Array<{ clientId: string }> };
    assert.equal(adminJson.ok, true);
    assert.ok(adminJson.pairedDevices.some((d) => d.clientId === "ios_test_device"));

    const rotateRes = await fetch(`${baseUrl}/v1/admin/rotate-pairing`, { method: "POST" });
    assert.equal(rotateRes.status, 200);
    const rotated = (await rotateRes.json()) as { pairingCode: string };
    assert.match(rotated.pairingCode, /^\d{6}$/);

    // Invalid PIN returns 401 cleanly
    const badPinRes = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingCode: "000000", clientId: "bad_client", clientName: "Bad", clientPublicKey: clientRawPubBase64 })
    });
    assert.equal(badPinRes.status, 401);

    // Valid 6-digit PIN pairs and can be revoked
    const pinPairRes = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingCode: rotated.pairingCode, clientId: "ios_pin_device", clientName: "iPhone PIN", clientPublicKey: clientRawPubBase64 })
    });
    assert.equal(pinPairRes.status, 200);
    const revokeRes = await fetch(`${baseUrl}/v1/admin/devices/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: "ios_pin_device" })
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = (await revokeRes.json()) as { revoked: boolean; pairedDevices: Array<{ clientId: string }> };
    assert.equal(afterRevoke.revoked, true);
    assert.ok(!afterRevoke.pairedDevices.some((d) => d.clientId === "ios_pin_device"));
  });

  it("handles idempotent prompt, event cursor replay, approval gating, diff and PTY", async () => {
    const rpc = async (method: string, body: Record<string, unknown> = {}) => {
      const res = await fetch(`${baseUrl}/agy.remote.v1.RemoteControlService/${method}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify(body)
      });
      assert.equal(res.status, 200, `RPC ${method} failed`);
      return (await res.json()) as Record<string, unknown>;
    };

    const handshake = await rpc("Handshake", { clientId: "ios_test_device" });
    assert.ok(Array.isArray(handshake.availableModels));

    const projects = (await rpc("ListProjects")).projects as Array<{ id: string }>;
    assert.ok(projects.length >= 1);

    const created = (await rpc("CreateConversation", {
      projectId: projects[0].id,
      title: "E2E Approval Test"
    })).conversation as { id: string };

    // Send prompt with idempotency key that triggers approval gate
    const firstSend = await rpc("SendPrompt", {
      conversationId: created.id,
      clientMsgId: "idem_key_001",
      text: "请执行自动化测试审批"
    });
    const dupSend = await rpc("SendPrompt", {
      conversationId: created.id,
      clientMsgId: "idem_key_001",
      text: "请执行自动化测试审批"
    });
    assert.equal(firstSend.userMessageSequence, dupSend.userMessageSequence);

    // Wait for approval request event via cursor replay
    let approvalId = "";
    let lastSeq = 0;
    for (let i = 0; i < 30; i++) {
      const evts = (await rpc("GetEvents", { conversationId: created.id, afterSequence: lastSeq })).events as Array<{
        sequence: number;
        payload: { type: string; approval?: { approvalId: string } };
      }>;
      for (const e of evts) {
        lastSeq = Math.max(lastSeq, e.sequence);
        if (e.payload.type === "approvalRequest" && e.payload.approval) {
          approvalId = e.payload.approval.approvalId;
        }
      }
      if (approvalId) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.ok(approvalId.length > 0, "Expected approvalRequest event");

    // Submit approval
    const aprRes = await rpc("SubmitApproval", {
      conversationId: created.id,
      approvalId,
      decision: "APPROVAL_DECISION_APPROVE_ONCE",
      biometricVerified: true
    });
    assert.equal(aprRes.accepted, true);

    // Verify risk classifier flags high risk commands
    const high = classifyRisk("run_command", "rm -rf /tmp/prod && git push --force");
    assert.equal(high.riskLevel, "RISK_LEVEL_HIGH");
    assert.equal(high.requireBiometric, true);

    // Verify workspace diff & artifacts
    const diff = await rpc("GetWorkspaceDiff", { projectId: projects[0].id });
    assert.ok(Array.isArray(diff.files));
    const artifacts = await rpc("ListArtifacts", { conversationId: created.id });
    assert.ok(Array.isArray(artifacts.artifacts));

    // Verify real PTY terminal creation and command output
    const termRes = await rpc("CreateTerminal", { projectId: projects[0].id, cols: 80, rows: 24 });
    const term = termRes.terminal as { id: string };
    assert.ok(term.id.startsWith("term_"));
    await rpc("WriteTerminal", { terminalId: term.id, data: "echo AGY_PTY_OK\r" });
    await new Promise((r) => setTimeout(r, 350));
    const chunks = server.pty.getBuffer(term.id, 0);
    const combined = chunks.map((c) => c.text).join("");
    assert.ok(combined.includes("AGY_PTY_OK"), `Expected PTY echo output, got: ${combined}`);

    // Verify ACP model ID resolution maps UI model/effort cleanly to native ACP model IDs
    const available = [
      { modelId: "gemini-4-neon-xhigh" },
      { modelId: "gemini-4-neon-high" },
      { modelId: "gemini-4-carbon-high" },
      { modelId: "claude-opus-5-5-high" }
    ];
    assert.equal(resolveAcpModelId("Gemini 4 Neon", "xhigh", available), "gemini-4-neon-xhigh");
    assert.equal(resolveAcpModelId("Gemini 4 Carbon", "xhigh", available), "gemini-4-carbon-high");
    assert.equal(resolveAcpModelId("Claude Opus 4.5", "high", available), "claude-opus-5-5-high");

    // Verify Desktop MCP App live relay pull/ack endpoints
    const pullPromise = fetch(`${baseUrl}/v1/admin/desktop-relay/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ relayId: "relay_test_1", conversationId: created.id, canSendMessage: true })
    }).then((r) => r.json() as Promise<{ ok: boolean; command: { commandId: string; text: string } | null }>);

    // Wait briefly so relay registers active heartbeat
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(server.adapter.hasActiveDesktopRelay(created.id), true);
    const checkResp = await (await fetch(`${baseUrl}/v1/admin/desktop-relay/check?conversationId=${encodeURIComponent(created.id)}`)).json() as {
      ok: boolean;
      relayConnected: boolean;
    };
    assert.equal(checkResp.ok, true);
    assert.equal(checkResp.relayConnected, true);
    const adminWithRelay = await (await fetch(`${baseUrl}/v1/admin/status`)).json() as { desktopRelays: Array<{ relayId: string }> };
    assert.ok(adminWithRelay.desktopRelays.some((r) => r.relayId === "relay_test_1"));

    // Dispatch a command directly through desktop relay and verify immediate delivery + ACK
    const dispatchTask = (server.adapter as unknown as {
      dispatchViaDesktopMcpRelay: (conv: unknown, turnId: string, text: string, refs: unknown[]) => Promise<void>;
    }).dispatchViaDesktopMcpRelay(server.store.getConversation(created.id), "turn_relay_test", "hello desktop", []);

    const pulled = await pullPromise;
    assert.equal(pulled.ok, true);
    assert.ok(pulled.command && pulled.command.text === "hello desktop");

    const ackRes = await fetch(`${baseUrl}/v1/admin/desktop-relay/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commandId: pulled.command.commandId, ok: true })
    });
    assert.equal(ackRes.status, 200);
    await dispatchTask;

    // Verify unbounded event replay (> 1100 events never silently truncated at 1000!)
    const longConv = (await rpc("CreateConversation", {
      projectId: projects[0].id,
      title: "Unbounded Replay Test"
    })).conversation as { id: string };
    for (let i = 0; i < 1150; i++) {
      server.store.appendEvent(longConv.id, `t_${i}`, {
        type: "textDelta",
        delta: "x",
        completed: false
      });
    }
    const allLongEvents = (await rpc("GetEvents", {
      conversationId: longConv.id,
      afterSequence: 0
    })).events as Array<{ sequence: number }>;
    assert.equal(allLongEvents.length, 1150, "Must return all >1000 events without truncation");

    // Verify GENERIC tool step output/duration/exitCode parser
    const parsedGeneric = parseGenericStepContent(
      "Created At: 2026-12-19T15:24:25+08:00\nCompleted At: 2026-12-19T15:24:28+08:00\nCommand exited with code 0.\n\nCommand output:\nALL_TESTS_PASSED"
    );
    assert.equal(parsedGeneric.durationMs, 3000);
    assert.equal(parsedGeneric.exitCode, 0);
    assert.ok(parsedGeneric.outputPreview.includes("ALL_TESTS_PASSED"));
    assert.ok(!parsedGeneric.outputPreview.includes("Created At:"));

    // Verify global /v1/workspace/stream SSE emits live workspace_snapshot immediately
    const wsAbort = new AbortController();
    const wsRes = await fetch(`${baseUrl}/v1/workspace/stream`, {
      headers: { Authorization: `Bearer ${authToken}` },
      signal: wsAbort.signal
    });
    assert.equal(wsRes.status, 200);
    const reader = wsRes.body!.getReader();
    const decoder = new TextDecoder();
    let wsBuf = "";
    while (!wsBuf.includes("workspace_snapshot")) {
      const { value, done } = await reader.read();
      if (done) break;
      wsBuf += decoder.decode(value, { stream: true });
    }
    wsAbort.abort();
    assert.ok(wsBuf.includes("event: workspace_snapshot"));
    assert.ok(wsBuf.includes(longConv.id));

    // Verify HandoffConversation creates a synced follow-up conversation carrying context
    const handoff = await rpc("HandoffConversation", {
      sourceConversationId: created.id,
      pendingPrompt: "请继续执行剩余检查"
    });
    const handedConv = handoff.conversation as { id: string; title: string };
    assert.ok(handedConv.id && handedConv.id !== created.id);
    assert.ok(handedConv.title.includes("↳"));

    // Verify end-to-end CancelRun: settles running tools, writes pending-cancels.json,
    // suppresses bounced PreToolUse, and real agy-sync-hook.mjs enforces PreToolUse deny + PostInvocation terminate + Stop cleanup
    const cancelConv = (await rpc("CreateConversation", {
      projectId: projects[0].id,
      title: "Cancel Enforcement E2E"
    })).conversation as { id: string };
    server.store.appendEvent(cancelConv.id, "step_10", {
      type: "toolCall",
      toolCall: {
        callId: "step_tool_11",
        toolName: "read_file",
        category: "read",
        summary: "XcodeOpenWorkspace.json",
        argumentsJson: "{}",
        outputPreview: "",
        status: "running",
        durationMs: 0,
        stepIndex: 11
      }
    });
    server.store.appendEvent(cancelConv.id, "step_10", {
      type: "runStateChanged",
      state: "RUN_STATE_RUNNING",
      focus: "执行 read_file"
    });

    const cancelResp = await rpc("CancelRun", { conversationId: cancelConv.id });
    assert.equal(cancelResp.cancelled, true);

    // 1) Running tool must be settled immediately to rejected, and state must be IDLE
    const afterCancelEvents = server.store.getEventsAfter(cancelConv.id, 0, 0);
    const settledTool = [...afterCancelEvents].reverse().find(
      (e) => e.payload.type === "toolCall" && e.payload.toolCall.callId === "step_tool_11"
    );
    assert.ok(settledTool && settledTool.payload.type === "toolCall");
    assert.equal(settledTool.payload.toolCall.status, "rejected");
    assert.equal(server.store.getConversation(cancelConv.id)?.runState, "RUN_STATE_IDLE");

    // 2) Real agy-sync-hook.mjs must enforce cancel at PreToolUse, PostInvocation, PreInvocation(inv>0), and clean up on Stop
    const { execFileSync } = await import("node:child_process");
    const hookScript = path.resolve(process.cwd(), "../antigravity-plugin/bin/agy-sync-hook.mjs");
    const runHook = (payload: Record<string, unknown>) => {
      const out = execFileSync(process.execPath, [hookScript], {
        input: JSON.stringify(payload),
        env: { ...process.env, AGY_BRIDGE_DATA_DIR: tmpDir },
        encoding: "utf8"
      });
      return JSON.parse(out.trim() || "{}") as Record<string, unknown>;
    };

    const preToolOut = runHook({
      hookEventName: "PreToolUse",
      conversationId: cancelConv.id,
      stepIdx: 12,
      toolCall: { id: "tc_12", name: "run_command", args: { CommandLine: "echo should_not_run" } }
    });
    assert.equal(preToolOut.decision, "deny");

    const postInvOut = runHook({
      hookEventName: "PostInvocation",
      conversationId: cancelConv.id,
      invocationNum: 1
    });
    assert.equal(postInvOut.terminationBehavior, "terminate");

    const preInvOut = runHook({
      hookEventName: "PreInvocation",
      conversationId: cancelConv.id,
      invocationNum: 2
    });
    assert.equal(preInvOut.terminationBehavior, "terminate");

    const stopOut = runHook({
      hookEventName: "Stop",
      conversationId: cancelConv.id,
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      fullyIdle: true
    });
    assert.equal(stopOut.decision, undefined);

    // After Stop cleans up cancel token, subsequent PreToolUse is allowed again
    const afterStopPreTool = runHook({
      hookEventName: "PreToolUse",
      conversationId: cancelConv.id,
      stepIdx: 15,
      toolCall: { id: "tc_15", name: "read_file", args: { Path: "/tmp/a.txt" } }
    });
    assert.equal(afterStopPreTool.decision, undefined);

    // Verify sync-ls-endpoint.sh writes ls-endpoint.json securely without leaking secrets to stdout
    const lsScript = path.resolve(process.cwd(), "../antigravity-plugin/bin/sync-ls-endpoint.sh");
    const lsOut = execFileSync("sh", [lsScript], {
      env: {
        ...process.env,
        AGY_BRIDGE_DATA_DIR: tmpDir,
        ANTIGRAVITY_LS_ADDRESS: "localhost:59999",
        ANTIGRAVITY_CSRF_TOKEN: "secret-test-csrf-token"
      },
      encoding: "utf8"
    }).trim();
    assert.equal(lsOut, "ok", "Script stdout must never leak token");
    const savedLs = JSON.parse(fs.readFileSync(path.join(tmpDir, "ls-endpoint.json"), "utf8")) as {
      address: string;
      csrfToken: string;
    };
    assert.equal(savedLs.address, "localhost:59999");
    assert.equal(savedLs.csrfToken, "secret-test-csrf-token");

    // 3) Verify step_index exact pairing: a background GENERIC(RUNNING) tool NEVER shifts or poisons subsequent tools
    const tmpAppDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-app-transcript-"));
    try {
      const realAdapter = new (await import("../src/antigravity-adapter.ts")).AntigravityAdapter(
        server.store,
        server.workspace,
        { demoMode: false, appDataDir: tmpAppDir, dataDir: tmpDir }
      );
      const tConv = (await rpc("CreateConversation", {
        projectId: projects[0].id,
        title: "Step Index Pairing Test"
      })).conversation as { id: string };
      const logsDir = path.join(tmpAppDir, "brain", tConv.id, ".system_generated", "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      const transcriptFile = path.join(logsDir, "transcript.jsonl");
      const lines = [
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-19T08:00:00Z", tool_calls: [{ name: "run_command", args: { toolSummary: "BG task" } }] }),
        JSON.stringify({ step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-19T08:00:01Z", content: "Tool is running as a background task with task id: t1" }),
        JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-19T08:00:02Z", tool_calls: [{ name: "read_file", args: { Path: "/tmp/XcodeOpenWorkspace.json" } }, { name: "call_mcp_tool", args: { ServerName: "xcode", ToolName: "XcodeOpenWorkspace" } }] }),
        JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", created_at: "2026-12-19T08:00:03Z", content: "Created At: 2026-12-19T16:00:02+08:00\nCompleted At: 2026-12-19T16:00:03+08:00\nOK" }),
        JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", created_at: "2026-12-19T08:00:03Z", content: "Created At: 2026-12-19T16:00:02+08:00\nCompleted At: 2026-12-19T16:00:03+08:00\nMCP_OK" })
      ];
      fs.writeFileSync(transcriptFile, lines.join("\n") + "\n", "utf8");
      realAdapter.syncTranscriptForConversation(tConv.id);

      const runningLeft = server.store.findRunningToolCalls(tConv.id);
      assert.equal(runningLeft.length, 0, "Zero tools should remain stuck in running after GENERIC DONE");
      const step5Tool = server.store.findLatestToolCallById(tConv.id, "step_tool_5");
      assert.ok(step5Tool && step5Tool.toolCall.status === "succeeded");
      assert.ok(step5Tool.toolCall.outputPreview.includes("MCP_OK"));

      // 4) Verify Desktop -> Mobile image sync: USER_INPUT with `media` emits attachments with real file path
      const imgDir = path.join(tmpAppDir, "brain", tConv.id, ".user_uploaded");
      fs.mkdirSync(imgDir, { recursive: true });
      const desktopImgPath = path.join(imgDir, "media_test_1.png");
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      );
      fs.writeFileSync(desktopImgPath, tinyPng);
      fs.appendFileSync(
        transcriptFile,
        JSON.stringify({
          step_index: 6,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-19T08:00:05Z",
          content: "<USER_REQUEST>\n看下这张图\n</USER_REQUEST>",
          media: [{ mime_type: "image/png", uri: desktopImgPath }]
        }) + "\n",
        "utf8"
      );
      realAdapter.syncTranscriptForConversation(tConv.id);
      const tEvents = server.store.getEventsAfter(tConv.id, 0, 0);
      const imgUserEvt = [...tEvents].reverse().find(
        (e) => e.payload.type === "userMessage" && e.payload.text === "看下这张图"
      );
      assert.ok(imgUserEvt && imgUserEvt.payload.type === "userMessage");
      assert.equal(imgUserEvt.payload.attachments?.length, 1);
      assert.equal(imgUserEvt.payload.attachments?.[0].path, desktopImgPath);

      // 5) Verify Mobile -> Desktop image sync: SendPrompt persists base64 image on disk and serves it via /v1/files/raw
      const sendImgResp = await rpc("SendPrompt", {
        conversationId: created.id,
        clientMsgId: "msg_with_img_1",
        text: "手机传图测试",
        attachments: [
          {
            id: "mob_img_1",
            fileName: "snap.png",
            mimeType: "image/png",
            dataBase64: tinyPng.toString("base64")
          }
        ]
      });
      assert.equal(sendImgResp.accepted, true);
      const createdEvts = server.store.getEventsAfter(created.id, 0, 0);
      const mobImgEvt = [...createdEvts].reverse().find(
        (e) => e.payload.type === "userMessage" && e.payload.clientMsgId === "msg_with_img_1"
      );
      assert.ok(mobImgEvt && mobImgEvt.payload.type === "userMessage");
      const savedPath = mobImgEvt.payload.attachments?.[0]?.path;
      assert.ok(savedPath && fs.existsSync(savedPath), "Mobile uploaded image must be persisted on host disk");
      const rawRes = await fetch(
        `${baseUrl}/v1/files/raw?projectId=${encodeURIComponent(projects[0].id)}&path=${encodeURIComponent(savedPath!)}`,
        { headers: { Authorization: `Bearer ${authToken}` } }
      );
      assert.equal(rawRes.status, 200);
      assert.equal(rawRes.headers.get("content-type"), "image/png");
      const downloadedBytes = Buffer.from(await rawRes.arrayBuffer());
      assert.equal(downloadedBytes.length, tinyPng.length);
    } finally {
      fs.rmSync(tmpAppDir, { recursive: true, force: true });
    }
  });

  it("exposes sanitized account quota with loopback SSRF guard and proto3 zero handling", async () => {
    // 1) Strict loopback-only validation blocks SSRF hosts and malformed endpoints
    assert.equal(validateLoopbackOrigin("127.0.0.1:55636"), "http://127.0.0.1:55636");
    assert.equal(validateLoopbackOrigin("localhost:55636"), "http://localhost:55636");
    assert.equal(validateLoopbackOrigin("[::1]:55636"), "http://[::1]:55636");
    assert.equal(validateLoopbackOrigin("evil.com:80"), null);
    assert.equal(validateLoopbackOrigin("127.0.0.1:55636/path"), null);
    assert.equal(validateLoopbackOrigin("user@127.0.0.1:55636"), null);
    assert.equal(validateLoopbackOrigin("127.0.0.1:99999"), null);
    assert.equal(validateLoopbackOrigin("169.254.169.254:80"), null);

    // 2) Email masking keeps identity recognizable without leaking full PII
    assert.equal(maskEmailAddress("alcuin.ch@gmail.com"), "al***@g***.com");
    assert.equal(maskEmailAddress("a@b.io"), "a*@b***.io");
    assert.equal(maskEmailAddress("invalid"), undefined);

    // 3) Proto3 JSON omits remainingFraction: 0 — ensure depleted buckets are never misread as 100%
    const parsedLs = parseQuotaSummaryPayload(
      {
        response: {
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [
                {
                  bucketId: "gemini-weekly",
                  displayName: "Weekly Limit Remaining",
                  window: "weekly",
                  resetTime: "2026-12-24T03:58:18Z"
                },
                {
                  bucketId: "gemini-5h",
                  displayName: "Five Hour Limit Remaining",
                  window: "5h",
                  remainingFraction: 0.42,
                  resetTime: "2026-12-19T11:51:11Z"
                }
              ]
            }
          ]
        }
      },
      "desktop_ls",
      { planName: "Pro", maskedEmail: "al***@g***.com" }
    );
    assert.ok(parsedLs);
    assert.equal(parsedLs.groups.length, 1);
    assert.equal(parsedLs.groups[0].id, "gemini");
    assert.equal(parsedLs.groups[0].buckets[0].remainingFraction, 0);
    assert.equal(parsedLs.groups[0].buckets[1].remainingFraction, 0.42);

    // 4) Normalizes agy CLI snake_case JSON schema cleanly
    const parsedCli = parseQuotaSummaryPayload(
      {
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Claude and GPT models",
                buckets: [
                  { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.54, reset_time: "2026-12-22T08:03:51Z" },
                  { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 }
                ]
              }
            ]
          }
        }
      },
      "agy_cli"
    );
    assert.ok(parsedCli);
    assert.equal(parsedCli.groups[0].id, "third_party");
    assert.equal(parsedCli.groups[0].buckets[0].remainingFraction, 0.54);
    assert.equal(parsedCli.groups[0].buckets[1].remainingFraction, 1);

    // 5) Authenticated RPC returns minimized demo quota without raw credentials
    const unauth = await fetch(`${baseUrl}/agy.remote.v1.RemoteControlService/GetAccountQuota`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(unauth.status, 401);

    const res = await fetch(`${baseUrl}/agy.remote.v1.RemoteControlService/GetAccountQuota`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ forceRefresh: true })
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { quota: { source: string; planName?: string; maskedEmail?: string; groups: Array<{ id: string; buckets: Array<{ window: string; remainingFraction: number }> }> } };
    assert.ok(body.quota);
    assert.equal(body.quota.source, "demo");
    assert.equal(body.quota.planName, "Pro");
    assert.ok(!("email" in body.quota));
    assert.ok(!("csrfToken" in body.quota));
    assert.ok(body.quota.groups.length >= 2);
    assert.ok(body.quota.groups[0].buckets.some((b) => b.window === "weekly"));
    assert.ok(body.quota.groups[0].buckets.some((b) => b.window === "5h"));
  });
});
