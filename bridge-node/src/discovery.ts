import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import os from "node:os";

export class HostDiscoveryAndPower {
  private bonjourProc: ChildProcess | null = null;
  private caffeinateProc: ChildProcess | null = null;
  private keepAwakeActive = false;

  public startBonjour(serviceName: string, port: number, txtRecords: Record<string, string>): void {
    if (process.platform !== "darwin") return;
    this.stopBonjour();
    const args = ["-R", serviceName, "_agy-remote._tcp", "local.", String(port)];
    for (const [k, v] of Object.entries(txtRecords)) {
      args.push(`${k}=${v}`);
    }
    try {
      const child = spawn("dns-sd", args, { stdio: "ignore", detached: false });
      child.on("error", () => {
        if (this.bonjourProc === child) this.bonjourProc = null;
      });
      this.bonjourProc = child;
    } catch {
      this.bonjourProc = null;
    }
  }

  public stopBonjour(): void {
    if (this.bonjourProc) {
      try {
        this.bonjourProc.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.bonjourProc = null;
    }
  }

  public setKeepAwake(enabled: boolean): boolean {
    if (process.platform !== "darwin") {
      this.keepAwakeActive = false;
      return false;
    }
    if (enabled && !this.caffeinateProc) {
      try {
        this.caffeinateProc = spawn("caffeinate", ["-di", "-w", String(process.pid)], { stdio: "ignore" });
        this.keepAwakeActive = true;
      } catch {
        this.keepAwakeActive = false;
      }
    } else if (!enabled && this.caffeinateProc) {
      try {
        this.caffeinateProc.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.caffeinateProc = null;
      this.keepAwakeActive = false;
    }
    return this.keepAwakeActive;
  }

  public isKeepAwakeActive(): boolean {
    return this.keepAwakeActive;
  }

  public detectLanIp(): string {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name] || []) {
        if (iface.family === "IPv4" && !iface.internal && !iface.address.startsWith("100.")) {
          return iface.address;
        }
      }
    }
    return "127.0.0.1";
  }

  public detectTailscaleHostname(): string | undefined {
    // Fast non-blocking check via 100.64.0.0/10 Tailscale CGNAT interface or env override
    if (process.env.AGY_TAILSCALE_HOSTNAME) {
      return process.env.AGY_TAILSCALE_HOSTNAME;
    }
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const iface of list || []) {
        if (iface.family === "IPv4" && iface.address.startsWith("100.")) {
          return iface.address;
        }
      }
    }
    return undefined;
  }

  public stopAll(): void {
    this.stopBonjour();
    this.setKeepAwake(false);
  }
}
