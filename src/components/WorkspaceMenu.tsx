import { useEffect, useState } from "react";
import { ChevronRight, Database, LayoutPanelTop, Pencil, Save, Server, TerminalSquare, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { command, errorMessage, type Host } from "@/lib/api";
import { databaseEngineLabel, type DatabaseConnection } from "@/lib/databases";
import { resolveWorkspace, type ResolvedWorkspace, type WorkspaceLayout } from "@/lib/workspaces";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";

interface Workspace {
  id: string;
  name: string;
  layout: string;
}

type Action = "保存" | "重命名" | "更新" | "删除" | "恢复";
type Panel = { action: Action; item: Workspace };

const actions = [
  ["更新", Save], ["重命名", Pencil], ["删除", Trash2],
] as const;

function RestoreRow({ icon: Icon, name, endpoint, detail }: {
  icon: typeof Server;
  name: string;
  endpoint?: { address: string; port: number };
  detail: string;
}) {
  const address = endpoint && `${endpoint.address}:${endpoint.port}`;
  return (
    <li className="flex h-8 items-center gap-2">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate" title={name}>{name}</span>
      {address && <span className="w-2/5 truncate text-muted-foreground" title={address}>{address}</span>}
      <span className="min-w-14 shrink-0 text-right text-muted-foreground">{detail}</span>
    </li>
  );
}

function RestorePreview({ terminals, mysql }: ResolvedWorkspace) {
  const sessions = new Map<string | null, { host?: Host; count: number }>();
  for (const { hostId, host } of terminals) {
    const group = sessions.get(hostId);
    if (group) group.count++;
    else sessions.set(hostId, { host, count: 1 });
  }

  return (
    <ul className="max-h-[min(256px,40vh)] overflow-y-auto overscroll-contain text-xs">
      {Array.from(sessions, ([hostId, { host, count }]) => (
        <RestoreRow
          key={hostId ?? "shell"}
          icon={hostId === null ? TerminalSquare : Server}
          name={hostId === null ? "本机终端" : host?.name ?? "SSH 主机不存在"}
          endpoint={host}
          detail={hostId !== null && !host ? "将跳过" : `${count} 个会话`}
        />
      ))}
      {mysql.map(({ tab, connection }) => (
        <RestoreRow
          key={tab.id}
          icon={Database}
          name={tab.title}
          endpoint={connection}
          detail={connection ? databaseEngineLabel(connection.engine) : "连接不存在，将跳过"}
        />
      ))}
    </ul>
  );
}

export function WorkspaceMenu({ ready, current, hosts, connections, editing, onRestore }: {
  ready: boolean;
  current: WorkspaceLayout;
  hosts: Host[];
  connections: DatabaseConnection[];
  editing: boolean;
  onRestore: (workspace: ResolvedWorkspace, connect: boolean) => void;
}) {
  const [items, setItems] = useState<Workspace[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const empty = !current.terminals.length && !current.mysql.length;
  const preview = panel?.action === "恢复"
    ? resolveWorkspace(JSON.parse(panel.item.layout), hosts, connections) : null;
  const canRestore = !editing && (preview?.terminals.some(({ hostId, host }) => !hostId || host)
    || preview?.mysql.some(({ connection }) => connection));
  const naming = panel?.action === "保存" || panel?.action === "重命名";

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void command<Workspace[]>("workspace_list").then((rows) => {
      if (!cancelled) setItems(rows);
    }).catch((error) => toast.error(errorMessage(error)));
    return () => { cancelled = true; };
  }, [ready]);

  function open(action: Action, item: Workspace) {
    setName(item.name);
    setPanel({ action, item });
  }
  async function submit() {
    if (!panel || panel.action === "恢复" || busy) return;
    const { action, item } = panel;
    const { id } = item;
    const title = name.trim();
    if (naming && items.some((row) => row.id !== id && row.name === title)) {
      toast.error("工作区名称已存在");
      return;
    }
    setBusy(true);
    try {
      if (action === "删除") {
        await command("workspace_delete", { id });
        setItems((rows) => rows.filter((row) => row.id !== id));
      } else {
        const next = { id, name: title, layout: action === "更新" ? JSON.stringify(current) : item.layout };
        await command("workspace_save", { item: next });
        setItems((rows) => [next, ...rows.filter((row) => row.id !== id)]);
      }
      setPanel(null);
      toast.success(`工作区已${action}`);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  function restore(connect: boolean) {
    if (!preview || !canRestore) return;
    onRestore(preview, connect);
    setPanel(null);
  }
  return (
    <>
      <DropdownMenu onOpenChange={(open) => { if (!open) setExpanded(false); }}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" title="工作区" aria-label="工作区" disabled={!ready}>
            <LayoutPanelTop className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="workspace-menu" align="end">
          <DropdownMenuItem disabled={empty} onSelect={() => open("保存", { id: crypto.randomUUID(), name: "", layout: JSON.stringify(current) })}>
            <Save /> 保存当前工作区
          </DropdownMenuItem>
          {items.length > 0 && (
            <>
              <DropdownMenuItem
                aria-expanded={expanded}
                onSelect={(event) => {
                  event.preventDefault();
                  setExpanded(!expanded);
                }}
              >
                <LayoutPanelTop /> 恢复工作区
                <ChevronRight className={expanded ? "ml-auto rotate-90" : "ml-auto"} />
              </DropdownMenuItem>
              {expanded && (
                <div role="group" aria-label="已保存的工作区" className="max-h-[min(224px,45vh)] overflow-y-auto overscroll-contain">
                  {items.map((item) => (
                    <div key={item.id} className="workspace-menu-row">
                      <DropdownMenuItem className="min-w-0 flex-1" onSelect={() => open("恢复", item)}>
                        <span className="max-w-56 truncate" title={item.name}>{item.name}</span>
                      </DropdownMenuItem>
                      <div role="group" aria-label={`${item.name} 的操作`} className="workspace-menu-actions">
                        {actions.map(([action, Icon]) => (
                          <DropdownMenuItem key={action} title={action} aria-label={action}
                            disabled={action === "更新" && empty} onSelect={() => open(action, item)}>
                            <Icon />
                          </DropdownMenuItem>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={ready && !!panel} onOpenChange={(value) => { if (!value) setPanel(null); }}>
        {panel && (
          <DialogContent className="host-folder-dialog max-h-[calc(100dvh-2rem)] grid-cols-1">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <span className="shrink-0">{panel.action}工作区</span>
                {panel.action === "恢复" && (
                  <span className="truncate text-xs font-normal text-muted-foreground" title={panel.item.name}>
                    {panel.item.name}
                  </span>
                )}
              </DialogTitle>
              <DialogDescription className={panel.action === "恢复" ? "sr-only" : "break-all"}>
                {panel.action === "删除" ? `确定删除“${panel.item.name}”？`
                  : panel.action === "更新" ? `用当前布局覆盖“${panel.item.name}”？`
                  : panel.action === "恢复" ? "工作区预览"
                  : "仅保存布局和连接引用，不保存终端内容或 SQL。"}
              </DialogDescription>
            </DialogHeader>
            {preview ? (
              <>
                <RestorePreview {...preview} />
                {editing && <p className="text-xs text-destructive">请先处理未保存的更改或等待 SQL 执行结束。</p>}
                <DialogFooter className="flex-wrap">
                  <Button variant="ghost" onClick={() => setPanel(null)}>取消</Button>
                  <Button variant="outline" disabled={!canRestore} onClick={() => restore(false)}>仅恢复布局</Button>
                  <Button disabled={!canRestore} onClick={() => restore(true)}>恢复并连接</Button>
                </DialogFooter>
              </>
            ) : (
              <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
                {naming && (
                  <div className="host-folder-form">
                    <label htmlFor="workspace-name">名称</label>
                    <Input id="workspace-name" autoFocus aria-label="工作区名称" placeholder="请输入工作区名称"
                      value={name} onChange={(event) => setName(event.target.value)} />
                  </div>
                )}
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setPanel(null)}>取消</Button>
                  <Button type="submit" variant={panel.action === "删除" ? "destructive" : "default"}
                    disabled={busy || !name.trim()}>{panel.action}</Button>
                </DialogFooter>
              </form>
            )}
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
