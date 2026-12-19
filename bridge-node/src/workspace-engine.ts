import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import type { ArtifactItem, DiffFileSummary, Project } from "./types.ts";
import type { EventStore } from "./event-store.ts";

export interface ContextSearchItem {
  kind: "file" | "folder" | "conversation" | "terminal" | "rule" | "mcp";
  value: string;
  title: string;
  subtitle: string;
}

export interface SlashCommandItem {
  command: string;
  title: string;
  description: string;
  category: string;
}

export type FilePreviewCategory = "code" | "markdown" | "image" | "html" | "svg" | "pdf" | "binary";

export interface WorkspaceFileEntry {
  name: string;
  relativePath: string;
  absolutePath: string;
  isDirectory: boolean;
  sizeBytes: number;
  modifiedAtMs: number;
  extension: string;
  language: string;
  category: FilePreviewCategory;
  gitStatus?: string;
}

export interface FilePreviewPayload {
  fileName: string;
  relativePath: string;
  absolutePath: string;
  projectId: string;
  mimeType: string;
  language: string;
  category: FilePreviewCategory;
  sizeBytes: number;
  lineCount: number;
  truncated: boolean;
  textContent?: string;
  base64Content?: string;
}

export const BUILTIN_SLASH_COMMANDS: SlashCommandItem[] = [
  { command: "/plan", title: "制定方案", description: "先做系统分析与分步计划再实施", category: "Workflow" },
  { command: "/goal", title: "长时自主目标", description: "持续执行并自检直到目标完全达成", category: "Workflow" },
  { command: "/boost", title: "深度思考与验证", description: "高推理深度、多角度审查与严格验证", category: "Workflow" },
  { command: "/review", title: "审阅当前 Diff", description: "分析工作区未提交变更并指出风险", category: "Code" },
  { command: "/test", title: "运行测试并修复", description: "执行项目测试套件并自动排查失败用例", category: "Code" },
  { command: "/compact", title: "压缩上下文", description: "总结当前会话历史以释放上下文窗口", category: "Session" },
  { command: "/usage", title: "查看模型配额", description: "查询当前账号计划的额度与用量", category: "Account" },
  { command: "/swarm", title: "启动多代理协作", description: "编排多个并行子代理协同攻克复杂任务", category: "Agents" }
];

export interface DesktopConversationSummaryRow {
  conversationId: string;
  projectId: string;
  workspacePath: string;
  title: string;
  preview: string;
  status: string;
  lastModifiedMs: number;
  parentConversationId: string;
  groupId: string;
}

const IGNORE_DIRS = new Set([
  ".git", "node_modules", ".build", "DerivedData", ".swiftpm", "dist", "build", "target", ".next", "__pycache__", ".venv"
]);

export class WorkspaceEngine {
  private readonly store: EventStore;
  public readonly appDataDir: string;
  public readonly bridgeDataDir: string;

  constructor(store: EventStore, appDataDir?: string, bridgeDataDir?: string) {
    this.store = store;
    this.appDataDir = appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity");
    this.bridgeDataDir = bridgeDataDir || process.env.AGY_BRIDGE_DATA_DIR || path.join(os.homedir(), ".agy-go-bridge");
  }

  public registerWorkspace(rootPath: string, explicitId?: string, explicitName?: string): Project {
    const resolved = rootPath ? path.resolve(rootPath) : "";
    const name = explicitName || (resolved ? path.basename(resolved) : "自由对话 (Scratchpad)");
    const id = explicitId || `proj_${Buffer.from(resolved || name).toString("base64url").slice(0, 16)}`;
    const gitInfo = resolved && fs.existsSync(resolved)
      ? this.inspectGit(resolved)
      : { branch: "scratchpad", dirtyCount: 0 };
    const project: Project = {
      id,
      name,
      rootPath: resolved,
      gitBranch: gitInfo.branch,
      dirtyFileCount: gitInfo.dirtyCount,
      lastActiveMs: Date.now()
    };
    this.store.upsertProject(project);
    return project;
  }

  /**
   * Synchronizes real desktop Antigravity 2.0 project folders and conversation metadata
   * directly from read-only `~/.gemini/antigravity/conversation_summaries.db`.
   */
  public syncDesktopProjectsFromDb(): DesktopConversationSummaryRow[] {
    const dbPath = path.join(this.appDataDir, "conversation_summaries.db");
    if (!fs.existsSync(dbPath)) return [];

    let desktopDb: DatabaseSync | null = null;
    try {
      desktopDb = new DatabaseSync(dbPath, { readOnly: true });
      const rows = desktopDb.prepare(`
        SELECT conversation_id, project_id, workspace_uris, title, preview, status,
               last_modified_time, parent_conversation_id, group_id
        FROM conversation_summaries
        WHERE parent_conversation_id = '' OR parent_conversation_id IS NULL
        ORDER BY last_modified_time DESC
        LIMIT 120
      `).all() as Record<string, unknown>[];

      const projectNameLookup = new Map<string, string>();
      try {
        const ftsRows = desktopDb.prepare(`
          SELECT DISTINCT project, workspace FROM conversations_fts WHERE project != ''
        `).all() as Record<string, unknown>[];
        for (const r of ftsRows) {
          const ws = String(r.workspace || "");
          const proj = String(r.project || "");
          if (ws && proj) projectNameLookup.set(decodeURIComponent(ws), proj);
        }
      } catch {
        // FTS optional
      }

      const seenProjects = new Map<string, { rootPath: string; name: string; lastActiveMs: number }>();
      const rootPathToRealProjectId = new Map<string, string>();
      const parsedRows: DesktopConversationSummaryRow[] = [];

      // Pass 1: discover real desktop project folders keyed by workspace rootPath
      for (const r of rows) {
        const rawProjectId = String(r.project_id || "").trim();
        if (!rawProjectId || rawProjectId === "default-cli-project" || rawProjectId === "outside-of-project") continue;
        const workspacePath = extractFirstWorkspacePath(String(r.workspace_uris || ""));
        if (workspacePath && !rootPathToRealProjectId.has(workspacePath)) {
          rootPathToRealProjectId.set(workspacePath, rawProjectId);
        }
      }

      // Pass 2: collect conversations, mapping ACP/CLI sessions sharing a known desktop workspace into that project
      for (const r of rows) {
        const rawProjectId = String(r.project_id || "").trim();
        const workspacePath = extractFirstWorkspacePath(String(r.workspace_uris || ""));
        const modMs = parseSqliteTimestamp(String(r.last_modified_time || ""));

        let resolvedProjectId = rawProjectId;
        if (!resolvedProjectId || resolvedProjectId === "default-cli-project") {
          const matchedRealId = workspacePath ? rootPathToRealProjectId.get(workspacePath) : undefined;
          if (!matchedRealId) continue;
          resolvedProjectId = matchedRealId;
        }

        const isOutside = resolvedProjectId === "outside-of-project" || !workspacePath;

        const projId = isOutside ? "outside-of-project" : resolvedProjectId;
        const projName = isOutside
          ? "Scratchpad · 自由对话"
          : (projectNameLookup.get(path.basename(workspacePath)) || path.basename(workspacePath) || resolvedProjectId.slice(0, 8));

        const prev = seenProjects.get(projId);
        if (!prev || modMs > prev.lastActiveMs) {
          seenProjects.set(projId, {
            rootPath: isOutside ? "" : workspacePath,
            name: projName,
            lastActiveMs: modMs
          });
        }

        parsedRows.push({
          conversationId: String(r.conversation_id),
          projectId: projId,
          workspacePath,
          title: String(r.title || "").trim() || "未命名对话",
          preview: String(r.preview || "").trim(),
          status: String(r.status || ""),
          lastModifiedMs: modMs,
          parentConversationId: String(r.parent_conversation_id || ""),
          groupId: String(r.group_id || "")
        });
      }

      for (const [projId, info] of seenProjects.entries()) {
        const gitInfo = info.rootPath && fs.existsSync(info.rootPath)
          ? this.inspectGit(info.rootPath)
          : { branch: projId === "outside-of-project" ? "global" : "local", dirtyCount: 0 };
        this.store.upsertProject({
          id: projId,
          name: info.name,
          rootPath: info.rootPath,
          gitBranch: gitInfo.branch,
          dirtyFileCount: gitInfo.dirtyCount,
          lastActiveMs: info.lastActiveMs
        });
      }

      return parsedRows;
    } catch {
      return [];
    } finally {
      try {
        desktopDb?.close();
      } catch {
        // ignore
      }
    }
  }

  public refreshProjects(): Project[] {
    this.syncDesktopProjectsFromDb();
    const projects = this.store.listProjects();
    return projects.map((p) => {
      if (!p.rootPath || !fs.existsSync(p.rootPath)) return p;
      const gitInfo = this.inspectGit(p.rootPath);
      const updated: Project = {
        ...p,
        gitBranch: gitInfo.branch,
        dirtyFileCount: gitInfo.dirtyCount
      };
      this.store.upsertProject(updated);
      return updated;
    });
  }

  private inspectGit(cwd: string): { branch: string; dirtyCount: number } {
    try {
      const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim() || "main";
      const status = execFileSync("git", ["status", "--porcelain"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
      const dirtyCount = status.split("\n").filter((l) => l.trim().length > 0).length;
      return { branch, dirtyCount };
    } catch {
      return { branch: "folder", dirtyCount: 0 };
    }
  }

  public getWorkspaceDiff(projectId: string): {
    branch: string;
    files: DiffFileSummary[];
    totalInsertions: number;
    totalDeletions: number;
  } {
    const project = this.store.getProject(projectId);
    if (!project || !project.rootPath || !fs.existsSync(project.rootPath)) {
      return { branch: "main", files: [], totalInsertions: 0, totalDeletions: 0 };
    }

    const cwd = project.rootPath;
    const gitInfo = this.inspectGit(cwd);
    const files: DiffFileSummary[] = [];
    let totalInsertions = 0;
    let totalDeletions = 0;

    try {
      const numstat = execFileSync("git", ["diff", "--numstat", "HEAD"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
      const statMap = new Map<string, { ins: number; del: number }>();
      for (const line of numstat.split("\n")) {
        const parts = line.split("\t");
        if (parts.length >= 3) {
          const ins = parts[0] === "-" ? 0 : parseInt(parts[0], 10) || 0;
          const del = parts[1] === "-" ? 0 : parseInt(parts[1], 10) || 0;
          statMap.set(parts[2], { ins, del });
        }
      }

      const porcelain = execFileSync("git", ["status", "--porcelain"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
      for (const raw of porcelain.split("\n")) {
        if (!raw.trim()) continue;
        const code = raw.slice(0, 2).trim();
        const filePath = raw.slice(3).trim();
        const status: DiffFileSummary["status"] =
          code.includes("?") ? "?" :
          code.includes("A") ? "A" :
          code.includes("D") ? "D" :
          code.includes("R") ? "R" : "M";

        let ins = statMap.get(filePath)?.ins ?? 0;
        let del = statMap.get(filePath)?.del ?? 0;
        if (status === "?" && ins === 0) {
          const full = path.join(cwd, filePath);
          if (fs.existsSync(full) && fs.statSync(full).isFile()) {
            try {
              const content = fs.readFileSync(full, "utf8");
              ins = content.split("\n").length;
            } catch {
              // Binary
            }
          }
        }
        totalInsertions += ins;
        totalDeletions += del;
        files.push({ path: filePath, status, insertions: ins, deletions: del });
      }
    } catch {
      const entries = this.walkFiles(cwd, 40);
      for (const rel of entries.slice(0, 14)) {
        const full = path.join(cwd, rel);
        let lines = 0;
        try {
          lines = fs.readFileSync(full, "utf8").split("\n").length;
        } catch {
          lines = 0;
        }
        totalInsertions += lines;
        files.push({ path: rel, status: "A", insertions: lines, deletions: 0 });
      }
    }

    return { branch: gitInfo.branch, files, totalInsertions, totalDeletions };
  }

  public getFileDiff(projectId: string, filePath: string): {
    filePath: string;
    language: string;
    unifiedDiff: string;
  } {
    const project = this.store.getProject(projectId);
    const language = detectLanguage(filePath);
    if (!project || !project.rootPath || !fs.existsSync(project.rootPath)) {
      return { filePath, language, unifiedDiff: "" };
    }
    const cwd = project.rootPath;
    const safeFull = path.resolve(cwd, filePath);
    if (!safeFull.startsWith(path.resolve(cwd))) {
      throw new Error("Path escapes workspace root");
    }

    try {
      const diff = execFileSync("git", ["diff", "--unified=3", "HEAD", "--", filePath], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
      if (diff.trim().length > 0) {
        return { filePath, language, unifiedDiff: diff };
      }
    } catch {
      // Fallback for non-git or untracked files
    }

    if (fs.existsSync(safeFull) && fs.statSync(safeFull).isFile()) {
      const lines = fs.readFileSync(safeFull, "utf8").split("\n").slice(0, 400);
      const header = `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n`;
      const body = lines.map((l) => `+${l}`).join("\n");
      return { filePath, language, unifiedDiff: header + body };
    }

    return { filePath, language, unifiedDiff: "" };
  }

  public searchContext(projectId: string, query: string, category = "all", terminals: { id: string; title: string }[] = []): ContextSearchItem[] {
    const q = query.trim().toLowerCase();
    const results: ContextSearchItem[] = [];
    const project = this.store.getProject(projectId);

    if ((category === "all" || category === "file" || category === "folder") && project && project.rootPath && fs.existsSync(project.rootPath)) {
      const files = this.walkFiles(project.rootPath, 300);
      for (const rel of files) {
        if (!q || rel.toLowerCase().includes(q)) {
          results.push({
            kind: "file",
            value: rel,
            title: path.basename(rel),
            subtitle: rel
          });
          if (results.length >= 25) break;
        }
      }
    }

    if (category === "all" || category === "conversation") {
      for (const conv of this.store.listConversations(projectId, false).slice(0, 15)) {
        if (!q || conv.title.toLowerCase().includes(q) || conv.summary.toLowerCase().includes(q)) {
          results.push({
            kind: "conversation",
            value: conv.id,
            title: conv.title,
            subtitle: conv.summary || conv.runState
          });
        }
      }
    }

    if (category === "all" || category === "terminal") {
      for (const term of terminals) {
        if (!q || term.title.toLowerCase().includes(q)) {
          results.push({
            kind: "terminal",
            value: term.id,
            title: term.title,
            subtitle: "Active PTY Session"
          });
        }
      }
    }

    if (category === "all" || category === "mcp") {
      for (const server of this.discoverMcpServers()) {
        if (!q || server.toLowerCase().includes(q)) {
          results.push({
            kind: "mcp",
            value: server,
            title: server,
            subtitle: "MCP Server"
          });
        }
      }
    }

    if (category === "all" || category === "rule") {
      const rules = ["Working Preferences", "Swift 6 Strict Concurrency", "Liquid Glass HIG"];
      for (const rule of rules) {
        if (!q || rule.toLowerCase().includes(q)) {
          results.push({
            kind: "rule",
            value: rule,
            title: rule,
            subtitle: "Workspace Rule"
          });
        }
      }
    }

    return results.slice(0, 35);
  }

  public listArtifacts(conversationId: string): ArtifactItem[] {
    const items: ArtifactItem[] = [];
    const brainDir = path.join(this.appDataDir, "brain", conversationId);
    if (fs.existsSync(brainDir)) {
      for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (entry.isFile() && !entry.name.startsWith(".")) {
          const full = path.join(brainDir, entry.name);
          const stat = fs.statSync(full);
          const ext = path.extname(entry.name).toLowerCase();
          const kind: ArtifactItem["kind"] =
            ext === ".html" ? "html" :
            ext === ".mmd" ? "mermaid" :
            [".png", ".jpg", ".jpeg", ".webp"].includes(ext) ? "image" : "markdown";
          items.push({
            id: `brain:${entry.name}`,
            title: entry.name,
            path: full,
            kind,
            updatedAtMs: stat.mtimeMs,
            requestsFeedback: entry.name.toLowerCase().includes("plan")
          });
        }
      }
    }

    const conv = this.store.getConversation(conversationId);
    const project = conv ? this.store.getProject(conv.projectId) : null;
    if (project && project.rootPath && fs.existsSync(project.rootPath)) {
      for (const entry of fs.readdirSync(project.rootPath, { withFileTypes: true })) {
        if (entry.isFile() && (entry.name.endsWith(".md") || entry.name.endsWith(".html"))) {
          const full = path.join(project.rootPath, entry.name);
          const stat = fs.statSync(full);
          items.push({
            id: `workspace:${entry.name}`,
            title: entry.name,
            path: full,
            kind: entry.name.endsWith(".html") ? "html" : "markdown",
            updatedAtMs: stat.mtimeMs,
            requestsFeedback: entry.name.toLowerCase().includes("prd") || entry.name.toLowerCase().includes("plan")
          });
        }
      }
    }

    return items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  public readArtifact(conversationId: string, artifactId: string): {
    artifact: ArtifactItem;
    contentUtf8: string;
    rawBase64?: string;
  } | null {
    const items = this.listArtifacts(conversationId);
    const found = items.find((i) => i.id === artifactId);
    if (!found || !fs.existsSync(found.path)) return null;
    if (found.kind === "image") {
      return {
        artifact: found,
        contentUtf8: "",
        rawBase64: fs.readFileSync(found.path).toString("base64")
      };
    }
    return {
      artifact: found,
      contentUtf8: fs.readFileSync(found.path, "utf8")
    };
  }

  private cachedSkills: { loadedAt: number; items: SlashCommandItem[] } | null = null;

  public discoverSlashCommandsAndSkills(projectId?: string): SlashCommandItem[] {
    const now = Date.now();
    let skills: SlashCommandItem[];
    if (this.cachedSkills && now - this.cachedSkills.loadedAt < 30_000) {
      skills = this.cachedSkills.items;
    } else {
      skills = this.scanSkillsDirectories(projectId);
      this.cachedSkills = { loadedAt: now, items: skills };
    }
    const merged = [...BUILTIN_SLASH_COMMANDS];
    const seen = new Set(merged.map((c) => c.command.toLowerCase()));
    for (const sk of skills) {
      const key = sk.command.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(sk);
      }
    }
    return merged;
  }

  private scanSkillsDirectories(projectId?: string): SlashCommandItem[] {
    const home = os.homedir();
    const dirs: string[] = [
      path.join(home, ".gemini", "config", "skills"),
      path.join(home, ".agents", "skills"),
      path.join(this.appDataDir, "builtin", "skills")
    ];
    if (projectId) {
      const proj = this.store.getProject(projectId);
      if (proj?.rootPath) {
        dirs.unshift(path.join(proj.rootPath, ".agents", "skills"));
        dirs.unshift(path.join(proj.rootPath, ".gemini", "skills"));
      }
    }

    const found: SlashCommandItem[] = [];
    const seen = new Set<string>();

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skillMd = path.join(dir, entry.name, "SKILL.md");
        if (!fs.existsSync(skillMd)) continue;
        try {
          const head = fs.readFileSync(skillMd, "utf8").slice(0, 1400);
          const meta = parseSkillFrontmatter(head, entry.name);
          const cmd = `/${meta.name}`;
          if (seen.has(cmd.toLowerCase())) continue;
          seen.add(cmd.toLowerCase());
          found.push({
            command: cmd,
            title: meta.name,
            description: meta.description || `调用 ${meta.name} Skill`,
            category: "Skill"
          });
        } catch {
          // skip unreadable skill
        }
      }
    }
    return found.sort((a, b) => a.title.localeCompare(b.title));
  }

  public listDirectory(projectId: string, relativePath = "", includeHidden = false): {
    projectId: string;
    rootPath: string;
    currentPath: string;
    entries: WorkspaceFileEntry[];
  } {
    const project = this.store.getProject(projectId) || this.store.listProjects().find((p) => p.rootPath && fs.existsSync(p.rootPath));
    if (!project || !project.rootPath || !fs.existsSync(project.rootPath)) {
      return { projectId, rootPath: "", currentPath: "", entries: [] };
    }

    const rootAbs = path.resolve(project.rootPath);
    const cleanedRel = relativePath.replace(/^\/+/, "").replace(/\.\./g, "");
    const targetAbs = path.resolve(rootAbs, cleanedRel);
    if (!targetAbs.startsWith(rootAbs) || !fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isDirectory()) {
      return { projectId: project.id, rootPath: rootAbs, currentPath: cleanedRel, entries: [] };
    }

    const gitStatusMap = this.collectGitStatusMap(rootAbs);
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(targetAbs, { withFileTypes: true });
    } catch {
      return { projectId: project.id, rootPath: rootAbs, currentPath: cleanedRel, entries: [] };
    }

    const entries: WorkspaceFileEntry[] = [];
    for (const d of dirents) {
      if (d.name === ".DS_Store") continue;
      if (!includeHidden && d.name.startsWith(".") && d.name !== ".env.example") continue;
      if (!includeHidden && IGNORE_DIRS.has(d.name)) continue;

      const abs = path.join(targetAbs, d.name);
      const rel = path.relative(rootAbs, abs).split(path.sep).join("/");
      let stat: fs.Stats;
      try {
        stat = fs.statSync(abs);
      } catch {
        continue;
      }
      const isDir = stat.isDirectory();
      const ext = isDir ? "" : path.extname(d.name).toLowerCase();
      entries.push({
        name: d.name,
        relativePath: rel,
        absolutePath: abs,
        isDirectory: isDir,
        sizeBytes: isDir ? 0 : stat.size,
        modifiedAtMs: Math.round(stat.mtimeMs),
        extension: ext,
        language: isDir ? "" : detectLanguage(d.name),
        category: isDir ? "binary" : detectPreviewCategory(d.name),
        gitStatus: gitStatusMap.get(rel)
      });
    }

    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });

    return {
      projectId: project.id,
      rootPath: rootAbs,
      currentPath: cleanedRel,
      entries
    };
  }

  public searchWorkspaceFiles(projectId: string, query: string): WorkspaceFileEntry[] {
    const project = this.store.getProject(projectId) || this.store.listProjects().find((p) => p.rootPath && fs.existsSync(p.rootPath));
    if (!project || !project.rootPath || !fs.existsSync(project.rootPath)) return [];
    const rootAbs = path.resolve(project.rootPath);
    const q = query.trim().toLowerCase();
    const gitStatusMap = this.collectGitStatusMap(rootAbs);
    const allFiles = this.walkFiles(rootAbs, 1500);

    const matched: WorkspaceFileEntry[] = [];
    for (const rel of allFiles) {
      if (q && !rel.toLowerCase().includes(q)) continue;
      const abs = path.join(rootAbs, rel);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(abs);
      } catch {
        continue;
      }
      const name = path.basename(rel);
      matched.push({
        name,
        relativePath: rel,
        absolutePath: abs,
        isDirectory: false,
        sizeBytes: stat.size,
        modifiedAtMs: Math.round(stat.mtimeMs),
        extension: path.extname(name).toLowerCase(),
        language: detectLanguage(name),
        category: detectPreviewCategory(name),
        gitStatus: gitStatusMap.get(rel)
      });
      if (matched.length >= 80) break;
    }
    return matched;
  }

  /**
   * Safely resolves a requested relative path, absolute file:// URL, or short filename inside registered
   * project roots or the Antigravity artifacts directory (`~/.gemini/antigravity/brain`).
   */
  public resolveSafeFile(
    projectId: string,
    requestedPath: string,
    conversationId?: string
  ): { absolutePath: string; relativePath: string; projectId: string; rootPath: string } | null {
    let raw = requestedPath.trim();
    if (!raw) return null;
    if (raw.startsWith("file://")) {
      raw = raw.slice("file://".length);
    }
    // Strip optional line range anchor (#L10-L20 or :10:5)
    raw = raw.replace(/#L?\d+(?:-L?\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
    try {
      raw = decodeURIComponent(raw);
    } catch {
      // keep raw
    }

    const allowedRoots: Array<{ projectId: string; root: string }> = [];
    const primaryProject = this.store.getProject(projectId);
    if (primaryProject?.rootPath && fs.existsSync(primaryProject.rootPath)) {
      allowedRoots.push({ projectId: primaryProject.id, root: path.resolve(primaryProject.rootPath) });
    }
    for (const p of this.store.listProjects()) {
      if (p.rootPath && fs.existsSync(p.rootPath) && !allowedRoots.some((r) => r.root === path.resolve(p.rootPath))) {
        allowedRoots.push({ projectId: p.id, root: path.resolve(p.rootPath) });
      }
    }
    const brainRoot = path.resolve(path.join(this.appDataDir, "brain"));
    if (fs.existsSync(brainRoot)) {
      allowedRoots.push({ projectId: projectId || "artifacts", root: brainRoot });
    }
    const attachmentsRoot = path.resolve(path.join(this.bridgeDataDir, "attachments"));
    if (fs.existsSync(attachmentsRoot)) {
      allowedRoots.push({ projectId: projectId || "attachments", root: attachmentsRoot });
    }

    // 1. Absolute path inside an allowed root
    if (path.isAbsolute(raw)) {
      const normalized = path.resolve(raw);
      for (const candidate of allowedRoots) {
        if ((normalized === candidate.root || normalized.startsWith(candidate.root + path.sep)) &&
            fs.existsSync(normalized) && fs.statSync(normalized).isFile()) {
          return {
            absolutePath: normalized,
            relativePath: path.relative(candidate.root, normalized).split(path.sep).join("/"),
            projectId: candidate.projectId,
            rootPath: candidate.root
          };
        }
      }
    }

    // 2. Relative path inside primary project or conversation brain folder
    const cleanRel = raw.replace(/^(\.\/|\/)+/, "");
    for (const candidate of allowedRoots) {
      const direct = path.resolve(candidate.root, cleanRel);
      if (direct.startsWith(candidate.root + path.sep) && fs.existsSync(direct) && fs.statSync(direct).isFile()) {
        return {
          absolutePath: direct,
          relativePath: path.relative(candidate.root, direct).split(path.sep).join("/"),
          projectId: candidate.projectId,
          rootPath: candidate.root
        };
      }
    }

    if (conversationId) {
      const convDir = path.resolve(brainRoot, conversationId);
      const inConv = path.resolve(convDir, cleanRel);
      if (inConv.startsWith(convDir + path.sep) && fs.existsSync(inConv) && fs.statSync(inConv).isFile()) {
        return {
          absolutePath: inConv,
          relativePath: path.relative(brainRoot, inConv).split(path.sep).join("/"),
          projectId: projectId || "artifacts",
          rootPath: brainRoot
        };
      }
    }

    // 3. Suffix / basename lookup inside primary project (e.g. clicking `ChatCanvasView.swift` in prose)
    if (allowedRoots.length > 0 && !raw.includes("..")) {
      const primary = allowedRoots[0];
      const files = this.walkFiles(primary.root, 2000);
      const lowerTarget = cleanRel.toLowerCase();
      const exactSuffix = files.find((f) => f.toLowerCase() === lowerTarget || f.toLowerCase().endsWith("/" + lowerTarget));
      if (exactSuffix) {
        const abs = path.join(primary.root, exactSuffix);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          return {
            absolutePath: abs,
            relativePath: exactSuffix,
            projectId: primary.projectId,
            rootPath: primary.root
          };
        }
      }
    }

    return null;
  }

  public readFilePreview(projectId: string, requestedPath: string, conversationId?: string, maxTextBytes = 512 * 1024): FilePreviewPayload {
    const resolved = this.resolveSafeFile(projectId, requestedPath, conversationId);
    if (!resolved) {
      throw new Error(`找不到文件或路径不在工作区安全范围内: ${requestedPath}`);
    }

    const stat = fs.statSync(resolved.absolutePath);
    const fileName = path.basename(resolved.absolutePath);
    const category = detectPreviewCategory(fileName);
    const language = detectLanguage(fileName);
    const mimeType = detectMimeType(fileName);

    if (category === "image") {
      const maxImgBytes = 10 * 1024 * 1024;
      const truncated = stat.size > maxImgBytes;
      const buf = truncated ? Buffer.alloc(0) : fs.readFileSync(resolved.absolutePath);
      return {
        fileName,
        relativePath: resolved.relativePath,
        absolutePath: resolved.absolutePath,
        projectId: resolved.projectId,
        mimeType,
        language,
        category,
        sizeBytes: stat.size,
        lineCount: 0,
        truncated,
        base64Content: buf.toString("base64")
      };
    }

    if (category === "binary" || category === "pdf") {
      return {
        fileName,
        relativePath: resolved.relativePath,
        absolutePath: resolved.absolutePath,
        projectId: resolved.projectId,
        mimeType,
        language,
        category,
        sizeBytes: stat.size,
        lineCount: 0,
        truncated: false
      };
    }

    // Text-based files: code, markdown, html, svg
    const rawBuf = fs.readFileSync(resolved.absolutePath);
    const truncated = rawBuf.length > maxTextBytes;
    const textContent = (truncated ? rawBuf.subarray(0, maxTextBytes) : rawBuf).toString("utf8");
    const lineCount = textContent.length === 0 ? 0 : textContent.split("\n").length;

    return {
      fileName,
      relativePath: resolved.relativePath,
      absolutePath: resolved.absolutePath,
      projectId: resolved.projectId,
      mimeType,
      language,
      category,
      sizeBytes: stat.size,
      lineCount,
      truncated,
      textContent
    };
  }

  private collectGitStatusMap(cwd: string): Map<string, string> {
    const map = new Map<string, string>();
    try {
      const porcelain = execFileSync("git", ["status", "--porcelain"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
      for (const raw of porcelain.split("\n")) {
        if (!raw.trim()) continue;
        const code = raw.slice(0, 2).trim();
        const filePath = raw.slice(3).trim();
        const status = code.includes("?") ? "?" : code.includes("A") ? "A" : code.includes("D") ? "D" : "M";
        map.set(filePath, status);
      }
    } catch {
      // non-git folder
    }
    return map;
  }

  public discoverModels(): string[] {
    return ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Gemini Helium"];
  }

  public discoverMcpServers(): string[] {
    const mcpPath = path.join(this.appDataDir, "mcp_config.json");
    if (fs.existsSync(mcpPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as { mcpServers?: Record<string, unknown> };
        if (parsed.mcpServers) return Object.keys(parsed.mcpServers);
      } catch {
        // ignore
      }
    }
    return ["MobileBuildMCP", "xcode"];
  }

  private walkFiles(root: string, limit: number): string[] {
    const collected: string[] = [];
    const walk = (dir: string, relBase: string) => {
      if (collected.length >= limit) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (collected.length >= limit) return;
        if (IGNORE_DIRS.has(entry.name) || entry.name.startsWith(".DS_Store")) continue;
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(path.join(dir, entry.name), rel);
        } else if (entry.isFile()) {
          collected.push(rel);
        }
      }
    };
    walk(root, "");
    return collected;
  }
}

function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  let name = fallbackName;
  let description = "";
  const fmMatch = /^---\s*\n([\s\S]*?)\n---/.exec(raw);
  if (fmMatch && fmMatch[1]) {
    const fm = fmMatch[1];
    const nameMatch = /^name:\s*["']?([^\n"']+)["']?/m.exec(fm);
    if (nameMatch && nameMatch[1]) name = nameMatch[1].trim();
    const descInline = /^description:\s*(?![>-])["']?([^\n"']+)["']?/m.exec(fm);
    if (descInline && descInline[1]) {
      description = descInline[1].trim();
    } else {
      const descBlock = /^description:\s*[>-]-?\s*\n((?:[ \t]+.*\n?)+)/m.exec(fm);
      if (descBlock && descBlock[1]) {
        description = descBlock[1]
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .join(" ");
      }
    }
  }
  return { name, description: description.slice(0, 140) };
}

function extractFirstWorkspacePath(rawJson: string): string {
  if (!rawJson) return "";
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string") {
      const uri = parsed[0];
      if (uri.startsWith("file://")) {
        return decodeURIComponent(uri.slice("file://".length));
      }
      return uri;
    }
  } catch {
    // ignore
  }
  return "";
}

function parseSqliteTimestamp(raw: string): number {
  if (!raw) return Date.now();
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? Date.now() : ms;
}

function detectLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === "makefile" || base === "dockerfile" || base === "podfile") return base;
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".swift": "swift",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".mts": "typescript",
    ".js": "javascript",
    ".jsx": "jsx",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".go": "go",
    ".py": "python",
    ".rs": "rust",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".hpp": "cpp",
    ".m": "objc",
    ".mm": "objcpp",
    ".java": "java",
    ".kt": "kotlin",
    ".rb": "ruby",
    ".php": "php",
    ".sql": "sql",
    ".json": "json",
    ".jsonc": "json",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
    ".xml": "xml",
    ".plist": "xml",
    ".proto": "protobuf",
    ".md": "markdown",
    ".mdx": "markdown",
    ".sh": "bash",
    ".zsh": "bash",
    ".bash": "bash",
    ".html": "html",
    ".htm": "html",
    ".css": "css",
    ".scss": "scss",
    ".svg": "svg",
    ".graphql": "graphql",
    ".env": "dotenv",
    ".txt": "plaintext",
    ".log": "plaintext"
  };
  return map[ext] || "plaintext";
}

export function detectPreviewCategory(filePath: string): FilePreviewCategory {
  const ext = path.extname(filePath).toLowerCase();
  if ([".md", ".mdx", ".markdown"].includes(ext)) return "markdown";
  if ([".html", ".htm"].includes(ext)) return "html";
  if (ext === ".svg") return "svg";
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".bmp", ".ico", ".avif"].includes(ext)) return "image";
  if (ext === ".pdf") return "pdf";
  if ([".zip", ".tar", ".gz", ".a", ".o", ".dylib", ".framework", ".xcframework", ".sqlite", ".db", ".wasm", ".ttf", ".otf", ".woff", ".woff2", ".mp4", ".mov", ".mp3", ".wav", ".dmg", ".ipa"].includes(ext)) {
    return "binary";
  }
  return "code";
}

export function detectMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".bmp": "image/bmp",
    ".heic": "image/heic",
    ".pdf": "application/pdf",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".md": "text/markdown; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".txt": "text/plain; charset=utf-8"
  };
  return map[ext] || "text/plain; charset=utf-8";
}
