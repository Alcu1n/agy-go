import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import type { TerminalSession } from "./types.ts";

export interface TerminalChunk {
  terminalId: string;
  seq: number;
  dataBase64: string;
  text: string;
  exited: boolean;
  exitCode?: number;
}

interface ManagedTerminal {
  session: TerminalSession;
  proc: ChildProcess;
  ringBuffer: TerminalChunk[];
  nextSeq: number;
  listeners: Set<(chunk: TerminalChunk) => void>;
}

// Lightweight Python PTY wrapper (ships built-in on macOS/Linux) for real interactive TTY + window resize
const PYTHON_PTY_BRIDGE = `
import os, pty, select, sys, fcntl, termios, struct, signal, json

cols = int(sys.argv[1]) if len(sys.argv) > 1 else 80
rows = int(sys.argv[2]) if len(sys.argv) > 2 else 24
shell = os.environ.get("SHELL", "/bin/zsh")

pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    os.execvp(shell, [shell, "-l"])

def set_winsize(r, c):
    try:
        winsize = struct.pack("HHHH", r, c, 0, 0)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
        os.kill(pid, signal.SIGWINCH)
    except Exception:
        pass

set_winsize(rows, cols)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
buf = b""

while True:
    rlist, _, _ = select.select([fd, stdin_fd], [], [], 0.2)
    if fd in rlist:
        try:
            data = os.read(fd, 4096)
            if not data:
                break
            os.write(stdout_fd, data)
        except OSError:
            break
    if stdin_fd in rlist:
        try:
            chunk = os.read(stdin_fd, 4096)
            if not chunk:
                break
            buf += chunk
            while b"\\n" in buf:
                line, buf = buf.split(b"\\n", 1)
                if not line:
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                    kind = msg.get("t")
                    if kind == "d":
                        os.write(fd, msg.get("v", "").encode("utf-8"))
                    elif kind == "r":
                        set_winsize(int(msg.get("rows", 24)), int(msg.get("cols", 80)))
                    elif kind == "s":
                        sig = signal.SIGINT if msg.get("sig") == "SIGINT" else signal.SIGTERM
                        os.kill(pid, sig)
                except Exception:
                    os.write(fd, line + b"\\n")
        except OSError:
            break
`;

export class PtyManager {
  private readonly terminals: Map<string, ManagedTerminal> = new Map();
  private readonly maxBufferChunks = 800;

  public listTerminals(projectId?: string): TerminalSession[] {
    const all = [...this.terminals.values()].map((t) => ({ ...t.session }));
    return projectId ? all.filter((s) => s.projectId === projectId) : all;
  }

  public createTerminal(params: {
    projectId: string;
    cwd: string;
    title?: string;
    cols?: number;
    rows?: number;
  }): TerminalSession {
    const id = `term_${crypto.randomBytes(4).toString("hex")}`;
    const cwd = fs.existsSync(params.cwd) ? params.cwd : os.homedir();
    const cols = Math.max(30, Math.min(240, params.cols || 80));
    const rows = Math.max(10, Math.min(80, params.rows || 24));
    const session: TerminalSession = {
      id,
      projectId: params.projectId,
      title: params.title || `zsh · ${id.slice(-4)}`,
      cwd,
      running: true,
      cols,
      rows
    };

    const proc = spawn("python3", ["-u", "-c", PYTHON_PTY_BRIDGE, String(cols), String(rows)], {
      cwd,
      env: { ...process.env, TERM: "xterm-256color", LANG: "en_US.UTF-8" },
      stdio: ["pipe", "pipe", "pipe"]
    });

    const managed: ManagedTerminal = {
      session,
      proc,
      ringBuffer: [],
      nextSeq: 1,
      listeners: new Set()
    };

    const pushOutput = (buf: Buffer) => {
      const chunk: TerminalChunk = {
        terminalId: id,
        seq: managed.nextSeq++,
        dataBase64: buf.toString("base64"),
        text: buf.toString("utf8"),
        exited: false
      };
      managed.ringBuffer.push(chunk);
      if (managed.ringBuffer.length > this.maxBufferChunks) {
        managed.ringBuffer.shift();
      }
      for (const fn of managed.listeners) fn(chunk);
    };

    proc.stdout?.on("data", pushOutput);
    proc.stderr?.on("data", pushOutput);
    proc.on("exit", (code) => {
      managed.session.running = false;
      const chunk: TerminalChunk = {
        terminalId: id,
        seq: managed.nextSeq++,
        dataBase64: "",
        text: `\r\n[Process exited with code ${code ?? 0}]\r\n`,
        exited: true,
        exitCode: code ?? 0
      };
      managed.ringBuffer.push(chunk);
      for (const fn of managed.listeners) fn(chunk);
    });

    this.terminals.set(id, managed);
    return { ...session };
  }

  public getBuffer(terminalId: string, afterSeq = 0): TerminalChunk[] {
    const managed = this.terminals.get(terminalId);
    if (!managed) return [];
    return managed.ringBuffer.filter((c) => c.seq > afterSeq);
  }

  public subscribe(terminalId: string, listener: (chunk: TerminalChunk) => void): () => void {
    const managed = this.terminals.get(terminalId);
    if (!managed) return () => {};
    managed.listeners.add(listener);
    return () => managed.listeners.delete(listener);
  }

  public writeInput(terminalId: string, text: string): boolean {
    const managed = this.terminals.get(terminalId);
    if (!managed || !managed.session.running || !managed.proc.stdin?.writable) return false;
    managed.proc.stdin.write(`${JSON.stringify({ t: "d", v: text })}\n`);
    return true;
  }

  public resize(terminalId: string, cols: number, rows: number): boolean {
    const managed = this.terminals.get(terminalId);
    if (!managed || !managed.session.running || !managed.proc.stdin?.writable) return false;
    managed.session.cols = cols;
    managed.session.rows = rows;
    managed.proc.stdin.write(`${JSON.stringify({ t: "r", cols, rows })}\n`);
    return true;
  }

  public sendSignal(terminalId: string, sig: "SIGINT" | "SIGTERM"): boolean {
    const managed = this.terminals.get(terminalId);
    if (!managed || !managed.session.running || !managed.proc.stdin?.writable) return false;
    managed.proc.stdin.write(`${JSON.stringify({ t: "s", sig })}\n`);
    return true;
  }

  public closeAll(): void {
    for (const managed of this.terminals.values()) {
      try {
        managed.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.terminals.clear();
  }
}
