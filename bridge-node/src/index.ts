import path from "node:path";
import { AgyBridgeServer, defaultDataDir } from "./server.ts";

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  const command = args[0] && !args[0].startsWith("--") ? args[0] : "start";
  const opts: Record<string, string | boolean | string[]> = {
    port: "47831",
    tlsPort: "47832",
    dataDir: defaultDataDir(),
    workspaces: [] as string[],
    demo: false,
    devBypass: false
  };

  for (let i = command === args[0] ? 1 : 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--port" && args[i + 1]) opts.port = args[++i];
    else if (a === "--tls-port" && args[i + 1]) opts.tlsPort = args[++i];
    else if (a === "--no-tls") opts.tlsPort = "";
    else if (a === "--data-dir" && args[i + 1]) opts.dataDir = args[++i];
    else if (a === "--workspace" && args[i + 1]) (opts.workspaces as string[]).push(args[++i]);
    else if (a === "--relay-url" && args[i + 1]) opts.relayUrl = args[++i];
    else if (a === "--demo") opts.demo = true;
    else if (a === "--dev-bypass") opts.devBypass = true;
  }

  if ((opts.workspaces as string[]).length === 0) {
    (opts.workspaces as string[]).push(process.cwd());
  }
  return { command, opts };
}

async function main() {
  const { command, opts } = parseArgs(process.argv);

  if (command === "start") {
    const server = new AgyBridgeServer({
      port: parseInt(String(opts.port), 10) || 47831,
      tlsPort: opts.tlsPort ? parseInt(String(opts.tlsPort), 10) : undefined,
      dataDir: path.resolve(String(opts.dataDir)),
      workspaces: opts.workspaces as string[],
      demoMode: Boolean(opts.demo),
      relayUrl: opts.relayUrl ? String(opts.relayUrl) : undefined,
      allowDevBypassPairing: Boolean(opts.devBypass)
    });

    const bound = await server.start();
    const qr = server.getPairingQRPayload();

    console.log("┌──────────────────────────────────────────────────────────┐");
    console.log("│  Agy-Go Host Bridge Daemon                               │");
    console.log("└──────────────────────────────────────────────────────────┘");
    console.log(`  Host ID      : ${qr.hostId} (${qr.hostName})`);
    console.log(`  HTTP Endpoint: http://${qr.lanHost}:${bound.port}`);
    if (bound.tlsPort) {
      console.log(`  TLS 1.3 LAN  : https://${qr.lanHost}:${bound.tlsPort}`);
    }
    console.log(`  SPKI SHA-256 : ${qr.spkiSha256}`);
    console.log(`  Tailscale    : ${qr.tailscaleHostname || "(not detected)"}`);
    console.log(`  Mode         : ${opts.demo ? "Demo Interactive Stream" : "Antigravity CLI Single-Engine (Persistent ACP + Shared agy server)"}`);
    console.log(`  Workspaces   : ${(opts.workspaces as string[]).join(", ")}`);
    console.log(`  Pairing Code : ${qr.pairingCode || "------"} (5m one-time PIN)`);
    console.log(`  Deep Link    : ${qr.deepLink || ""}`);
    console.log("\n  Pairing QR Payload (paste or scan in Agy Go iOS):");
    console.log(`  ${JSON.stringify(qr)}\n`);

    const shutdown = async () => {
      console.log("\nShutting down Agy-Go Bridge...");
      await server.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "pair") {
    const port = parseInt(String(opts.port), 10) || 47831;
    const res = await fetch(`http://127.0.0.1:${port}/v1/pair/qr`);
    if (!res.ok) {
      console.error("Failed to fetch pairing QR from running bridge:", await res.text());
      process.exit(1);
    }
    console.log(JSON.stringify(await res.json(), null, 2));
    return;
  }

  if (command === "status" || command === "doctor") {
    const port = parseInt(String(opts.port), 10) || 47831;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    console.log(JSON.stringify(await res.json(), null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
