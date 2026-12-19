import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import type { PairedDevice, RiskLevel } from "./types.ts";

export interface HostIdentity {
  hostId: string;
  hostName: string;
  x25519PublicKeyBase64: string;
  x25519PrivateKeyPem: string;
  spkiSha256: string;
  tlsCertPem?: string;
  tlsKeyPem?: string;
  relayChannelId: string;
}

export interface PairingTicket {
  secret: string;
  code: string;
  expiresAtMs: number;
  consumed: boolean;
}

function isIPv4Address(value: string): boolean {
  const parts = value.trim().split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

export function resolveFriendlyHostName(): string {
  if (process.platform === "darwin") {
    try {
      const name = execFileSync("scutil", ["--get", "ComputerName"], {
        encoding: "utf8",
        timeout: 1200,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      if (name && !isIPv4Address(name)) return name;
    } catch {
      // fallback below
    }
  }
  return os.hostname().replace(/\.local$/, "") || "Mac";
}

export class SecurityManager {
  private readonly dataDir: string;
  private readonly identityPath: string;
  private readonly devicesPath: string;
  public readonly identity: HostIdentity;
  private devices: Map<string, PairedDevice> = new Map();
  private activeTicket: PairingTicket | null = null;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.identityPath = path.join(dataDir, "host-identity.json");
    this.devicesPath = path.join(dataDir, "paired-devices.json");
    this.identity = this.loadOrCreateIdentity();
    this.loadDevices();
  }

  private loadOrCreateIdentity(): HostIdentity {
    if (fs.existsSync(this.identityPath)) {
      const parsed = JSON.parse(fs.readFileSync(this.identityPath, "utf8")) as HostIdentity;
      if (parsed.hostId && parsed.x25519PublicKeyBase64 && parsed.spkiSha256) {
        if (!parsed.hostName || isIPv4Address(parsed.hostName)) {
          const friendly = resolveFriendlyHostName();
          if (friendly && friendly !== parsed.hostName) {
            parsed.hostName = friendly;
            try {
              fs.writeFileSync(this.identityPath, JSON.stringify(parsed, null, 2), { mode: 0o600 });
            } catch {
              // ignore non-writable identity dir
            }
          }
        }
        return parsed;
      }
    }

    const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
    const rawPubDer = publicKey.export({ type: "spki", format: "der" });
    // Last 32 bytes of X25519 SPKI DER are the raw Curve25519 public key (compatible with Apple CryptoKit)
    const rawPub32 = rawPubDer.subarray(rawPubDer.length - 32);
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    let tlsCertPem: string | undefined;
    let tlsKeyPem: string | undefined;
    let spkiSha256 = crypto.createHash("sha256").update(rawPubDer).digest("base64");

    // Try generating self-signed TLS certificate via openssl for LAN TLS 1.3 + SPKI Pinning
    try {
      const keyFile = path.join(this.dataDir, "lan-tls.key");
      const certFile = path.join(this.dataDir, "lan-tls.crt");
      execFileSync("openssl", [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-keyout", keyFile, "-out", certFile,
        "-days", "1825", "-nodes",
        "-subj", `/CN=${os.hostname()}`,
        "-addext", `subjectAltName=DNS:localhost,DNS:${os.hostname()},IP:127.0.0.1`
      ], { stdio: "ignore" });
      tlsKeyPem = fs.readFileSync(keyFile, "utf8");
      tlsCertPem = fs.readFileSync(certFile, "utf8");
      fs.chmodSync(keyFile, 0o600);
      const x509 = new crypto.X509Certificate(tlsCertPem);
      const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
      spkiSha256 = crypto.createHash("sha256").update(spkiDer).digest("base64");
    } catch {
      // Fallback: HTTP mode allowed on loopback / Tailscale Serve TLS termination
    }

    const identity: HostIdentity = {
      hostId: `agy-${crypto.randomBytes(6).toString("hex")}`,
      hostName: resolveFriendlyHostName(),
      x25519PublicKeyBase64: rawPub32.toString("base64"),
      x25519PrivateKeyPem: privPem,
      spkiSha256,
      tlsCertPem,
      tlsKeyPem,
      relayChannelId: crypto.randomBytes(16).toString("hex")
    };

    fs.writeFileSync(this.identityPath, JSON.stringify(identity, null, 2), { mode: 0o600 });
    return identity;
  }

  private loadDevices(): void {
    if (!fs.existsSync(this.devicesPath)) return;
    try {
      const list = JSON.parse(fs.readFileSync(this.devicesPath, "utf8")) as PairedDevice[];
      for (const dev of list) {
        this.devices.set(dev.authToken, dev);
      }
    } catch {
      this.devices.clear();
    }
  }

  private saveDevices(): void {
    fs.writeFileSync(
      this.devicesPath,
      JSON.stringify([...this.devices.values()], null, 2),
      { mode: 0o600 }
    );
  }

  public createPairingTicket(ttlMs = 300_000): PairingTicket {
    const code = String(crypto.randomInt(100000, 1000000));
    const ticket: PairingTicket = {
      secret: crypto.randomBytes(24).toString("base64url"),
      code,
      expiresAtMs: Date.now() + ttlMs,
      consumed: false
    };
    this.activeTicket = ticket;
    return ticket;
  }

  public getActiveTicket(): PairingTicket {
    if (!this.activeTicket || this.activeTicket.consumed || Date.now() > this.activeTicket.expiresAtMs) {
      return this.createPairingTicket();
    }
    return this.activeTicket;
  }

  private safeEqual(expected: string, provided: string): boolean {
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(provided, "utf8");
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  public pairDevice(params: {
    pairingSecret?: string;
    pairingCode?: string;
    clientId: string;
    clientName: string;
    publicKeyBase64: string;
    allowDevBypass?: boolean;
  }): PairedDevice {
    const ticket = this.activeTicket;
    const normalizedSecret = (params.pairingSecret || "").trim();
    const normalizedCode = (params.pairingCode || "").replace(/\s|-/g, "");
    const notExpired = Boolean(ticket && !ticket.consumed && Date.now() <= ticket.expiresAtMs);
    const validSecret = Boolean(notExpired && ticket && normalizedSecret && this.safeEqual(ticket.secret, normalizedSecret));
    const validCode = Boolean(notExpired && ticket && normalizedCode && this.safeEqual(ticket.code, normalizedCode));
    const validTicket = validSecret || validCode;

    if (!validTicket && !params.allowDevBypass) {
      throw new Error("Invalid or expired pairing code");
    }
    if (ticket && validTicket) {
      ticket.consumed = true;
    }

    // Remove existing registration for same clientId
    for (const [token, existing] of this.devices.entries()) {
      if (existing.clientId === params.clientId) {
        this.devices.delete(token);
      }
    }

    const authToken = `agy_tok_${crypto.randomBytes(32).toString("base64url")}`;
    const now = Date.now();
    const device: PairedDevice = {
      clientId: params.clientId,
      clientName: params.clientName || "iOS Device",
      publicKeyBase64: params.publicKeyBase64,
      authToken,
      pairedAtMs: now,
      lastSeenMs: now
    };
    this.devices.set(authToken, device);
    this.saveDevices();
    return device;
  }

  public authenticateToken(token: string | undefined): PairedDevice | null {
    if (!token) return null;
    const dev = this.devices.get(token);
    if (!dev) return null;
    dev.lastSeenMs = Date.now();
    return dev;
  }

  public listDevices(): Omit<PairedDevice, "authToken">[] {
    return [...this.devices.values()].map(({ authToken: _t, ...rest }) => rest);
  }

  public revokeDevice(clientId: string): boolean {
    let removed = false;
    for (const [token, dev] of this.devices.entries()) {
      if (dev.clientId === clientId) {
        this.devices.delete(token);
        removed = true;
      }
    }
    if (removed) this.saveDevices();
    return removed;
  }

  public registerApnsToken(authToken: string, apnsToken: string): boolean {
    const dev = this.devices.get(authToken);
    if (!dev) return false;
    dev.apnsToken = apnsToken;
    this.saveDevices();
    return true;
  }

  // E2EE Envelope encryption compatible with Apple CryptoKit (X25519 + HKDF-SHA256 + ChaCha20-Poly1305)
  public deriveSharedKey(peerRawPublicKeyBase64: string): Buffer {
    const rawPeer = Buffer.from(peerRawPublicKeyBase64, "base64");
    const x25519SpkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
    const peerPub = crypto.createPublicKey({
      key: Buffer.concat([x25519SpkiPrefix, rawPeer]),
      format: "der",
      type: "spki"
    });
    const privKey = crypto.createPrivateKey(this.identity.x25519PrivateKeyPem);
    const sharedSecret = crypto.diffieHellman({ privateKey: privKey, publicKey: peerPub });
    return Buffer.from(
      crypto.hkdfSync("sha256", sharedSecret, Buffer.from("agy-go-e2ee-salt-v1"), Buffer.from("agy-go-chacha-key"), 32)
    );
  }

  public encryptE2EE(peerRawPublicKeyBase64: string, plaintext: Buffer | string): {
    nonce: string;
    ciphertext: string;
    tag: string;
  } {
    const key = this.deriveSharedKey(peerRawPublicKeyBase64);
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    const encrypted = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      nonce: nonce.toString("base64"),
      ciphertext: encrypted.toString("base64"),
      tag: tag.toString("base64")
    };
  }

  public decryptE2EE(peerRawPublicKeyBase64: string, box: {
    nonce: string;
    ciphertext: string;
    tag: string;
  }): Buffer {
    const key = this.deriveSharedKey(peerRawPublicKeyBase64);
    const decipher = crypto.createDecipheriv("chacha20-poly1305", key, Buffer.from(box.nonce, "base64"), {
      authTagLength: 16
    });
    decipher.setAuthTag(Buffer.from(box.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(box.ciphertext, "base64")), decipher.final()]);
  }
}

export function classifyRisk(toolName: string, commandOrTarget: string): {
  riskLevel: RiskLevel;
  requireBiometric: boolean;
} {
  const lower = `${toolName} ${commandOrTarget}`.toLowerCase();
  const highPatterns = [
    /\brm\s+-[a-z]*r[a-z]*f/,
    /\bsudo\b/,
    /\bgit\s+push\b.*--force/,
    /\bgit\s+reset\s+--hard/,
    /\bdrop\s+table\b/,
    /\bkubectl\s+(delete|apply)\b/,
    /\bterraform\s+(destroy|apply)\b/,
    /\bcurl\b.*\|\s*(sh|bash|zsh)/,
    /\/etc\/|\/usr\/|~\/\.ssh|\.env\.prod/
  ];
  for (const pattern of highPatterns) {
    if (pattern.test(lower)) {
      return { riskLevel: "RISK_LEVEL_HIGH", requireBiometric: true };
    }
  }

  const mediumPatterns = [
    /\b(run_command|shell|terminal|bash|zsh)\b/,
    /\b(write_file|edit_file|delete_file)\b/,
    /\b(npm|pnpm|yarn|brew|pip|cargo|git\s+commit|git\s+push)\b/
  ];
  for (const pattern of mediumPatterns) {
    if (pattern.test(lower)) {
      return { riskLevel: "RISK_LEVEL_MEDIUM", requireBiometric: false };
    }
  }

  return { riskLevel: "RISK_LEVEL_LOW", requireBiometric: false };
}
