import { invoke, isTauri, Channel } from "@tauri-apps/api/core";
import type { HighlightRule } from "./terminal-highlight-rules";

export type Mode = "local";
export interface ProxyConfig {
  kind: "socks5" | "http";
  address: string;
  port: number;
  username: string;
  hasPassword: boolean;
}
export interface LocalHost {
  proxy?: ProxyConfig | null;
  jumpHosts?: string[];
  id: string | null;
  name: string;
  address: string;
  port: number;
  username: string;
  group: string;
  identityId: string | null;
  identityFile: string;
  note: string;
  tags: string[];
  tunnels: Tunnel[];
  hasPassword: boolean;
}
export interface Tunnel {
  kind: "local" | "remote" | "dynamic";
  listenPort: number;
  targetHost: string;
  targetPort: number;
}
export interface Host {
  groupPaths?: string[];
  id: string;
  name: string;
  address: string;
  searchAddresses?: string[];
  port: number;
  group: string;
  mode: Mode;
  tags: string[];
  osType?: string;
  local?: LocalHost;
}
export type Target = {
  mode: Mode | "shell";
  id: string;
};
export type TerminalEvent =
  | { type: "output"; data: number[] }
  | { type: "recording"; data: boolean }
  | { type: "recordingError" | "tunnelError"; data: string }
  | { type: "status" | "error"; data: string }
  | { type: "closed" };

export const desktop = isTauri();

export async function command<T>(
  name: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (!desktop)
    throw new Error(
      "请在 Pixiu Shell 桌面应用中使用此功能（npm run tauri dev）",
    );
  return invoke<T>(name, args);
}
export function errorMessage(error: unknown) {
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : error &&
            typeof error === "object" &&
            "message" in error &&
            (error as { message: unknown }).message
          ? String((error as { message: unknown }).message)
          : String(error);
  const text = raw.trim();
  const lower = text.toLowerCase();
  if (
    !text ||
    text === "操作失败" ||
    lower === "failure" ||
    lower === "failed" ||
    lower === "error"
  )
    return "服务器拒绝了该操作";
  if (lower.includes("permission denied")) return "权限不足";
  if (lower.includes("no such file")) return "文件或目录不存在";
  return text;
}
export interface SshIdentity {
  id: string;
  name: string;
  path: string;
  keyType: string;
  algorithm: string;
  fingerprint: string;
  hasPassphrase: boolean;
}
export function fromLocal(host: LocalHost): Host {
  if (!host.id) throw new Error("本地主机缺少 ID");
  return {
    id: host.id,
    name: host.name,
    address: host.address,
    port: host.port,
    group: host.group || "未分组",
    mode: "local",
    tags: host.tags ?? [],
    local: host,
  };
}
export function openTerminal(
  target: Target,
  cols: number,
  rows: number,
  onEvent: (event: TerminalEvent) => void,
) {
  const channel = new Channel<TerminalEvent>();
  channel.onmessage = onEvent;
  return command<string>("terminal_open", { target, cols, rows, channel });
}

export interface LockStatus {
  configured: boolean;
  locked: boolean;
}
export interface AiGateway {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
}
export interface UserShortcut {
  id: string;
  name: string;
  binding: string;
  kind: "send" | "sendEnter";
  text: string;
}
export interface McpServer {
  id: string;
  hostId?: string;
  name: string;
  transport: "http" | "sse" | "stdio" | "builtin";
  builtin?: string;
  target: string;
  args: string[];
  bearer: boolean;
  enabled: boolean;
  tools: string[];
}

export interface Preferences {
  sessionLogs: {
    directory: string;
    maxMb: number;
    retentionDays: number;
    autoHosts: string[];
  };
  shortcuts: Record<string, string>;
  userShortcuts: UserShortcut[];
  uploadCommand: string;
  downloadCommand: string;
  /** 右侧停靠区（主机监控 / 主机 AI / 文件管理）的统一面板宽度。 */
  aiPanelWidth: number;
  sidebarHidden: boolean;
  sidebarWidth: number;
  theme: "dark" | "light" | "system";
  terminalTheme: string;
  terminalHighlight: boolean;
  commandBlocks: boolean;
  notifyLongCommands: boolean;
  terminalHighlightRules: HighlightRule[] | null;
  fontSize: number;
  scrollback: number;
  windowOpacity: number;
  groupBy: "group" | "tag";
  sshEngine: "builtin" | "system";
  aiName: string;
  aiBaseUrl: string;
  aiModel: string;
  aiGateways: AiGateway[];
  activeAiGatewayId: string | null;
  aiAgentEnabled: boolean;
  aiAgentAutoRun: boolean;
  aiAgentCommands: boolean;
  aiAgentAutoCommands: boolean;
  aiAgentReviewCommands: boolean;
  aiAgentCompatibility: boolean;
  aiAgentText: boolean;
  aiAgentLimit: number;
  aiMcpServers: McpServer[];
  aiMysqlExplain: boolean;
  captureInterface: string;
  capturePacketLimit: number;
  captureDurationSecs: number;
  captureSnaplen: number;
  captureUseSudo: boolean;
  captureDefaultFilter: string;
}
export const defaultPreferences: Preferences = {
  sessionLogs: { directory: "", maxMb: 10, retentionDays: 30, autoHosts: [] },
  shortcuts: {},
  userShortcuts: [],
  uploadCommand: "cl-u",
  downloadCommand: "cl-d",
  aiPanelWidth: 400,
  sidebarHidden: false,
  sidebarWidth: 214,
  theme: "dark",
  terminalTheme: "pixiu-shell",
  terminalHighlight: true,
  commandBlocks: false,
  notifyLongCommands: false,
  terminalHighlightRules: null,
  fontSize: 13,
  scrollback: 10000,
  windowOpacity: 100,
  groupBy: "group",
  sshEngine: "builtin",
  aiName: "",
  aiBaseUrl: "",
  aiModel: "",
  aiGateways: [],
  activeAiGatewayId: null,
  aiAgentEnabled: true,
  aiAgentAutoRun: false,
  aiAgentCommands: false,
  aiAgentAutoCommands: false,
  aiAgentReviewCommands: false,
  aiAgentCompatibility: false,
  aiAgentText: true,
  aiAgentLimit: 12,
  aiMcpServers: [],
  aiMysqlExplain: true,
  captureInterface: "any",
  capturePacketLimit: 200,
  captureDurationSecs: 30,
  captureSnaplen: 1500,
  captureUseSudo: false,
  captureDefaultFilter: "",
};
export interface FileItem {
  name: string;
  nameBytes?: number[];
  path: string;
  kind: string;
  size: number;
  permissions?: string;
  modifiedAt?: string;
}
export interface ThreadMetrics {
  tid: number;
  cpuPercent: number;
  state: string;
  name: string;
}
export interface ProcessMetrics {
  pid: number;
  user: string;
  cpuPercent: number;
  memoryPercent: number;
  rssKb: number;
  state: string;
  threadCount: number;
  threads?: ThreadMetrics[];
  command: string;
}
export interface HostHistoryPoint {
  at: number;
  interval: number;
  cpu: number | null;
  available: number | null;
  io: [number, number] | null;
  network: [number, number] | null;
}
export interface HostMetrics {
  history?: HostHistoryPoint[];
  uptimeSecs: number;
  load1: number;
  load5: number;
  load15: number;
  cores: number;
  cpuPercent: number;
  memTotalKb: number;
  memUsedKb: number;
  memAvailableKb: number;
  swapTotalKb: number;
  swapUsedKb: number;
  diskTotalKb: number;
  diskUsedKb: number;
  netRxBytesPerSec: number;
  netTxBytesPerSec: number;
  netRxTotalBytes: number;
  netTxTotalBytes: number;
  diskReadBytesPerSec: number;
  diskWriteBytesPerSec: number;
  tcpEstablished: number;
  tcpTimeWait: number;
  tcpCloseWait: number;
  tcpListen: number;
  tcpTotal: number;
  processes: ProcessMetrics[] | null;
}
export function hostMetrics(hostId: string, monitorId: string, historySeconds: number, terminalId?: string, threadPid?: number) {
  return command<HostMetrics>("host_metrics_probe", { hostId, monitorId, terminalId, threadPid, historySeconds });
}
export function stopHostMetrics(hostId: string, monitorId: string) {
  return command<void>("host_metrics_stop", { hostId, monitorId });
}

export interface CaptureOptions {
  interfaceName: string;
  filter: string;
  packetLimit: number;
  durationSecs: number;
  snaplen: number;
  useSudo: boolean;
}
export interface CapturedPacket {
  index: number;
  timestampMs: number;
  relativeMs: number;
  protocol: string;
  src: string;
  dst: string;
  srcPort?: number | null;
  dstPort?: number | null;
  length: number;
  capturedLength: number;
  flags?: string | null;
  info: string;
  hexDump: string;
}
export type CaptureEvent =
  | { type: "started"; interfaceName: string; command: string }
  | { type: "packet"; packet: CapturedPacket }
  | { type: "completed"; capturedCount: number; droppedNotice?: string | null }
  | { type: "error"; message: string };

export function hostCaptureInterfaces(hostId: string) {
  return command<string[]>("host_capture_interfaces", { hostId });
}
export function hostCaptureStart(
  hostId: string,
  captureId: string,
  options: CaptureOptions,
  onEvent: (event: CaptureEvent) => void,
) {
  const channel = new Channel<CaptureEvent>();
  channel.onmessage = onEvent;
  return command<void>("host_capture_start", {
    hostId,
    captureId,
    options,
    channel,
  });
}
export function hostCaptureStop(captureId: string) {
  return command<void>("host_capture_stop", { captureId });
}
export function hostCaptureExport(captureId: string, suggestedName?: string) {
  return command<{ cancelled: boolean; path?: string; count?: number }>(
    "host_capture_export",
    { captureId, suggestedName },
  );
}
export function hostCaptureClear(captureId: string) {
  return command<void>("host_capture_clear", { captureId });
}

/** 后端在 SSH 握手中遇到未知/变化的主机公钥时抛给窗口的确认请求。 */
export interface HostKeyRequest {
  id: string;
  /** `prompt` is OpenSSH's own wording, used when it could not be parsed. */
  kind: "new" | "changed" | "prompt";
  address: string;
  port: number;
  keyType: string;
  fingerprint: string;
  stored?: string | null;
  prompt?: string | null;
  /** OpenSSH always stores the key it accepted, so it cannot offer "once". */
  supportsOnce?: boolean;
}
export const HOST_KEY_PROMPT_EVENT = "host-key-verify";
export const HOST_KEY_RESOLVED_EVENT = "host-key-resolved";
export interface StoredHostKey {
  keyType: string;
  fingerprint: string;
}
export function storedHostKeys(address: string, port: number) {
  return command<StoredHostKey[]>("host_key_stored", { address, port });
}
export function answerHostKey(id: string, accept: boolean, remember = true) {
  return command<void>("host_key_answer", { id, accept, remember });
}
