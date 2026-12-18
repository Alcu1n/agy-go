import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AgyRelayServer } from "../src/server.ts";
import { AgyBridgeServer } from "../../bridge-node/src/server.ts";

describe("Zero-Knowledge E2EE Relay <-> Host Bridge E2E", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-relay-e2e-"));
  const relay = new AgyRelayServer();
  let bridge: AgyBridgeServer;

  after(async () => {
    await bridge?.stop();
    await relay.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("relays X25519 + ChaCha20-Poly1305 encrypted RPC end-to-end without plaintext exposure", async () => {
    const relayPort = await relay.start(0);
    const relayUrl = `http://127.0.0.1:${relayPort}`;

    bridge = new AgyBridgeServer({
      port: 0,
      dataDir: tmpDir,
      workspaces: [path.resolve(process.cwd(), "..")],
      relayUrl,
      demoMode: true
    });
    await bridge.start();

    // Give host bridge a tick to register on relay
    await new Promise((r) => setTimeout(r, 800));

    // Client generates its own X25519 keypair
    const clientKeys = crypto.generateKeyPairSync("x25519");
    const pubDer = clientKeys.publicKey.export({ type: "spki", format: "der" });
    const clientRawPubBase64 = pubDer.subarray(pubDer.length - 32).toString("base64");

    // Derive shared key with Host's public key
    const hostPubRaw = Buffer.from(bridge.security.identity.x25519PublicKeyBase64, "base64");
    const spkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
    const hostPub = crypto.createPublicKey({ key: Buffer.concat([spkiPrefix, hostPubRaw]), format: "der", type: "spki" });
    const shared = crypto.diffieHellman({ privateKey: clientKeys.privateKey, publicKey: hostPub });
    const symKey = Buffer.from(
      crypto.hkdfSync("sha256", shared, Buffer.from("agy-go-e2ee-salt-v1"), Buffer.from("agy-go-chacha-key"), 32)
    );

    const plaintextRpc = JSON.stringify({ method: "Handshake", body: { clientId: "ios_remote_5g" } });
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("chacha20-poly1305", symKey, nonce, { authTagLength: 16 });
    const ciphertext = Buffer.concat([cipher.update(plaintextRpc, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();

    const channelId = bridge.security.identity.relayChannelId;
    const res = await fetch(`${relayUrl}/v1/relay/${channelId}/client/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clientPublicKey: clientRawPubBase64,
        box: {
          nonce: nonce.toString("base64"),
          ciphertext: ciphertext.toString("base64"),
          tag: tag.toString("base64")
        }
      })
    });
    assert.equal(res.status, 200);
    const payload = (await res.json()) as { box: { nonce: string; ciphertext: string; tag: string } };

    // Decrypt host's E2EE response on client
    const decipher = crypto.createDecipheriv("chacha20-poly1305", symKey, Buffer.from(payload.box.nonce, "base64"), {
      authTagLength: 16
    });
    decipher.setAuthTag(Buffer.from(payload.box.tag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(payload.box.ciphertext, "base64")),
      decipher.final()
    ]).toString("utf8");
    const parsed = JSON.parse(decrypted) as { ok: boolean; result: { hostId: string; capabilities: string[] } };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.hostId, bridge.security.identity.hostId);
    assert.ok(parsed.result.capabilities.includes("acp"));
  });
});
