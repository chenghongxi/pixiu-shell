import { useState } from "react";
import { ChevronRight, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import catalog from "@/lib/mcp-builtins.json";
import { toast } from "sonner";
import {
  command,
  errorMessage,
  type LocalHost,
  type McpServer,
  type Preferences,
} from "@/lib/api";
import { Choice } from "./Choice";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

const transports = [
  { value: "http", label: "Streamable HTTP" },
  { value: "sse", label: "SSE" },
  { value: "stdio", label: "STDIO" },
];

// Tool-specific SSH bindings (e.g. reading a local log) are not remote APIs.
const independent = catalog
  .filter((item) => item.endpoint)
  .map((item) => ({
    ...item,
    tools: Object.fromEntries(
      Object.entries(item.tools).filter(([, tool]) => !("ssh" in tool)),
    ),
  }));

export function McpSettings({
  hosts,
  preferences,
  onSave,
}: {
  hosts: LocalHost[];
  preferences: Preferences;
  onSave: (value: Preferences) => Promise<void>;
}) {
  const servers = preferences.aiMcpServers;
  const scopes = [
    { value: "global", label: "全局" },
    ...hosts.flatMap((host) =>
      host.id
        ? [
            {
              value: host.id,
              label: `${host.name} · ${host.username}@${host.address}:${host.port}`,
            },
          ]
        : [],
    ),
  ];
  function scopeName(id?: string) {
    return (
      scopes.find((item) => item.value === (id ?? "global"))?.label ??
      "原主机不可用"
    );
  }
  const [draft, setDraft] = useState<McpServer>();
  const [token, setToken] = useState("");
  const [available, setAvailable] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<McpServer>();
  const original = servers.find((s) => s.id === draft?.id);
  const provider = independent.find((p) => p.id === draft?.builtin);
  const account = ["mysql", "redis", "postgresql", "rabbitmq"].includes(
    provider?.id ?? "",
  );
  const stored =
    original?.bearer &&
    original.target === draft?.target &&
    (!account || original.args[0] === draft?.args[0]);
  const secret = account ? token : token.trim();
  const tools: Record<string, { label: string } | undefined> =
    provider?.tools ?? {};
  function edit(server?: McpServer) {
    setToken("");
    const builtin = independent.find((p) => p.id === server?.builtin);
    setAvailable(builtin && Object.keys(builtin.tools));
    setDraft(server);
  }
  function resetConnection(patch: Partial<McpServer>) {
    if (!draft) return;
    if (draft.builtin) {
      setDraft({ ...draft, ...patch });
      return;
    }
    setAvailable(undefined);
    setDraft({ ...draft, ...patch, tools: [] });
  }
  async function perform(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  async function discover(server: McpServer) {
    const tools = await command<string[]>("ai_mcp_discover", {
      server,
      token: secret || null,
    });
    if (server.builtin) {
      toast.success(`连接成功，已验证 ${tools.length} 个只读工具`);
      return;
    }
    setAvailable(tools);
    setDraft({
      ...server,
      tools: server.tools.filter((name) => tools.includes(name)),
    });
    toast.success(`连接成功，发现 ${tools.length} 个工具`);
  }
  async function save(server: McpServer) {
    const previous = servers.find((s) => s.id === server.id);
    if (server.bearer && secret)
      await command("ai_mcp_key", { server, token: secret });
    const next = previous
      ? servers.map((s) => (s.id === server.id ? server : s))
      : [...servers, server];
    await onSave({ ...preferences, aiMcpServers: next });
    edit();
    if (previous?.bearer && !server.bearer)
      await command("ai_mcp_key", { server: previous, token: "" });
  }
  const local = draft?.transport === "stdio";
  const ready =
    !!draft?.name.trim() &&
    !!draft.target.trim() &&
    (!account || provider?.id === "redis" || !!draft.args[0]?.trim()) &&
    (provider?.id !== "redis" || !draft.args.length || draft.bearer) &&
    (!draft.bearer || !!secret || stored);
  return (
    <>
      <section aria-label="内置服务" className="border-b pb-3">
        <div className="flex items-center gap-2 py-3 text-xs">
          <strong className="font-medium">内置服务</strong>
          <span className="text-muted-foreground">
            {preferences.aiAgentEnabled
              ? "SSH · 按需检测 · 只读"
              : "SSH 与 MCP 排查已关闭"}
          </span>
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,205px),1fr))] items-start gap-x-5">
          {catalog.map((item) => {
            const entries = Object.entries(item.tools);
            return (
              <details key={item.id} className="group min-w-0">
                <summary className="flex cursor-pointer items-center gap-2 py-2 text-xs hover:text-primary">
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-open:rotate-90" />
                  {item.name}
                  <span className="ml-auto text-[11px] text-muted-foreground">
                    {entries.length} 个工具
                  </span>
                </summary>
                <ul className="list-disc space-y-1 pb-2 pl-6 text-[11px] leading-relaxed text-muted-foreground">
                  {entries.map(([name, tool]) => (
                    <li key={name}>
                      {tool.label}
                      {(!item.endpoint || "ssh" in tool) && "（仅 SSH）"}
                    </li>
                  ))}
                </ul>
              </details>
            );
          })}
        </div>
      </section>
      <div className="identity-list">
        <div className="identity-list__row">
          <strong>独立连接</strong>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                className="host-primary-action ml-auto"
                variant="outline"
                size="sm"
                disabled={busy}
              >
                <Plus /> 添加独立连接
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {independent.map((item) => (
                <DropdownMenuItem
                  key={item.id}
                  onSelect={() =>
                    edit({
                      id: crypto.randomUUID(),
                      builtin: item.id,
                      transport: "builtin",
                      name: item.name,
                      target: "",
                      args: [],
                      enabled: true,
                      tools: Object.keys(item.tools),
                      bearer: false,
                    })
                  }
                >
                  {item.name}
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem
                onSelect={() =>
                  edit({
                    id: crypto.randomUUID(),
                    name: "",
                    target: "",
                    args: [],
                    enabled: true,
                    tools: [],
                    transport: "http",
                    bearer: false,
                  })
                }
              >
                自定义 MCP 服务
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {servers.map((server) => (
          <div key={server.id} className="identity-list__row">
            <span className="identity-list__detail">
              <strong>{server.name}</strong>
              <span className="ai-gateway-meta">
                {catalog.find((item) => item.id === server.builtin)?.name ??
                  transports.find((t) => t.value === server.transport)
                    ?.label}{" "}
                · 已选 {server.tools.length} 个工具 · {scopeName(server.hostId)}
              </span>
            </span>
            <div className="flex items-center gap-1">
              <input
                type="checkbox"
                disabled={busy}
                checked={server.enabled}
                aria-label={`启用 ${server.name}`}
                onChange={() =>
                  void perform(() =>
                    save({ ...server, enabled: !server.enabled }),
                  )
                }
              />
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                title="编辑服务与同步工具"
                aria-label={`编辑 ${server.name}`}
                onClick={() => edit(server)}
              >
                <Pencil />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                title="删除服务"
                aria-label={`删除 ${server.name}`}
                onClick={() => setRemoving(server)}
              >
                <Trash2 />
              </Button>
            </div>
          </div>
        ))}
        {!servers.length && (
          <p className="identity-list__empty">暂无独立连接</p>
        )}
      </div>
      <Dialog
        open={!!draft}
        onOpenChange={(open) => {
          if (!open && !busy) edit();
        }}
      >
        {draft && (
          <DialogContent className="identity-dialog identity-dialog--key-form ai-settings-dialog">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!busy && ready && draft.tools.length)
                  void perform(() => save(draft));
              }}
            >
              <DialogHeader>
                <DialogTitle>
                  {original ? "编辑" : "添加"} {provider?.name ?? "MCP 服务"}
                </DialogTitle>
                <DialogDescription className="text-xs">
                  {provider
                    ? "内置只读 · 由本机直连目标服务，可用范围不改变连接地址。"
                    : local
                      ? "测试与启用后将以当前用户身份启动本机程序。仅运行可信程序，参数以明文保存。"
                      : "选中工具的名称、描述和参数结构将提供给模型。外部调用需单独确认。"}
                </DialogDescription>
              </DialogHeader>
              <fieldset
                disabled={busy}
                className="identity-dialog__fields min-w-0 overflow-y-auto max-h-[60vh]"
              >
                <label>
                  <span className="identity-dialog__label">名称</span>
                  <Input
                    aria-label="服务名称"
                    value={draft.name}
                    maxLength={48}
                    onChange={(e) =>
                      setDraft({ ...draft, name: e.target.value })
                    }
                  />
                </label>
                <div className="identity-dialog__choice">
                  <span className="identity-dialog__label">可用范围</span>
                  <Choice
                    label="可用范围"
                    value={draft.hostId ?? "global"}
                    displayValue={scopeName(draft.hostId)}
                    options={scopes}
                    disabled={busy}
                    onChange={(value) =>
                      setDraft({
                        ...draft,
                        hostId: value === "global" ? undefined : value,
                      })
                    }
                  />
                </div>
                {!provider && (
                  <div className="identity-dialog__choice">
                    <span className="identity-dialog__label">传输方式</span>
                    <Choice
                      label="传输方式"
                      value={draft.transport}
                      options={transports}
                      disabled={busy}
                      onChange={(v) => {
                        setToken("");
                        resetConnection({
                          transport: v as McpServer["transport"],
                          target: "",
                          args: [],
                          bearer: false,
                        });
                      }}
                    />
                  </div>
                )}
                <label>
                  <span className="identity-dialog__label">
                    {local ? "程序路径" : "服务地址"}
                  </span>
                  <Input
                    aria-label={local ? "程序路径" : "服务地址"}
                    value={draft.target}
                    placeholder={
                      provider?.endpoint ??
                      (local
                        ? "本机可执行文件绝对路径"
                        : "https://example.com/mcp")
                    }
                    onChange={(e) => {
                      setToken("");
                      resetConnection({ target: e.target.value });
                    }}
                  />
                </label>
                {account && (
                  <label>
                    <span className="identity-dialog__label">用户名</span>
                    <Input
                      aria-label="用户名"
                      value={draft.args[0] ?? ""}
                      maxLength={128}
                      placeholder={
                        provider?.id === "redis"
                          ? "可选，默认账号留空"
                          : "只读账号"
                      }
                      onChange={(e) => {
                        setToken("");
                        resetConnection({
                          args: e.target.value ? [e.target.value] : [],
                        });
                      }}
                    />
                  </label>
                )}
                {local ? (
                  <label>
                    <span className="identity-dialog__label">启动参数</span>
                    <Textarea
                      placeholder="每行一个参数，不含密钥"
                      value={draft.args.join("\n")}
                      onChange={(e) =>
                        resetConnection({ args: e.target.value.split("\n") })
                      }
                    />
                  </label>
                ) : provider?.id === "kafka" ? null : (
                  <>
                    <label>
                      <span className="identity-dialog__label">
                        {account ? "密码认证" : "Bearer 认证"}
                      </span>
                      <input
                        type="checkbox"
                        checked={draft.bearer}
                        onChange={(e) => {
                          setToken("");
                          resetConnection({ bearer: e.target.checked });
                        }}
                      />
                    </label>
                    {draft.bearer && (
                      <label>
                        <span className="identity-dialog__label">
                          {account ? "密码" : "令牌"}
                        </span>
                        <Input
                          type="password"
                          autoComplete="off"
                          placeholder={
                            stored
                              ? "已保存，留空不变"
                              : account
                                ? "密码"
                                : "Bearer Token"
                          }
                          value={token}
                          onChange={(e) => {
                            setToken(e.target.value);
                            resetConnection({});
                          }}
                        />
                      </label>
                    )}
                  </>
                )}
                <div className="flex items-center justify-between text-xs">
                  <span>
                    已选工具 {draft.tools.length} /{" "}
                    {provider ? Object.keys(provider.tools).length : 64}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={
                      !ready || busy || (!!provider && !draft.tools.length)
                    }
                    onClick={() => void perform(() => discover(draft))}
                  >
                    <RefreshCw className={busy ? "animate-spin" : ""} />
                    {provider ? "测试连接" : "测试连接并同步"}
                  </Button>
                </div>
                <div className="grid gap-2 max-h-40 overflow-auto">
                  {(available ?? draft.tools).map((name) => (
                    <label
                      key={name}
                      className="flex items-center gap-2 text-xs"
                    >
                      <input
                        type="checkbox"
                        checked={draft.tools.includes(name)}
                        disabled={
                          draft.tools.length >= 64 &&
                          !draft.tools.includes(name)
                        }
                        onChange={(e) => {
                          setAvailable(available ?? draft.tools);
                          setDraft({
                            ...draft,
                            tools: e.target.checked
                              ? [...draft.tools, name]
                              : draft.tools.filter((t) => t !== name),
                          });
                        }}
                      />
                      <span className="break-all">
                        {tools[name]?.label ?? name}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => edit()}
                >
                  取消
                </Button>
                <Button
                  type="submit"
                  disabled={busy || !ready || !draft.tools.length}
                >
                  保存
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>
      <Dialog
        open={!!removing}
        onOpenChange={(v) => {
          if (!v && !busy) setRemoving(undefined);
        }}
      >
        {removing && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>删除 MCP 服务</DialogTitle>
              <DialogDescription>
                删除 {removing.name} 及其本机凭据？
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setRemoving(undefined)}
              >
                取消
              </Button>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    await onSave({
                      ...preferences,
                      aiMcpServers: servers.filter((s) => s.id !== removing.id),
                    });
                    setRemoving(undefined);
                    if (removing.bearer)
                      await command("ai_mcp_key", {
                        server: removing,
                        token: "",
                      });
                  })
                }
              >
                删除
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
