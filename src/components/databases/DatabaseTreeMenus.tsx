import { useEffect, useLayoutEffect, useRef } from "react";
import { Folder, FolderPlus, Pencil, Plus, Tag, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import type { DatabaseConnectionsState } from "@/lib/use-database-connections";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";

export function DatabaseTreeMenus({
  state,
  onCreateConnection,
}: {
  state: DatabaseConnectionsState;
  onCreateConnection: (group: string) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!state.treeMenu) return;
    const close = () => state.setTreeMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [state.treeMenu, state.setTreeMenu]);
  useLayoutEffect(() => {
    const node = menuRef.current;
    if (!state.treeMenu || !node) return;
    node.style.left = `${Math.max(8, Math.min(state.treeMenu.x, window.innerWidth - node.offsetWidth - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(state.treeMenu.y, window.innerHeight - node.offsetHeight - 8))}px`;
  }, [state.treeMenu]);
  const menu = state.treeMenu;
  const menuGroup = menu?.kind === "group" ? menu.group : null;
  return (
    <>
      {menu ? (
        <div
          ref={menuRef}
          className="host-tree-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {state.groupBy === "group" ? (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => state.openFolderCreate(menuGroup)}
              >
                <FolderPlus />
                创建文件夹
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  state.setTreeMenu(null);
                  onCreateConnection(menuGroup ?? "");
                }}
              >
                <Plus />
                新建连接
              </button>
              {menuGroup ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => state.openFolderRename(menuGroup)}
                  >
                    <Pencil />
                    重命名
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      state.setFolderDeletePath(menuGroup);
                      state.setTreeMenu(null);
                    }}
                  >
                    <Trash2 />
                    删除
                  </button>
                </>
              ) : null}
            </>
          ) : null}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              state.setTreeMenu(null);
              state.showList(null);
              state.setGroupBy(state.groupBy === "group" ? "tag" : "group");
            }}
          >
            {state.groupBy === "group" ? <Tag /> : <Folder />}
            {state.groupBy === "group" ? "按标签分组" : "按文件夹分组"}
          </button>
        </div>
      ) : null}
      <Dialog
        open={!!state.folderDialog}
        onOpenChange={(open) => {
          if (!open) state.closeFolderDialog();
        }}
      >
        <DialogContent
          className="host-folder-dialog"
          showCloseButton={!state.folderBusy}
        >
          <DialogHeader>
            <DialogTitle>
              {state.folderDialog?.kind === "rename"
                ? "重命名文件夹"
                : "新建文件夹"}
            </DialogTitle>
            <DialogDescription>
              {state.folderDialog?.kind === "rename"
                ? "请输入新的文件夹名称。"
                : state.folderDialog?.kind === "create" &&
                    state.folderDialog.parent
                  ? `将在“${state.folderDialog.parent}”下创建子文件夹。`
                  : "创建后的文件夹可用于整理数据库连接。"}
            </DialogDescription>
          </DialogHeader>
          <div className="host-folder-form">
            <label htmlFor="database-folder-name">名称</label>
            <Input
              id="database-folder-name"
              autoFocus
              maxLength={120}
              placeholder="请输入文件夹名称"
              value={state.folderName}
              onChange={(event) => state.setFolderName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                void state.saveFolder().catch((error) =>
                  toast.error(errorMessage(error)),
                );
              }}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={state.folderBusy}
              onClick={() => state.closeFolderDialog()}
            >
              取消
            </Button>
            <Button
              disabled={state.folderBusy}
              onClick={() => {
                const kind = state.folderDialog?.kind;
                void state.saveFolder().then(
                  (saved) => {
                    if (saved)
                      toast.success(
                        kind === "rename" ? "文件夹已重命名" : "文件夹已创建",
                      );
                  },
                  (error) => toast.error(errorMessage(error)),
                );
              }}
            >
              {state.folderBusy ? "保存中..." : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DeleteConfirmDialog
        open={!!state.folderDeletePath}
        label={`确定要删除文件夹“${state.folderDeletePath}”吗？`}
        hint="子文件夹会一并删除，其中的连接将变为未分组。"
        loading={state.folderBusy}
        onOpenChange={(open) => {
          if (!open && !state.folderBusy) state.setFolderDeletePath(null);
        }}
        onConfirm={() =>
          void state.deleteFolder().then(
            () => toast.success("文件夹已删除"),
            (error) => toast.error(errorMessage(error)),
          )
        }
      >
        确定要删除文件夹 “<strong>{state.folderDeletePath}</strong>” 吗？
      </DeleteConfirmDialog>
    </>
  );
}
