import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AgyBridgeServer } from "../src/server.ts";
import { parseGenericStepContent, resolveAcpModelId } from "../src/antigravity-adapter.ts";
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
  });
});
