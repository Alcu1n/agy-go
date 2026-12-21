import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AgyBridgeServer } from "../src/server.ts";
import {
  extractDisplayUserPrompt,
  formatCleanHandoffTitle,
  maskEmailAddress,
  parseGenericStepContent,
  parseQuotaSummaryPayload,
  resolveAcpModelId,
  validateLoopbackOrigin
} from "../src/antigravity-adapter.ts";
import { isNoiseWorkspacePath, stableProjectIdForPath } from "../src/workspace-engine.ts";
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

    // Verify legacy desktop-relay endpoints remain graceful no-ops in CLI single-engine mode
    const pullResp = await (await fetch(`${baseUrl}/v1/admin/desktop-relay/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ relayId: "relay_test_1", conversationId: created.id, canSendMessage: true })
    })).json() as { ok: boolean; command: unknown; status: { engineMode: string } };
    assert.equal(pullResp.ok, true);
    assert.equal(pullResp.command, null);
    assert.equal(pullResp.status.engineMode, "demo");
    const checkResp = await (await fetch(`${baseUrl}/v1/admin/desktop-relay/check?conversationId=${encodeURIComponent(created.id)}`)).json() as {
      ok: boolean;
      relayConnected: boolean;
    };
    assert.equal(checkResp.ok, true);
    assert.equal(checkResp.relayConnected, false);
    const ackRes = await fetch(`${baseUrl}/v1/admin/desktop-relay/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commandId: "noop", ok: true })
    });
    assert.equal(ackRes.status, 200);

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

    // Verify HandoffConversation continues IN-PLACE on the exact same conversation (no split, no `↳ ` prefix)
    const handoff = await rpc("HandoffConversation", {
      sourceConversationId: created.id,
      pendingPrompt: "请继续执行剩余检查"
    });
    const handedConv = handoff.conversation as { id: string; title: string };
    assert.equal(handedConv.id, created.id);
    assert.ok(!handedConv.title.includes("↳"));

    // Verify end-to-end CancelRun settles running tools immediately and returns conversation to IDLE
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

    const afterCancelEvents = server.store.getEventsAfter(cancelConv.id, 0, 0);
    const settledTool = [...afterCancelEvents].reverse().find(
      (e) => e.payload.type === "toolCall" && e.payload.toolCall.callId === "step_tool_11"
    );
    assert.ok(settledTool && settledTool.payload.type === "toolCall");
    assert.equal(settledTool.payload.toolCall.status, "rejected");
    assert.equal(server.store.getConversation(cancelConv.id)?.runState, "RUN_STATE_IDLE");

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

  it("runs pure CLI single-engine: persistent ACP pool lossless multi-turn continuity, exact model/effort, interactive approval, cli-server sync & scope migration", async () => {
    // 1) Pure helpers: workspace noise filtering, deterministic project IDs, clean title normalization
    assert.equal(formatCleanHandoffTitle("↳ ↳ 复刻这个页面", "增加 footer"), "复刻这个页面");
    assert.equal(
      extractDisplayUserPrompt(
        "[Agy Go 自动续聊上下文 · 接力自「复刻这个页面」(abc)]\n最近对话上下文：\n用户：hello\n\n[用户最新指令]\n增加一个 footer，署名 alcuin"
      ),
      "增加一个 footer，署名 alcuin"
    );
    assert.equal(isNoiseWorkspacePath("/Users/alcuin/Library/Application Support/orca/acp-listing-sessions/run-1"), true);
    assert.equal(isNoiseWorkspacePath("/Users/alcuin/.orca/bots/seo"), true);
    assert.equal(isNoiseWorkspacePath("/Volumes/DevSSD/Coding/Agy Go"), false);
    assert.equal(
      stableProjectIdForPath("/Volumes/DevSSD/Coding/Agy Go"),
      stableProjectIdForPath("/Volumes/DevSSD/Coding/Agy Go/")
    );

    // 2) Write a real Node stdio JSON-RPC mock ACP worker to verify PersistentAcpPool end-to-end
    const http = await import("node:http");
    const { DatabaseSync } = await import("node:sqlite");
    const liveTmpData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cli-engine-data-"));
    const liveTmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cli-engine-app-"));
    const mockWsA = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ws-a-"));
    const mockWsB = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ws-b-"));
    const mockAcpPath = path.join(liveTmpData, "mock-acp.mjs");
    const acpAuditLog = path.join(liveTmpData, "acp-audit.jsonl");

    fs.writeFileSync(
      mockAcpPath,
      `
import fs from "node:fs";
import crypto from "node:crypto";

const auditPath = process.env.MOCK_ACP_AUDIT;
const sessions = new Map(); // sid -> { cwd, modelId, modeId, history: string[], closed: boolean }
const log = (entry) => fs.appendFileSync(auditPath, JSON.stringify(entry) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let nextReqId = 10000;
const pendingClientReqs = new Map();
let buf = "";

process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim().startsWith("{")) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && !msg.method && pendingClientReqs.has(msg.id)) {
      const resolve = pendingClientReqs.get(msg.id);
      pendingClientReqs.delete(msg.id);
      resolve(msg.result || {});
      continue;
    }
    handleMessage(msg).catch((err) => {
      if (msg.id !== undefined) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } });
      }
    });
  }
});

async function handleMessage(msg) {
  const p = msg.params || {};
  if (msg.method === "initialize") {
    log({ method: "initialize", pid: process.pid });
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    const sid = crypto.randomUUID();
    sessions.set(sid, { cwd: p.cwd, modelId: "gemini-4-neon-high", modeId: "default", history: [], closed: false });
    log({ method: "session/new", sessionId: sid, cwd: p.cwd });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        models: {
          currentModelId: "gemini-4-neon-high",
          availableModels: [
            { modelId: "gemini-4-neon-xhigh" },
            { modelId: "gemini-4-neon-high" },
            { modelId: "claude-opus-5-5-high" },
            { modelId: "gemini-4-hydrogen-low" }
          ]
        }
      }
    });
    return;
  }
  if (msg.method === "session/resume" || msg.method === "session/load") {
    const sess = sessions.get(p.sessionId);
    if (!sess) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "unknown session" } });
      return;
    }
    sess.closed = false;
    log({ method: msg.method, sessionId: p.sessionId, historyLen: sess.history.length });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: p.sessionId,
        models: {
          currentModelId: sess.modelId,
          availableModels: [
            { modelId: "gemini-4-neon-xhigh" },
            { modelId: "gemini-4-neon-high" },
            { modelId: "claude-opus-5-5-high" },
            { modelId: "gemini-4-hydrogen-low" }
          ]
        }
      }
    });
    return;
  }
  if (msg.method === "session/set_model") {
    const sess = sessions.get(p.sessionId);
    if (sess) sess.modelId = p.modelId;
    log({ method: "session/set_model", sessionId: p.sessionId, modelId: p.modelId });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_mode") {
    const sess = sessions.get(p.sessionId);
    if (sess) sess.modeId = p.modeId;
    log({ method: "session/set_mode", sessionId: p.sessionId, modeId: p.modeId });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/close") {
    const sess = sessions.get(p.sessionId);
    if (sess) sess.closed = true;
    log({ method: "session/close", sessionId: p.sessionId });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = p.sessionId;
    const sess = sessions.get(sid);
    const blocks = Array.isArray(p.prompt) ? p.prompt : [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\\n");
    const imageCount = blocks.filter((b) => b.type === "image").length;
    sess.history.push(text);
    log({ method: "session/prompt", sessionId: sid, modelId: sess.modelId, turnCount: sess.history.length, imageCount });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { text: "思考中..." } } }
    });

    let approved = "none";
    if (text.includes("REQUIRE_APPROVAL")) {
      const reqId = nextReqId++;
      const outcomePromise = new Promise((res) => pendingClientReqs.set(reqId, res));
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { name: "run_command", title: "运行部署测试", rawInput: { CommandLine: "npm test" } },
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" }
          ]
        }
      });
      const resp = await outcomePromise;
      approved = resp?.outcome?.optionId || "unknown";
    }

    const reply = \`MODEL=\${sess.modelId}|TURNS=\${sess.history.length}|IMAGES=\${imageCount}|APPROVAL=\${approved}|HISTORY=\${sess.history.join(" -> ")}\`;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { text: reply } } }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
}
`
    );

    // 3) Mock local `agy server` (`cli-server.json`) for quota + metadata sync + deletion
    const cliServerUpdates: Array<Record<string, unknown>> = [];
    const cliServerDeletes: string[] = [];
    const mockCliServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      if (req.url === "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            response: {
              groups: [
                {
                  displayName: "Gemini Models",
                  buckets: [
                    { bucketId: "gemini-weekly", displayName: "Weekly", window: "weekly", remainingFraction: 0.72 },
                    { bucketId: "gemini-5h", displayName: "5h", window: "5h", remainingFraction: 0.91 }
                  ]
                }
              ]
            }
          })
        );
        return;
      }
      if (req.url === "/exa.language_server_pb.LanguageServerService/GetUserStatus") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            userStatus: {
              name: "Alcuin CLI",
              email: "alcuin.cli@example.com",
              planStatus: { planInfo: { planName: "Pro" } }
            }
          })
        );
        return;
      }
      if (req.url === "/product.v1.ConversationService/ListConversations") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }
      if (req.url === "/product.v1.ConversationService/UpdateConversation") {
        cliServerUpdates.push(payload);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: payload.conversationId }));
        return;
      }
      if (req.url === "/product.v1.ConversationService/DeleteConversation") {
        cliServerDeletes.push(String(payload.conversationId || ""));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({}));
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
    await new Promise<void>((resolve) => mockCliServer.listen(0, "127.0.0.1", () => resolve()));
    const cliPort = (mockCliServer.address() as { port: number }).port;

    fs.mkdirSync(path.join(liveTmpAppData, "daemon"), { recursive: true });
    fs.writeFileSync(
      path.join(liveTmpAppData, "daemon", "cli-server.json"),
      JSON.stringify({ pid: process.pid, port: cliPort, csrfToken: "cli-csrf-123" })
    );

    // Seed an antigravity-cli `conversation_summaries.db` with 1 real CLI session + 1 orca noise row + 1 foreign desktop row
    fs.mkdirSync(path.join(liveTmpAppData, "conversations"), { recursive: true });
    const seededCliConvId = "11111111-2222-4333-8444-555555555555";
    fs.writeFileSync(path.join(liveTmpAppData, "conversations", `${seededCliConvId}.db`), "");
    fs.writeFileSync(path.join(liveTmpAppData, "conversations", "noise-conv.db"), "");
    fs.writeFileSync(path.join(liveTmpAppData, "conversations", "desktop-foreign.db"), "");

    const cliSummariesDb = new DatabaseSync(path.join(liveTmpAppData, "conversation_summaries.db"));
    cliSummariesDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT '',
        preview text NOT NULL DEFAULT '',
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time text NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT '',
        source text NOT NULL DEFAULT '',
        project_id text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '',
        app_data_dir text NOT NULL DEFAULT '',
        group_id text NOT NULL DEFAULT ''
      );
    `);
    const appDataName = path.basename(liveTmpAppData);
    cliSummariesDb
      .prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(seededCliConvId, "CLI 原生会话", "hello cli", 4, new Date().toISOString(), JSON.stringify([`file://${encodeURI(mockWsA)}`]), "CASCADE_RUN_STATUS_IDLE", "", "default-cli-project", "", appDataName, "");
    cliSummariesDb
      .prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("noise-conv", "Orca Noise", "skip me", 2, new Date().toISOString(), JSON.stringify(["file:///Users/alcuin/Library/Application%20Support/orca/acp-listing-sessions/run-abc"]), "CASCADE_RUN_STATUS_IDLE", "", "default-cli-project", "", appDataName, "");
    cliSummariesDb
      .prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("desktop-foreign", "Old Desktop Session", "skip me", 2, new Date().toISOString(), JSON.stringify([`file://${encodeURI(mockWsA)}`]), "CASCADE_RUN_STATUS_IDLE", "", "proj-desk", "", "antigravity", "");
    cliSummariesDb.close();

    // Pre-populate legacy Desktop mirror data in Bridge SQLite to prove ensureEngineScope purges stale desktop rows
    // while preserving user's host_settings!
    const { EventStore } = await import("../src/event-store.ts");
    const preStore = new EventStore(liveTmpData);
    preStore.saveHostSettings({ ...preStore.getHostSettings(), defaultModel: "Claude Opus 5.5", defaultEffort: "high" });
    preStore.upsertProject({ id: "legacy-desktop-proj", name: "Old Desktop", rootPath: "/tmp/old", gitBranch: "main", dirtyFileCount: 0, lastActiveMs: Date.now() });
    preStore.upsertConversation({
      id: "legacy-desktop-conv",
      projectId: "legacy-desktop-proj",
      title: "Should Be Purged",
      summary: "",
      runState: "RUN_STATE_IDLE",
      model: "Gemini 4 Neon",
      effort: "high",
      pinned: false,
      starred: false,
      archived: false,
      tags: [],
      groupId: "",
      latestSequence: 0,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      source: "desktop_mirror"
    });
    preStore.close();

    const liveServer = new AgyBridgeServer({
      port: 0,
      dataDir: liveTmpData,
      appDataDir: liveTmpAppData,
      workspaces: [mockWsA, mockWsB],
      demoMode: false,
      autoStartCliServer: false,
      acpSpawnConfig: () => ({
        command: process.execPath,
        args: [mockAcpPath],
        cwd: mockWsA,
        env: { MOCK_ACP_AUDIT: acpAuditLog }
      })
    });

    try {
      // Legacy desktop conversation purged; user settings preserved!
      assert.equal(liveServer.store.getConversation("legacy-desktop-conv"), null);
      assert.equal(liveServer.store.getHostSettings().defaultModel, "Claude Opus 5.5");

      // Sync CLI DB: real CLI session loaded, noise & foreign desktop entries excluded
      await liveServer.adapter.syncCliState();
      assert.ok(liveServer.store.getConversation(seededCliConvId), "Real CLI DB session must sync");
      assert.equal(liveServer.store.getConversation("noise-conv"), null, "Orca temp session must be filtered out");
      assert.equal(liveServer.store.getConversation("desktop-foreign"), null, "Foreign antigravity desktop entry must be filtered out");

      // Quota fetched straight from `cli-server.json`
      const quota = await liveServer.adapter.getAccountQuota(true);
      assert.ok(quota);
      assert.equal(quota.source, "agy_cli");
      assert.equal(quota.planName, "Pro");
      assert.equal(quota.groups[0].buckets[0].remainingFraction, 0.72);

      // Helper to wait for conversation to become IDLE with at least `minTextCount` assistant chunks
      const waitForIdle = async (convId: string, predicate: (evts: ReturnType<typeof liveServer.store.getEventsAfter>) => boolean) => {
        for (let i = 0; i < 80; i++) {
          const c = liveServer.store.getConversation(convId);
          const evts = liveServer.store.getEventsAfter(convId, 0, 0);
          if (c?.runState === "RUN_STATE_IDLE" && predicate(evts)) return evts;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timed out waiting for ${convId} to settle`);
      };

      const projA = liveServer.store.getProjectByRootPath(path.resolve(mockWsA))!;
      const projB = liveServer.store.getProjectByRootPath(path.resolve(mockWsB))!;
      assert.ok(projA && projB);

      // Turn 1: Create native CLI conversation with initialPrompt -> real UUID minted directly, NO redirect!
      const conv1 = await liveServer.adapter.createConversation({
        projectId: projA.id,
        title: "新对话",
        model: "Gemini 4 Neon",
        effort: "xhigh",
        initialPrompt: "记住暗号 PINEAPPLE-88"
      });
      assert.match(conv1.id, /^[0-9a-f-]{36}$/i, "Must mint real CLI UUID directly");
      const evts1 = await waitForIdle(conv1.id, (evts) =>
        evts.some((e) => e.payload.type === "textDelta" && e.payload.delta.includes("PINEAPPLE-88"))
      );
      assert.ok(
        evts1.some((e) => e.payload.type === "textDelta" && e.payload.delta.includes("MODEL=gemini-4-neon-xhigh")),
        "Exact model + xhigh effort must be forwarded via session/set_model"
      );

      // Turn 2: Multi-turn follow-up on the EXACT SAME UUID with model switch + native image block + interactive approval!
      const tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const send2 = await liveServer.adapter.sendPrompt({
        conversationId: conv1.id,
        clientMsgId: "cli_turn_2",
        text: "REQUIRE_APPROVAL 我刚才说的暗号是什么？",
        model: "Claude Opus 5.5",
        effort: "high",
        attachments: [{ id: "img1", fileName: "shot.png", mimeType: "image/png", dataBase64: tinyPngBase64 }]
      });
      assert.equal(send2.accepted, true);
      assert.equal(send2.redirectedConversationId, undefined, "Never redirects to a new conversation");

      // Wait for approvalRequest event and approve it from mobile!
      let approvalId = "";
      for (let i = 0; i < 60; i++) {
        const evts = liveServer.store.getEventsAfter(conv1.id, 0, 0);
        const apr = evts.find((e) => e.payload.type === "approvalRequest");
        if (apr && apr.payload.type === "approvalRequest") {
          approvalId = apr.payload.approval.approvalId;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(approvalId, "Interactive approvalRequest must fire for run_command");
      assert.equal(
        liveServer.adapter.submitApproval({
          conversationId: conv1.id,
          approvalId,
          decision: "APPROVAL_DECISION_APPROVE_ONCE"
        }),
        true
      );

      const evts2 = await waitForIdle(conv1.id, (evts) =>
        evts.some((e) => e.payload.type === "textDelta" && e.payload.delta.includes("TURNS=2"))
      );
      const turn2Reply = evts2
        .filter((e) => e.payload.type === "textDelta" && e.payload.delta.includes("TURNS=2"))
        .map((e) => (e.payload.type === "textDelta" ? e.payload.delta : ""))
        .join("");
      assert.ok(turn2Reply.includes("MODEL=claude-opus-5-5-high"), "Model switch to Claude Opus 5.5 (High) must take effect");
      assert.ok(turn2Reply.includes("IMAGES=1"), "Native multimodal image block must be passed via ACP");
      assert.ok(turn2Reply.includes("APPROVAL=allow_once"), "Mobile approval decision must flow back to ACP");
      assert.ok(turn2Reply.includes("记住暗号 PINEAPPLE-88"), "Turn 2 must retain 100% lossless Turn 1 history on same UUID");

      // Turn 3 + Concurrent Project B session share the SAME warm singleton ACP worker!
      const convB = await liveServer.adapter.createConversation({
        projectId: projB.id,
        title: "并行项目 B",
        model: "Gemini 4 Hydrogen",
        effort: "low"
      });
      const [rA, rB] = await Promise.all([
        liveServer.adapter.sendPrompt({ conversationId: conv1.id, clientMsgId: "cli_turn_3", text: "第三轮追问" }),
        liveServer.adapter.sendPrompt({ conversationId: convB.id, clientMsgId: "cli_b_1", text: "项目B独立任务" })
      ]);
      assert.equal(rA.accepted, true);
      assert.equal(rB.accepted, true);

      const [evts3, evtsB] = await Promise.all([
        waitForIdle(conv1.id, (evts) => evts.some((e) => e.payload.type === "textDelta" && e.payload.delta.includes("TURNS=3"))),
        waitForIdle(convB.id, (evts) => evts.some((e) => e.payload.type === "textDelta" && e.payload.delta.includes("项目B独立任务")))
      ]);
      assert.ok(evts3.some((e) => e.payload.type === "textDelta" && e.payload.delta.includes("记住暗号 PINEAPPLE-88 -> REQUIRE_APPROVAL")));
      assert.ok(evtsB.some((e) => e.payload.type === "textDelta" && e.payload.delta.includes("TURNS=1")));

      // Verify persistent single ACP worker reused across all turns (only 1 `initialize`) and sessions closed after each turn
      const auditLines = fs
        .readFileSync(acpAuditLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(auditLines.filter((a) => a.method === "initialize").length, 1, "Persistent ACP worker must initialize only once");
      assert.ok(auditLines.filter((a) => a.method === "session/close").length >= 4, "Each completed turn must close session handle for terminal/hub zero-lock handoff");

      // External terminal turn mirrored via `transcript.jsonl` into the SAME conversation
      const logsDir = path.join(liveTmpAppData, "brain", conv1.id, ".system_generated", "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, "transcript.jsonl"),
        [
          JSON.stringify({
            step_index: 10,
            type: "USER_INPUT",
            status: "DONE",
            created_at: new Date().toISOString(),
            content: "<USER_REQUEST>\n在 Mac 终端通过 agy -r 发送的续聊\n</USER_REQUEST>"
          }),
          JSON.stringify({
            step_index: 11,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: new Date().toISOString(),
            content: "已收到终端续聊并实时同步至 iPhone。"
          })
        ].join("\n") + "\n"
      );
      liveServer.adapter.syncTranscriptForConversation(conv1.id);
      const mirrored = liveServer.store.getEventsAfter(conv1.id, 0, 0);
      assert.ok(mirrored.some((e) => e.payload.type === "userMessage" && e.payload.text.includes("Mac 终端")));
      assert.ok(mirrored.some((e) => e.payload.type === "textDelta" && e.payload.delta.includes("实时同步至 iPhone")));

      // Metadata update & delete sync cleanly to `cli-server`
      await liveServer.adapter.syncAnnotationsToCliServer(conv1.id, { title: "新标题", pinned: true });
      assert.equal(cliServerUpdates.length, 1);
      assert.equal(cliServerUpdates[0].conversationId, conv1.id);

      // Verify repeated syncCliState() polling does NOT cause spurious workspaceVersion churn when nothing changed
      await liveServer.adapter.syncCliState();
      await new Promise((r) => setTimeout(r, 180));
      let churnCount = 0;
      const unsubChurn = liveServer.store.subscribeWorkspace(() => {
        churnCount++;
      });
      await liveServer.adapter.syncCliState();
      await new Promise((r) => setTimeout(r, 180));
      await liveServer.adapter.syncCliState();
      await new Promise((r) => setTimeout(r, 180));
      unsubChurn();
      assert.equal(churnCount, 0, "Idle syncCliState polling must not emit spurious workspace changes");

      // Verify Desktop Workbench loopback APIs (snapshot + long-poll events wakeup + export-payload + MCP server tools)
      const { port: livePort } = await liveServer.start();
      const liveBase = `http://127.0.0.1:${livePort}`;

      const snapResp = await (await fetch(`${liveBase}/v1/admin/workbench/snapshot`)).json() as {
        ok: boolean;
        projects: Array<{ id: string }>;
        conversations: Array<{ id: string }>;
        initialConversationId?: string;
        initialEvents?: Array<{ sequence: number }>;
      };
      assert.equal(snapResp.ok, true);
      assert.ok(snapResp.projects.length >= 2);
      assert.ok(snapResp.conversations.some((c) => c.id === conv1.id));

      // Long-poll `/v1/admin/workbench/events` wakes up immediately when a new event arrives
      const curEvts = liveServer.store.getEventsAfter(conv1.id, 0, 0);
      const lastSeq = curEvts[curEvts.length - 1]?.sequence || 0;
      const pollPromise = fetch(`${liveBase}/v1/admin/workbench/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conv1.id, afterSequence: lastSeq, waitMs: 3000 })
      }).then((r) => r.json() as Promise<{ ok: boolean; events: Array<{ payload: { type: string; delta?: string } }> }>);
      setTimeout(() => {
        liveServer.store.appendEvent(conv1.id, "turn_live_push", {
          type: "textDelta",
          delta: "DESKTOP_LIVE_STREAM_OK",
          completed: true
        });
      }, 60);
      const pollRes = await pollPromise;
      assert.equal(pollRes.ok, true);
      assert.ok(
        pollRes.events.some((e) => e.payload.type === "textDelta" && e.payload.delta === "DESKTOP_LIVE_STREAM_OK"),
        "Workbench event long-poll must wake up on streaming events"
      );

      // Export payload contains lossless transcript context and terminal resume command
      const exportRes = await (await fetch(`${liveBase}/v1/admin/workbench/export-payload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conv1.id })
      })).json() as { ok: boolean; terminalCommand: string; exportPrompt: string };
      assert.equal(exportRes.ok, true);
      assert.equal(exportRes.terminalCommand, `agy --server -r ${conv1.id}`);
      assert.ok(exportRes.exportPrompt.includes("记住暗号 PINEAPPLE-88"));

      // Verify Desktop Workbench project creation, existing folder registration, directory browsing, @ context & / commands
      const wbRpc = async <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) => {
        const res = await fetch(`${liveBase}/v1/admin/workbench/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ method, params })
        });
        assert.equal(res.status, 200, `Workbench RPC ${method} should succeed`);
        const json = (await res.json()) as { ok: boolean; result?: T; error?: string };
        assert.equal(json.ok, true, `Workbench RPC ${method} returned error: ${json.error}`);
        return json.result as T;
      };

      const tempProjectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-wb-proj-root-"));
      const existingDir = path.join(tempProjectsRoot, "existing-project");
      fs.mkdirSync(path.join(existingDir, "src", "components"), { recursive: true });
      fs.writeFileSync(path.join(existingDir, "src", "components", "Button.tsx"), "export const Button = () => null;\n");
      fs.writeFileSync(path.join(existingDir, "AGENTS.md"), "# Project Rules\nAlways test.\n");

      try {
        const browseRes = await wbRpc<{
          currentPath: string;
          directories: Array<{ name: string; path: string }>;
        }>("BrowseHostDirectories", { path: tempProjectsRoot });
        assert.equal(fs.realpathSync(browseRes.currentPath), fs.realpathSync(tempProjectsRoot));
        assert.ok(browseRes.directories.some((d) => d.name === "existing-project"));

        const regRes = await wbRpc<{ project: { id: string; name: string; rootPath: string } }>("RegisterProject", {
          rootPath: existingDir
        });
        assert.equal(regRes.project.name, "existing-project");

        const createdRes = await wbRpc<{ project: { id: string; name: string; rootPath: string } }>("CreateProject", {
          parentDir: tempProjectsRoot,
          name: "brand-new-app",
          initGit: true
        });
        assert.equal(createdRes.project.name, "brand-new-app");
        assert.ok(fs.existsSync(path.join(createdRes.project.rootPath, ".git")), "CreateProject with initGit should initialize .git");

        // @ context search returns files, folders, and workspace rules
        const fileSearch = await wbRpc<{ items: Array<{ kind: string; title: string; value: string }> }>(
          "SearchWorkspaceContext",
          { projectId: regRes.project.id, query: "Button", category: "file" }
        );
        assert.ok(fileSearch.items.some((i) => i.kind === "file" && i.value.includes("Button.tsx")));

        const folderSearch = await wbRpc<{ items: Array<{ kind: string; title: string; value: string }> }>(
          "SearchWorkspaceContext",
          { projectId: regRes.project.id, query: "components", category: "folder" }
        );
        assert.ok(folderSearch.items.some((i) => i.kind === "folder" && i.value.includes("components")));

        const ruleSearch = await wbRpc<{ items: Array<{ kind: string; title: string; value: string }> }>(
          "SearchWorkspaceContext",
          { projectId: regRes.project.id, query: "AGENTS", category: "rule" }
        );
        assert.ok(ruleSearch.items.some((i) => i.kind === "rule" && i.title.includes("AGENTS.md")));

        // / slash commands returns built-in workflows
        const slashRes = await wbRpc<{ slashCommands: Array<{ command: string; category: string }> }>(
          "ListSlashCommands",
          { projectId: regRes.project.id }
        );
        assert.ok(slashRes.slashCommands.some((s) => s.command === "/plan"));

        // Verify SendPrompt via workbench RPC forwards structured @ references to ACP
        const refSend = await wbRpc<{ accepted: boolean }>("SendPrompt", {
          conversationId: conv1.id,
          clientMsgId: "wb_ref_turn_4",
          text: "@Button.tsx 请检查组件实现",
          references: [
            { kind: "file", value: "src/components/Button.tsx", displayLabel: "@Button.tsx" },
            { kind: "mcp", value: "mcp:agy-go_relay", displayLabel: "@agy-go_relay" }
          ]
        });
        assert.equal(refSend.accepted, true);
        const evts4 = await waitForIdle(conv1.id, (evts) =>
          evts.some((e) => e.payload.type === "textDelta" && e.payload.delta.includes("TURNS=4"))
        );
        assert.ok(
          evts4.some(
            (e) =>
              e.payload.type === "textDelta" &&
              e.payload.delta.includes("[file] @Button.tsx (src/components/Button.tsx)") &&
              e.payload.delta.includes("[mcp] @agy-go_relay (mcp:agy-go_relay)")
          ),
          "Structured @ references must be injected into ACP prompt"
        );
      } finally {
        fs.rmSync(tempProjectsRoot, { recursive: true, force: true });
      }

      // Verify MCP server exposes global + aux_pane entrypoints, Finder picker, and serves built HTML resource
      const { execFileSync } = await import("node:child_process");
      const mcpBin = path.resolve(process.cwd(), "..", "antigravity-plugin", "bin", "mcp-server.mjs");
      const mcpOut = execFileSync(process.execPath, [mcpBin], {
        input: [
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
          JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://agy-go/relay.html" } })
        ].join("\n") + "\n",
        env: { ...process.env, AGY_BRIDGE_URL: liveBase },
        encoding: "utf8"
      });
      const mcpMsgs = mcpOut.trim().split("\n").map((l) => JSON.parse(l) as { id: number; result?: Record<string, unknown> });
      const toolsMsg = mcpMsgs.find((m) => m.id === 2);
      const tools = (toolsMsg?.result?.tools || []) as Array<{ name: string; _meta?: Record<string, unknown> }>;
      const entryTool = tools.find((t) => t.name === "open_agy_go_relay");
      assert.ok(entryTool, "MCP server must expose open_agy_go_relay entrypoint");
      assert.ok(tools.some((t) => t.name === "agy_go_workspace_snapshot"));
      assert.ok(tools.some((t) => t.name === "agy_go_get_events"));
      assert.ok(tools.some((t) => t.name === "agy_go_pick_folder"));
      const resMsg = mcpMsgs.find((m) => m.id === 3);
      const contents = (resMsg?.result?.contents || []) as Array<{ mimeType: string; text: string }>;
      assert.equal(contents[0]?.mimeType, "text/html;profile=mcp-app");
      assert.ok(contents[0]?.text.includes("Agy Go"));

      await liveServer.adapter.deleteInCliServer(convB.id);
      assert.ok(cliServerDeletes.includes(convB.id));
    } finally {
      await liveServer.stop();
      await new Promise<void>((resolve) => mockCliServer.close(() => resolve()));
      fs.rmSync(liveTmpData, { recursive: true, force: true });
      fs.rmSync(liveTmpAppData, { recursive: true, force: true });
      fs.rmSync(mockWsA, { recursive: true, force: true });
      fs.rmSync(mockWsB, { recursive: true, force: true });
    }
  });

  it("persists desktopPluginIconStyle settings, syncs plugin logo.svg, and rejects invalid styles safely", async () => {
    const iconTmpData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-icon-data-"));
    const iconTmpPlugin = fs.mkdtempSync(path.join(os.tmpdir(), "agy-icon-plugin-"));
    fs.mkdirSync(path.join(iconTmpPlugin, "assets"), { recursive: true });
    const iconServer = new AgyBridgeServer({
      port: 0,
      dataDir: iconTmpData,
      pluginDir: iconTmpPlugin,
      workspaces: [path.resolve(process.cwd(), "..")],
      demoMode: true
    });
    try {
      const { port } = await iconServer.start();
      const url = `http://127.0.0.1:${port}`;
      const wbRpc = async (method: string, params: Record<string, unknown> = {}) => {
        const res = await fetch(`${url}/v1/admin/workbench/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ method, params })
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
        assert.equal(json.ok, true, json.error);
        return json.result!;
      };

      const initial = (await wbRpc("GetHostSettings")) as { settings: { desktopPluginIconStyle: string } };
      assert.equal(initial.settings.desktopPluginIconStyle, "color");

      for (const [style, expectedMarker] of [
        ["monochrome", "#22252C"],
        ["dark", "#171E2E"],
        ["indigo", "#3F6CF7"],
        ["minimal", "agy_plugin_minimal"],
        ["color", "#F5F7FC"]
      ] as const) {
        const updated = (await wbRpc("UpdateHostSettings", {
          settings: { desktopPluginIconStyle: style }
        })) as {
          settings: { desktopPluginIconStyle: string };
          pluginIconSynced: boolean;
          pluginIconPath: string;
        };
        assert.equal(updated.settings.desktopPluginIconStyle, style);
        assert.equal(updated.pluginIconSynced, true);
        assert.equal(updated.pluginIconPath, path.join(iconTmpPlugin, "assets", "logo.svg"));

        const writtenSvg = fs.readFileSync(path.join(iconTmpPlugin, "assets", "logo.svg"), "utf8");
        assert.ok(writtenSvg.startsWith("<svg "), `logo.svg for ${style} must be valid SVG`);
        assert.ok(writtenSvg.includes(expectedMarker), `logo.svg for ${style} must include ${expectedMarker}`);
      }

      // Invalid style falls back safely to "color"
      const fallback = (await wbRpc("UpdateHostSettings", {
        settings: { desktopPluginIconStyle: "unknown-rainbow" }
      })) as { settings: { desktopPluginIconStyle: string } };
      assert.equal(fallback.settings.desktopPluginIconStyle, "color");

      // Snapshot and wait-workspace both expose current hostSettings
      const snapRes = await fetch(`${url}/v1/admin/workbench/snapshot`);
      const snapJson = (await snapRes.json()) as { ok: boolean; hostSettings?: { desktopPluginIconStyle: string } };
      assert.equal(snapJson.ok, true);
      assert.equal(snapJson.hostSettings?.desktopPluginIconStyle, "color");
    } finally {
      await iconServer.stop();
      fs.rmSync(iconTmpData, { recursive: true, force: true });
      fs.rmSync(iconTmpPlugin, { recursive: true, force: true });
    }
  });
});
