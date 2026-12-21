export type RunState =
  | "RUN_STATE_IDLE"
  | "RUN_STATE_RUNNING"
  | "RUN_STATE_WAITING_APPROVAL"
  | "RUN_STATE_WAITING_ANSWER"
  | "RUN_STATE_CANCELLING"
  | "RUN_STATE_ERROR";

export type RiskLevel = "RISK_LEVEL_LOW" | "RISK_LEVEL_MEDIUM" | "RISK_LEVEL_HIGH";

export type ApprovalDecision =
  | "APPROVAL_DECISION_APPROVE_ONCE"
  | "APPROVAL_DECISION_APPROVE_ALWAYS"
  | "APPROVAL_DECISION_DENY";

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  gitBranch: string;
  dirtyFileCount: number;
  lastActiveMs: number;
}

export interface Conversation {
  id: string;
  projectId: string;
  title: string;
  summary: string;
  runState: RunState;
  model: string;
  effort: string;
  pinned: boolean;
  starred: boolean;
  archived: boolean;
  tags: string[];
  groupId: string;
  latestSequence: number;
  createdAtMs: number;
  updatedAtMs: number;
  source: "acp" | "desktop_mirror" | "conversation_service";
  desktopLocked?: boolean;
  desktopRelayActive?: boolean;
  focusText?: string;
}

export interface ContextReference {
  kind: "file" | "folder" | "conversation" | "terminal" | "rule" | "mcp";
  value: string;
  displayLabel: string;
}

export interface AttachmentPayload {
  id: string;
  fileName: string;
  mimeType: string;
  dataBase64: string;
}

export interface ToolCallPayload {
  callId: string;
  toolName: string;
  category: "read" | "edit" | "command" | "search" | "mcp" | "agent";
  summary: string;
  argumentsJson: string;
  outputPreview: string;
  status: "running" | "succeeded" | "failed" | "rejected";
  durationMs: number;
  exitCode?: number;
  stepIndex?: number;
}

export interface StepChecklistItem {
  title: string;
  status: "pending" | "in_progress" | "done" | "skipped" | "failed";
}

export interface ApprovalRequestPayload {
  approvalId: string;
  toolName: string;
  title: string;
  commandOrTarget: string;
  rationale: string;
  riskLevel: RiskLevel;
  requireBiometric: boolean;
}

export interface QuestionOption {
  id: string;
  label: string;
  recommended: boolean;
}

export interface QuestionPromptPayload {
  questionId: string;
  prompt: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

export interface SubagentStatePayload {
  agentId: string;
  parentAgentId: string;
  role: string;
  status: "running" | "waiting" | "done" | "failed";
  focus: string;
  updatedAtMs: number;
}

export interface ArtifactItem {
  id: string;
  title: string;
  path: string;
  kind: "markdown" | "image" | "html" | "mermaid";
  updatedAtMs: number;
  requestsFeedback: boolean;
}

export interface DiffFileSummary {
  path: string;
  status: "M" | "A" | "D" | "R" | "?";
  insertions: number;
  deletions: number;
}

export interface TerminalSession {
  id: string;
  projectId: string;
  title: string;
  cwd: string;
  running: boolean;
  cols: number;
  rows: number;
}

export type DesktopPluginIconStyle = "color" | "monochrome" | "dark" | "indigo" | "minimal";

export interface HostSettings {
  toolExecutionPolicy: "always-proceed" | "request-review" | "strict" | "proceed-in-sandbox";
  terminalSandboxEnabled: boolean;
  nonWorkspaceFileAccess: "allow" | "ask" | "deny";
  internetAccessPolicy: "allow" | "ask" | "deny";
  keepAwakeOnActiveRun: boolean;
  commandAllowlist: string[];
  commandDenylist: string[];
  defaultModel: string;
  defaultEffort: "low" | "medium" | "high" | "xhigh";
  desktopPluginIconStyle: DesktopPluginIconStyle;
}

export interface MessageAttachmentPayload {
  id: string;
  fileName: string;
  mimeType: string;
  path?: string;
}

export type AgentEventPayload =
  | { type: "userMessage"; clientMsgId: string; text: string; references: ContextReference[]; attachments?: MessageAttachmentPayload[] }
  | { type: "thinkingDelta"; delta: string; completed: boolean }
  | { type: "textDelta"; delta: string; completed: boolean }
  | { type: "toolCall"; toolCall: ToolCallPayload }
  | { type: "stepsUpdated"; steps: StepChecklistItem[] }
  | { type: "syncNotice"; kind: "desktop_locked_needs_handoff" | "info" | "error"; title: string; message: string; pendingPrompt?: string; conversationId?: string }
  | { type: "approvalRequest"; approval: ApprovalRequestPayload }
  | { type: "approvalResolved"; approvalId: string; decision: ApprovalDecision; reason: string }
  | { type: "questionPrompt"; question: QuestionPromptPayload }
  | { type: "questionAnswered"; questionId: string; selectedOptionIds: string[]; customText: string }
  | { type: "subagentState"; subagent: SubagentStatePayload }
  | { type: "artifactUpdated"; artifact: ArtifactItem }
  | { type: "diffSummary"; projectId: string; filesChanged: number; insertions: number; deletions: number }
  | { type: "runStateChanged"; state: RunState; focus: string; errorMessage?: string };

export interface AgentEventEnvelope {
  sequence: number;
  timestampMs: number;
  conversationId: string;
  turnId: string;
  payload: AgentEventPayload;
}

export interface TranscriptCursorRow {
  conversationId: string;
  schemaVersion: number;
  lastStepIndex: number;
  fileOffset: number;
  fileSize: number;
  updatedAtMs: number;
}

export interface PairedDevice {
  clientId: string;
  clientName: string;
  publicKeyBase64: string;
  authToken: string;
  pairedAtMs: number;
  lastSeenMs: number;
  apnsToken?: string;
}

export interface PairingQRPayload {
  v: number;
  hostId: string;
  hostName: string;
  lanHost: string;
  lanPort: number;
  tlsEnabled: boolean;
  spkiSha256: string;
  pairingSecret: string;
  pairingCode?: string;
  expiresAtMs?: number;
  deepLink?: string;
  tailscaleHostname?: string;
  relayUrl?: string;
  relayChannelId?: string;
  hostX25519PubKey: string;
}

export type QuotaSource = "desktop_ls" | "agy_cli" | "demo";

export interface QuotaBucket {
  id: string;
  name: string;
  description?: string;
  window: "weekly" | "5h" | string;
  remainingFraction: number;
  resetTime?: string;
}

export interface QuotaGroup {
  id: string;
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface AccountQuotaSummary {
  planName?: string;
  accountName?: string;
  maskedEmail?: string;
  description?: string;
  source: QuotaSource;
  fetchedAtMs: number;
  stale: boolean;
  groups: QuotaGroup[];
}
