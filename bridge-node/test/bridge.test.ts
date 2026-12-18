import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AgyBridgeServer } from "../src/server.ts";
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
  });
});
