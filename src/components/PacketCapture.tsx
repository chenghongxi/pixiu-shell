import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookmarkCheck,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Maximize2,
  PackageSearch,
  Play,
  RefreshCw,
  Search,
  Settings2,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Choice } from "./Choice";
import { Alert, AlertDescription } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { Input, SearchInput } from "./ui/input";
import {
  desktop,
  errorMessage,
  hostCaptureClear,
  hostCaptureExport,
  hostCaptureInterfaces,
  hostCaptureStart,
  hostCaptureStop,
  type CaptureEvent,
  type CaptureOptions,
  type CapturedPacket,
  type Host,
  type Preferences,
  type Target,
} from "@/lib/api";
import type { TerminalHandle } from "@/lib/terminal-ai";

const MAX_UI_PACKETS = 5000;

const BPF_PRESETS: Array<{ label: string; expr: string }> = [
  { label: "全部", expr: "" },
  { label: "非 SSH", expr: "not port 22" },
  { label: "TCP", expr: "tcp" },
  { label: "UDP", expr: "udp" },
  { label: "ICMP", expr: "icmp or icmp6" },
  { label: "DNS", expr: "port 53" },
  { label: "HTTP/S", expr: "port 80 or port 443" },
];

function shellQuote(value: string) {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

function buildTerminalTcpdumpCommand(options: CaptureOptions) {
  const parts: string[] = [];
  if (options.useSudo) parts.push("sudo");
  parts.push(
    "tcpdump",
    "-i",
    options.interfaceName.trim() || "any",
    "-nn",
    "-s",
    String(options.snaplen),
    "-c",
    String(options.packetLimit),
  );
  const filter = options.filter.trim();
  if (filter) parts.push(shellQuote(filter));
  return parts.join(" ");
}

function formatElapsed(ms: number) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

function formatRelTime(ms: number) {
  return `${(ms / 1000).toFixed(3)}s`;
}

function protocolTone(protocol: string) {
  switch (protocol) {
    case "TCP":
      return "tcp";
    case "UDP":
      return "udp";
    case "ICMP":
    case "ICMPv6":
      return "icmp";
    case "ARP":
      return "arp";
    default:
      return "other";
  }
}

export function PacketCapture({
  host,
  target,
  visible,
  preferences,
  onSaveDefaults,
  onOpenSettings,
  getTerminal,
  onClose,
}: {
  host: Host;
  target: Target;
  visible: boolean;
  preferences: Preferences;
  onSaveDefaults: (patch: Partial<Preferences>) => Promise<void>;
  onOpenSettings: () => void;
  getTerminal: () => TerminalHandle | undefined;
  onClose: () => void;
}) {
  const isLocalSsh = target.mode === "local";
  const isRdp = target.protocol === "rdp";

  const [iface, setIface] = useState(() => preferences.captureInterface || "any");
  const [interfaces, setInterfaces] = useState<string[]>(() => {
    const initial = preferences.captureInterface?.trim() || "any";
    return initial === "any" ? ["any"] : ["any", initial];
  });
  const [probingIfaces, setProbingIfaces] = useState(false);
  const [filter, setFilter] = useState(() => preferences.captureDefaultFilter ?? "");
  const [packetLimit, setPacketLimit] = useState(
    () => preferences.capturePacketLimit ?? 200,
  );
  const [durationSecs, setDurationSecs] = useState(
    () => preferences.captureDurationSecs ?? 30,
  );
  const [snaplen, setSnaplen] = useState(() => preferences.captureSnaplen ?? 1500);
  const [useSudo, setUseSudo] = useState(() => Boolean(preferences.captureUseSudo));
  const [configOpen, setConfigOpen] = useState(true);

  const [capturing, setCapturing] = useState(false);
  const [packets, setPackets] = useState<CapturedPacket[]>([]);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [protoFilter, setProtoFilter] = useState("ALL");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const captureIdRef = useRef<string>(crypto.randomUUID());
  const activeRunIdRef = useRef<string | null>(null);
  const probedOnceRef = useRef(false);

  useEffect(() => {
    if (!capturing || !startedAt) return;
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, 250);
    return () => window.clearInterval(timer);
  }, [capturing, startedAt]);

  useEffect(() => {
    return () => {
      const runningId = activeRunIdRef.current;
      if (runningId) {
        void hostCaptureStop(runningId).catch(() => undefined);
      }
      void hostCaptureClear(captureIdRef.current).catch(() => undefined);
    };
  }, []);

  async function refreshInterfaces(silent = false) {
    if (!isLocalSsh || !desktop) return;
    setProbingIfaces(true);
    try {
      const list = await hostCaptureInterfaces(host.id);
      const merged = Array.from(
        new Set([...(list.length ? list : ["any"]), iface.trim()].filter(Boolean)),
      );
      setInterfaces(merged);
    } catch (cause) {
      if (!silent) toast.error(`获取网卡失败：${errorMessage(cause)}`);
    } finally {
      setProbingIfaces(false);
    }
  }

  useEffect(() => {
    if (!visible || !isLocalSsh || isRdp || probedOnceRef.current) return;
    probedOnceRef.current = true;
    void refreshInterfaces(true);
  });

  const currentOptions = useCallback(
    (): CaptureOptions => ({
      interfaceName: iface.trim() || "any",
      filter: filter.trim(),
      packetLimit: Math.min(5000, Math.max(1, Math.round(Number(packetLimit) || 200))),
      durationSecs: Math.min(300, Math.max(1, Math.round(Number(durationSecs) || 30))),
      snaplen:
        snaplen === 0
          ? 0
          : Math.min(65535, Math.max(64, Math.round(Number(snaplen) || 1500))),
      useSudo,
    }),
    [iface, filter, packetLimit, durationSecs, snaplen, useSudo],
  );

  async function startCapture() {
    if (!isLocalSsh || isRdp || capturing) return;
    const opts = currentOptions();
    const runId = crypto.randomUUID();
    const previousId = captureIdRef.current;
    if (previousId !== runId) {
      void hostCaptureClear(previousId).catch(() => undefined);
    }
    captureIdRef.current = runId;
    activeRunIdRef.current = runId;
    setPackets([]);
    setSelectedIndex(null);
    setError("");
    setNotice("");
    setElapsedMs(0);
    setStartedAt(Date.now());
    setCapturing(true);

    try {
      await hostCaptureStart(host.id, runId, opts, (event: CaptureEvent) => {
        if (activeRunIdRef.current !== runId && captureIdRef.current !== runId) return;
        if (event.type === "started") {
          setNotice(`正在监听 ${event.interfaceName}`);
        } else if (event.type === "packet") {
          setPackets((prev) =>
            prev.length >= MAX_UI_PACKETS ? prev : [...prev, event.packet],
          );
        } else if (event.type === "completed") {
          setNotice(
            event.droppedNotice || `抓包完成，共捕获 ${event.capturedCount} 个数据包`,
          );
        } else if (event.type === "error") {
          setError(event.message);
        }
      });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      if (activeRunIdRef.current === runId) {
        activeRunIdRef.current = null;
      }
      setCapturing(false);
    }
  }

  async function stopCapture() {
    const runId = activeRunIdRef.current;
    if (!runId) return;
    setNotice("正在停止抓包…");
    try {
      await hostCaptureStop(runId);
    } catch (cause) {
      toast.error(errorMessage(cause));
    }
  }

  async function clearCapture() {
    setPackets([]);
    setSelectedIndex(null);
    setError("");
    setNotice("");
    setElapsedMs(0);
    try {
      await hostCaptureClear(captureIdRef.current);
    } catch {
      // ignore cleanup error
    }
  }

  async function exportPcap() {
    try {
      const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
      const safeHost = (host.name || host.address || "host").replace(
        /[^A-Za-z0-9._-]+/g,
        "_",
      );
      const res = await hostCaptureExport(
        captureIdRef.current,
        `${safeHost}-${iface.trim() || "any"}-${stamp}.pcap`,
      );
      if (!res.cancelled) {
        toast.success(`已导出抓包文件${res.path ? `：${res.path}` : ""}`);
      }
    } catch (cause) {
      toast.error(errorMessage(cause));
    }
  }

  async function saveAsDefaults() {
    const opts = currentOptions();
    setSavingDefaults(true);
    try {
      await onSaveDefaults({
        captureInterface: opts.interfaceName,
        captureDefaultFilter: opts.filter,
        capturePacketLimit: Math.max(10, opts.packetLimit),
        captureDurationSecs: Math.max(5, opts.durationSecs),
        captureSnaplen: opts.snaplen,
        captureUseSudo: opts.useSudo,
      });
      toast.success("已保存为全局默认抓包配置");
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      setSavingDefaults(false);
    }
  }

  const terminalCmd = useMemo(
    () => buildTerminalTcpdumpCommand(currentOptions()),
    [currentOptions],
  );

  async function copyTerminalCommand() {
    try {
      await navigator.clipboard.writeText(terminalCmd);
      toast.success("已复制 tcpdump 命令");
    } catch {
      toast.error("复制失败");
    }
  }

  async function runInTerminal() {
    const handle = getTerminal();
    if (!handle) {
      toast.error("当前终端尚未就绪");
      return;
    }
    try {
      await handle.execute(terminalCmd);
      toast.success("已发送到当前终端执行（按 Ctrl+C 可随时中断）");
    } catch (cause) {
      toast.error(errorMessage(cause));
    }
  }

  const keyword = searchQuery.trim().toLowerCase();
  const filteredPackets = useMemo(() => {
    return packets.filter((pkt) => {
      if (protoFilter !== "ALL") {
        if (protoFilter === "ICMP") {
          if (pkt.protocol !== "ICMP" && pkt.protocol !== "ICMPv6") return false;
        } else if (pkt.protocol !== protoFilter) {
          return false;
        }
      }
      if (!keyword) return true;
      return [pkt.protocol, pkt.src, pkt.dst, pkt.info, pkt.flags ?? ""].some((v) =>
        v.toLowerCase().includes(keyword),
      );
    });
  }, [packets, protoFilter, keyword]);

  const selectedPacket = useMemo(
    () => packets.find((pkt) => pkt.index === selectedIndex) ?? null,
    [packets, selectedIndex],
  );

  const ifaceOptions = useMemo(() => {
    const list = Array.from(new Set([...interfaces, iface.trim()].filter(Boolean)));
    return list.map((name) => ({
      value: name,
      label:
        name === "any"
          ? "any · 全部网卡"
          : name === "lo" || name === "lo0"
            ? `${name} · 本地回环`
            : name,
    }));
  }, [interfaces, iface]);

  return (
    <section className="ai-panel capture-panel" hidden={!visible}>
      <header>
        <div>
          <PackageSearch />
          <strong>网络抓包</strong>
          <span>{host.name}</span>
        </div>
        <div className="ai-panel__actions">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="抓包默认配置"
            title="在设置中管理抓包默认配置"
            onClick={onOpenSettings}
          >
            <Settings2 />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="关闭抓包"
            title="关闭抓包"
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
      </header>

      {isRdp ? (
        <div className="capture-body">
          <Alert>
            <AlertDescription>
              RDP 图形会话暂不支持网络抓包，请切换到 Linux SSH 主机。
            </AlertDescription>
          </Alert>
        </div>
      ) : (
        <div className="capture-body">
          <div className="capture-config">
            <div className="capture-config__header">
              <button
                type="button"
                className="capture-config__toggle"
                onClick={() => setConfigOpen((value) => !value)}
              >
                <span>抓包参数</span>
                <small>
                  {iface || "any"} · {packetLimit} 包 · {durationSecs}s
                  {useSudo ? " · sudo" : ""}
                </small>
                {configOpen ? <ChevronUp /> : <ChevronDown />}
              </button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="capture-save-default"
                disabled={savingDefaults}
                title="将当前参数保存为全局默认配置"
                onClick={() => void saveAsDefaults()}
              >
                <BookmarkCheck />
                设为默认
              </Button>
            </div>

            {configOpen ? (
              <div className="capture-config__fields">
                <div className="capture-row">
                  <div className="capture-field capture-field--grow">
                    <span>网卡接口</span>
                    <div className="capture-iface-row">
                      <Choice
                        label="网卡接口"
                        value={iface}
                        onChange={setIface}
                        options={ifaceOptions}
                        disabled={capturing}
                        triggerClassName="capture-select-trigger"
                        contentClassName="capture-select-content"
                        contentPosition="popper"
                      />
                      {isLocalSsh ? (
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="outline"
                          className="capture-iface-refresh"
                          aria-label="刷新网卡"
                          title="探测远端网卡列表"
                          disabled={capturing || probingIfaces}
                          onClick={() => void refreshInterfaces(false)}
                        >
                          <RefreshCw className={probingIfaces ? "spin" : undefined} />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>

                <div className="capture-field">
                  <div className="capture-field__label-row">
                    <span>BPF 过滤表达式</span>
                    <div className="capture-presets">
                      {BPF_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          disabled={capturing}
                          data-active={filter.trim() === preset.expr}
                          onClick={() => setFilter(preset.expr)}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <Input
                    aria-label="BPF 过滤表达式"
                    placeholder="如 tcp port 443 and host 10.0.0.1（留空抓全部）"
                    value={filter}
                    disabled={capturing}
                    onChange={(event) => setFilter(event.target.value)}
                  />
                </div>

                <div className="capture-grid-3">
                  <label className="capture-field">
                    <span>最大包数</span>
                    <Input
                      type="number"
                      min={1}
                      max={5000}
                      value={packetLimit}
                      disabled={capturing}
                      onChange={(event) => setPacketLimit(Number(event.target.value))}
                    />
                  </label>
                  <label className="capture-field">
                    <span>超时（秒）</span>
                    <Input
                      type="number"
                      min={1}
                      max={300}
                      value={durationSecs}
                      disabled={capturing}
                      onChange={(event) => setDurationSecs(Number(event.target.value))}
                    />
                  </label>
                  <label className="capture-field">
                    <span>截断字节</span>
                    <Choice
                      label="截断字节"
                      value={String(snaplen)}
                      onChange={(value) => setSnaplen(Number(value))}
                      disabled={capturing}
                      triggerClassName="capture-select-trigger"
                      contentClassName="capture-select-content"
                      contentPosition="popper"
                      options={[
                        { value: "128", label: "128 B" },
                        { value: "256", label: "256 B" },
                        { value: "1500", label: "1500 B" },
                        { value: "65535", label: "65535 B" },
                        { value: "0", label: "完整" },
                      ]}
                    />
                  </label>
                </div>

                <label className="capture-sudo-toggle">
                  <input
                    type="checkbox"
                    checked={useSudo}
                    disabled={capturing}
                    onChange={(event) => setUseSudo(event.target.checked)}
                  />
                  <span>使用 sudo -n 免密执行 tcpdump（非 root 用户需要）</span>
                </label>
              </div>
            ) : null}

            {isLocalSsh ? (
              <div className="capture-actions">
                {capturing ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    onClick={() => void stopCapture()}
                  >
                    <Square />
                    停止抓包
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void startCapture()}
                  >
                    <Play />
                    开始抓包
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={capturing || packets.length === 0}
                  onClick={() => void clearCapture()}
                >
                  <Trash2 />
                  清空
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={capturing || packets.length === 0}
                  onClick={() => void exportPcap()}
                >
                  <Download />
                  导出 .pcap
                </Button>
              </div>
            ) : (
              <div className="capture-platform-box">
                <p>
                  平台托管主机通过交互式通道连接，请生成命令后在当前终端执行：
                </p>
                <pre>{terminalCmd}</pre>
                <div className="capture-actions">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void runInTerminal()}
                  >
                    <Terminal />
                    在终端执行
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void copyTerminalCommand()}
                  >
                    <Copy />
                    复制命令
                  </Button>
                </div>
              </div>
            )}
          </div>

          {error ? (
            <Alert variant="destructive" className="capture-alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          {isLocalSsh ? (
            <>
              <div className="capture-status-bar">
                <div className="capture-status-bar__info">
                  <span className="capture-status-dot" data-running={capturing} />
                  <span>
                    {capturing
                      ? `抓包中 · ${formatElapsed(elapsedMs)}`
                      : notice || "就绪（依赖远端 tcpdump）"}
                  </span>
                </div>
                <span className="capture-status-bar__count">
                  {filteredPackets.length === packets.length
                    ? `${packets.length} 包`
                    : `${filteredPackets.length} / ${packets.length} 包`}
                </span>
              </div>

              <div className="capture-filter-bar">
                <label className="capture-search">
                  <Search aria-hidden="true" />
                  <SearchInput
                    aria-label="筛选数据包"
                    placeholder="过滤 IP、端口、标志位或摘要"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                  />
                </label>
                <div className="capture-proto-pills">
                  <div className="capture-proto-pills__group">
                    {["ALL", "TCP", "UDP", "ICMP", "ARP"].map((proto) => (
                      <button
                        key={proto}
                        type="button"
                        data-active={protoFilter === proto}
                        onClick={() => setProtoFilter(proto)}
                      >
                        {proto === "ALL" ? "全部" : proto}
                      </button>
                    ))}
                  </div>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className="capture-expand-btn"
                    aria-label="放大查看抓包分析"
                    title="放大查看抓包分析"
                    onClick={() => {
                      if (selectedIndex == null && filteredPackets.length > 0) {
                        setSelectedIndex(filteredPackets[0].index);
                      }
                      setExpanded(true);
                    }}
                  >
                    <Maximize2 />
                  </Button>
                </div>
              </div>

              <div className="capture-list-wrap">
                {filteredPackets.length === 0 ? (
                  <div className="capture-empty">
                    {capturing
                      ? "正在等待网络报文…"
                      : packets.length > 0
                        ? "没有匹配当前筛选条件的数据包"
                        : "点击「开始抓包」实时捕获并解析远端网络报文，支持导出标准 .pcap 文件"}
                  </div>
                ) : (
                  <table className="capture-table">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>时间</th>
                        <th>协议</th>
                        <th>源 → 目的 / 摘要</th>
                        <th>长度</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredPackets.map((pkt) => (
                        <tr
                          key={pkt.index}
                          data-selected={selectedIndex === pkt.index}
                          onClick={() =>
                            setSelectedIndex((cur) =>
                              cur === pkt.index ? null : pkt.index,
                            )
                          }
                        >
                          <td className="capture-col-num">{pkt.index}</td>
                          <td className="capture-col-time">
                            {formatRelTime(pkt.relativeMs)}
                          </td>
                          <td>
                            <Badge
                              variant="outline"
                              className={`capture-proto capture-proto--${protocolTone(pkt.protocol)}`}
                            >
                              {pkt.protocol}
                            </Badge>
                          </td>
                          <td>
                            <div className="capture-endpoints">
                              {pkt.src} → {pkt.dst}
                            </div>
                            <div className="capture-summary" title={pkt.info}>
                              {pkt.info}
                            </div>
                          </td>
                          <td className="capture-col-len">{pkt.length}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>

              {selectedPacket ? (
                <div className="capture-detail">
                  <div className="capture-detail__head">
                    <strong>
                      报文 #{selectedPacket.index} · {selectedPacket.protocol}（
                      {selectedPacket.capturedLength}/{selectedPacket.length} B）
                    </strong>
                    <div className="capture-detail__actions">
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        title="复制 Hex 报文"
                        aria-label="复制 Hex 报文"
                        onClick={() => {
                          void navigator.clipboard
                            .writeText(selectedPacket.hexDump)
                            .then(() => toast.success("已复制报文十六进制"))
                            .catch(() => toast.error("复制失败"));
                        }}
                      >
                        <Copy />
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        title="关闭详情"
                        aria-label="关闭详情"
                        onClick={() => setSelectedIndex(null)}
                      >
                        <X />
                      </Button>
                    </div>
                  </div>
                  <div className="capture-detail__meta">
                    <span>
                      {selectedPacket.src} → {selectedPacket.dst}
                    </span>
                    {selectedPacket.flags ? (
                      <span>Flags: {selectedPacket.flags}</span>
                    ) : null}
                  </div>
                  <pre className="capture-detail__hex">
                    {selectedPacket.hexDump}
                  </pre>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      )}

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent
          showCloseButton={false}
          className="capture-expand-dialog sm:max-w-none"
        >
          <DialogHeader className="capture-expand-dialog__header">
            <div className="capture-expand-dialog__title-row">
              <div className="capture-expand-dialog__title">
                <PackageSearch />
                <DialogTitle>网络抓包分析 · {host.name}</DialogTitle>
                <span className="capture-expand-dialog__meta">
                  {capturing
                    ? `抓包中 · ${formatElapsed(elapsedMs)}`
                    : notice || "就绪"}
                  {" · "}
                  {filteredPackets.length === packets.length
                    ? `${packets.length} 包`
                    : `${filteredPackets.length} / ${packets.length} 包`}
                </span>
              </div>
              <div className="capture-expand-dialog__actions">
                {capturing ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    onClick={() => void stopCapture()}
                  >
                    <Square />
                    停止抓包
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={packets.length === 0}
                    onClick={() => void exportPcap()}
                  >
                    <Download />
                    导出 .pcap
                  </Button>
                )}
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="关闭放大视图"
                  title="关闭放大视图"
                  onClick={() => setExpanded(false)}
                >
                  <X />
                </Button>
              </div>
            </div>
            <DialogDescription className="sr-only">
              宽屏查看捕获的网络数据包详情与十六进制报文内容
            </DialogDescription>
          </DialogHeader>

          <div className="capture-expand-toolbar">
            <label className="capture-search capture-expand-search">
              <Search aria-hidden="true" />
              <SearchInput
                aria-label="筛选数据包（放大视图）"
                placeholder="过滤源/目的 IP、端口、TCP Flags 或摘要"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
              />
            </label>
            <div className="capture-proto-pills__group">
              {["ALL", "TCP", "UDP", "ICMP", "ARP"].map((proto) => (
                <button
                  key={proto}
                  type="button"
                  data-active={protoFilter === proto}
                  onClick={() => setProtoFilter(proto)}
                >
                  {proto === "ALL" ? "全部" : proto}
                </button>
              ))}
            </div>
          </div>

          <div className="capture-expand-body">
            <div className="capture-expand-table-wrap">
              {filteredPackets.length === 0 ? (
                <div className="capture-empty">
                  {capturing
                    ? "正在等待网络报文…"
                    : packets.length > 0
                      ? "没有匹配当前筛选条件的数据包"
                      : "暂无抓包数据"}
                </div>
              ) : (
                <table className="capture-expand-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>时间</th>
                      <th>协议</th>
                      <th>源地址</th>
                      <th>目的地址</th>
                      <th>长度</th>
                      <th>摘要信息</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredPackets.map((pkt) => (
                      <tr
                        key={pkt.index}
                        data-selected={selectedIndex === pkt.index}
                        onClick={() => setSelectedIndex(pkt.index)}
                      >
                        <td className="capture-col-num">{pkt.index}</td>
                        <td className="capture-col-time">
                          {formatRelTime(pkt.relativeMs)}
                        </td>
                        <td>
                          <Badge
                            variant="outline"
                            className={`capture-proto capture-proto--${protocolTone(pkt.protocol)}`}
                          >
                            {pkt.protocol}
                          </Badge>
                        </td>
                        <td className="capture-expand-col-addr" title={pkt.src}>
                          {pkt.src}
                        </td>
                        <td className="capture-expand-col-addr" title={pkt.dst}>
                          {pkt.dst}
                        </td>
                        <td className="capture-col-len">{pkt.length}</td>
                        <td className="capture-expand-col-info" title={pkt.info}>
                          {pkt.info}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="capture-expand-inspector">
              {selectedPacket ? (
                <>
                  <div className="capture-detail__head">
                    <strong>
                      报文 #{selectedPacket.index} · {selectedPacket.protocol}（
                      {selectedPacket.capturedLength}/{selectedPacket.length} B）
                    </strong>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(selectedPacket.hexDump)
                          .then(() => toast.success("已复制报文十六进制"))
                          .catch(() => toast.error("复制失败"));
                      }}
                    >
                      <Copy />
                      复制 Hex
                    </Button>
                  </div>
                  <div className="capture-expand-kv">
                    <span>
                      源地址：<code>{selectedPacket.src}</code>
                    </span>
                    <span>
                      目的地址：<code>{selectedPacket.dst}</code>
                    </span>
                    <span>
                      相对时间：<code>{formatRelTime(selectedPacket.relativeMs)}</code>
                    </span>
                    {selectedPacket.flags ? (
                      <span>
                        Flags：<code>{selectedPacket.flags}</code>
                      </span>
                    ) : null}
                  </div>
                  <div className="capture-expand-summary-line">
                    {selectedPacket.info}
                  </div>
                  <pre className="capture-detail__hex capture-expand-hex">
                    {selectedPacket.hexDump}
                  </pre>
                </>
              ) : (
                <div className="capture-empty">
                  点击上方任意数据包即可查看详细字段与十六进制报文
                </div>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
