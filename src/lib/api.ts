import { invoke, isTauri, Channel } from "@tauri-apps/api/core";

export type Mode = "local" | "platform";
export interface ProxyConfig {
  kind: "socks5" | "http";
  address: string;
  port: number;
  username: string;
  hasPassword: boolean;
}
export interface LocalHost {
  proxy?: ProxyConfig | null;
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
export interface PlatformHost {
  id: string;
  displayName?: string;
  hostname?: string;
  ip?: string;
  primaryIp?: string;
  sshPort: number;
  nodeNames: string[];
  nodeIds?: string[];
  tagNames: string[];
  osType?: string;
}
export interface HostNode {
  id: string;
  name: string;
  parentId?: string;
  children?: HostNode[];
}
export interface PlatformHostDetail extends PlatformHost {
  osVersion?: string;
  arch?: string;
  provider?: string;
  region?: string;
  zone?: string;
  cloudInstanceId?: string;
  lifecycleStatus?: string;
  description?: string;
}
export interface HostIp {
  id: string;
  ip: string;
  ipType: "public" | "private" | "elastic" | "vip" | "other" | string;
  isPrimary: boolean;
  networkCidr?: string;
  interfaceName?: string;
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
export interface User {
  username: string;
  realName?: string;
  displayName?: string;
  companyName?: string;
  permissionCodes: string[];
  roleCodes: string[];
}
export interface ConnectionOption {
  id: string;
  name: string;
  username?: string;
  status: number;
  isDefault: boolean;
}
export interface HostOptions {
  accounts: ConnectionOption[];
  paths: ConnectionOption[];
}
export interface Qrcode {
  qrcodeUrl: string;
  qrcodeId: string;
  expiresAt: number;
  expiresIn: number;
}
export interface QrcodeStatus {
  status:
    "WAIT" | "SCAN" | "CONFIRM" | "EXPIRED" | "SUCCESS" | "CANCELLED" | "ERROR";
  authCode?: string;
  message?: string;
}
export interface DingLogin {
  status: "success" | "selectOrganization";
  user?: User;
  loginTicket?: string;
  organizations: { companyId: string; companyName: string }[];
}
export type Target = {
  mode: Mode | "shell";
  id: string;
  accountId?: string;
  accessPathId?: string;
  protocol?: "ssh" | "rdp";
};
export type TerminalEvent =
  | { type: "output"; data: number[] }
  | { type: "rdp"; data: string }
  | {
      type: "command_guard"
      data: {
        blocked: boolean
        action: string
        riskLevel?: string
        matchedRule?: string
        message: string
        command: string
      }
    }
  | { type: "status" | "error"; data: string }
  | { type: "closed" };

export const desktop = isTauri();

// Native IPC currently serializes errors as strings. Match only explicit
// authentication failures; network errors and resource denials preserve identity.
const platformAuthErrors = new Set([
  "平台登录已失效，请重新登录",
  "会话已过期，请重新登录",
  "请先登录运维平台",
]);
const authExpiredListeners = new Set<() => void>();
export function onPlatformAuthExpired(listener: () => void) {
  authExpiredListeners.add(listener);
  return () => {
    authExpiredListeners.delete(listener);
  };
}
export async function command<T>(
  name: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (!desktop)
    throw new Error("请在 Pixiu Shell 桌面应用中使用此功能（npm run tauri dev）");
  try {
    return await invoke<T>(name, args);
  } catch (error) {
    if (platformAuthErrors.has(errorMessage(error))) {
      for (const listener of authExpiredListeners) listener();
    }
    throw error;
  }
}
export function platform<T>(request: Record<string, unknown>) {
  return command<T>("platform_request", { request });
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
export function fromPlatform(host: PlatformHost): Host {
  return {
    id: host.id,
    name: host.displayName || host.hostname || host.ip || "未命名主机",
    address: host.ip || host.primaryIp || "",
    searchAddresses: [
      ...new Set([host.ip, host.primaryIp].filter((ip): ip is string => !!ip)),
    ],
    port: host.sshPort,
    group: host.nodeNames?.[0] || "授权主机",
    mode: "platform",
    tags: host.tagNames ?? [],
    osType: host.osType,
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

export async function sendRdpInput(id: string, data: string) {
  return command<void>("rdp_input", { id, data });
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
export interface Preferences {
  shortcuts: Record<string, string>;
  userShortcuts: UserShortcut[];
  uploadCommand: string;
  downloadCommand: string;
  /** 右侧停靠区（主机监控 / 主机 AI / 文件管理）的统一面板宽度。 */
  aiPanelWidth: number;
  sidebarHidden: boolean;
  theme: "dark" | "light" | "system";
  terminalTheme: string;
  fontSize: number;
  scrollback: number;
  windowOpacity: number;
  groupBy: "group" | "tag";
  mode: Mode;
  sshEngine: "builtin" | "system";
  platformAddress: string;
  aiName: string;
  aiBaseUrl: string;
  aiModel: string;
  aiGateways: AiGateway[];
  activeAiGatewayId: string | null;
  captureInterface: string;
  capturePacketLimit: number;
  captureDurationSecs: number;
  captureSnaplen: number;
  captureUseSudo: boolean;
  captureDefaultFilter: string;
}
export const defaultPreferences: Preferences = {
  shortcuts: {},
  userShortcuts: [],
  uploadCommand: "cl-u",
  downloadCommand: "cl-d",
  aiPanelWidth: 400,
  sidebarHidden: false,
  theme: "dark",
  terminalTheme: "pixiu-shell",
  fontSize: 13,
  scrollback: 10000,
  windowOpacity: 100,
  groupBy: "group",
  mode: "local",
  sshEngine: "builtin",
  platformAddress: "",
  aiName: "",
  aiBaseUrl: "",
  aiModel: "",
  aiGateways: [],
  activeAiGatewayId: null,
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
export interface ProcessMetrics {
  pid: number;
  user: string;
  cpuPercent: number;
  memoryPercent: number;
  rssKb: number;
  state: string;
  command: string;
}
export interface HostMetrics {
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
export function hostMetrics(hostId: string, monitorId: string) {
  return command<HostMetrics>("host_metrics_probe", { hostId, monitorId });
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
export function directOptions(
  options: HostOptions,
): { accountId?: string; accessPathId?: string } | null {
  const accounts = options.accounts.filter((option) => option.status === 1);
  const paths = options.paths.filter((option) => option.status === 1);
  if (accounts.length > 1 || paths.length > 1) return null;
  return { accountId: accounts[0]?.id, accessPathId: paths[0]?.id };
}

export function resource<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  return platform<T>({ type: "resource", path, method, body });
}

export interface CommandApproval {
  id: string;
  requesterId: string;
  hostId: string;
  accountId?: string;
  accessPathId?: string;
  subjectType: string;
  subjectId?: string;
  command: string;
  commandDigest: string;
  riskAction: string;
  riskLevel?: string;
  riskSummary: Record<string, unknown>;
  status: "pending" | "approved" | "rejected" | "ignored" | "expired" | "cancelled" | string;
  expiresAt: string;
  approvedUntil?: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  clientKind: string;
  createdAt: string;
  updatedAt: string;
}

export function createCommandApproval(
  params: {
    hostId: string;
    accountId?: string;
    accessPathId?: string;
    command: string;
    decision: "submit" | "ignore";
    clientKind?: string;
  },
) {
  return resource<CommandApproval>("assets/command-approvals", "POST", params);
}

export function getCommandApproval(id: string) {
  return resource<CommandApproval>(`assets/command-approvals/${id}`);
}

export function cancelCommandApproval(id: string) {
  return resource<CommandApproval>(`assets/command-approvals/${id}/cancel`, "POST");
}

export function platformGroupPaths(nodes: HostNode[]): Map<string, string> {
  const flat = new Map<string, HostNode>();
  const visit = (items: HostNode[]) => {
    for (const item of items) {
      flat.set(item.id, item);
      visit(item.children ?? []);
    }
  };
  visit(nodes);
  const paths = new Map<string, string>();
  for (const item of flat.values()) {
    const parts: string[] = [],
      seen = new Set<string>();
    let current: HostNode | undefined = item;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      parts.unshift(current.name);
      current = current.parentId ? flat.get(current.parentId) : undefined;
    }
    paths.set(item.id, parts.join("/"));
  }
  return paths;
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
