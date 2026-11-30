import { useEffect, useRef, useState } from "react";
import { LoaderCircle, UploadCloud } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { command, errorMessage } from "@/lib/api";

type BatchImportPreview = {
  path: string;
  valid: BatchImportPreviewRow[];
  skipped: BatchImportUnavailableRow[];
  invalid: BatchImportUnavailableRow[];
};

type BatchImportPreviewRow = {
  row: number;
  name: string;
  address: string;
  username: string;
  port: number;
};

type BatchImportUnavailableRow = {
  row: number;
  name: string;
  address: string;
  reason: string;
};

/** 客户端会话解析结果，字段与后端 `ImportedSession` 一致。 */
type ImportedSession = {
  name: string;
  address: string;
  port: number;
  username: string;
  group: string;
  identityFile: string;
  note: string;
  source: string;
  warnings: string[];
};

type ScanItem = ImportedSession & {
  status: "new" | "duplicate" | "invalid";
  reason: string;
};

type ScanResult = {
  source: string;
  path: string;
  scanned: number;
  items: ScanItem[];
};

/** 模板文件（Excel / YAML）与客户端导出文件的扩展名。 */
const TEMPLATE_PATTERN = /\.(xlsx|xls|yaml|yml)$/i;
const CLIENT_PATTERN = /\.(xsh|xts|ini|xml)$/i;
const FORMAT_HINT =
  "支持 .xlsx / .xls / .yaml / .yml / .xsh / .xts / .ini / .xml 格式";

/** 与主机管理页面一致的 Element Plus InfoFilled 图标。 */
export function NoticeInfoIcon() {
  return (
    <svg
      className="batch-import-note__icon"
      viewBox="0 0 1024 1024"
      aria-hidden="true"
    >
      <path
        fill="currentColor"
        d="M512 64a448 448 0 1 1 0 896.064A448 448 0 0 1 512 64m67.2 275.072c33.28 0 60.288-23.104 60.288-57.344s-27.072-57.344-60.288-57.344c-33.28 0-60.16 23.104-60.16 57.344s26.88 57.344 60.16 57.344M590.912 699.2c0-6.848 2.368-24.64 1.024-34.752l-52.608 60.544c-10.88 11.456-24.512 19.392-30.912 17.28a12.99 12.99 0 0 1-8.256-14.72l87.68-276.992c7.168-35.136-12.544-67.2-54.336-71.296-44.096 0-108.992 44.736-148.48 101.504 0 6.784-1.28 23.68.064 33.792l52.544-60.608c10.88-11.328 23.552-19.328 29.952-17.152a12.8 12.8 0 0 1 7.808 16.128L388.48 728.576c-10.048 32.256 8.96 63.872 55.04 71.04 67.84 0 107.904-43.648 147.456-100.416z"
      />
    </svg>
  );
}

function toSession(item: ScanItem): ImportedSession {
  return {
    name: item.name,
    address: item.address,
    port: item.port,
    username: item.username,
    group: item.group,
    identityFile: item.identityFile,
    note: item.note,
    source: item.source,
    warnings: item.warnings,
  };
}

function statusLabel(item: ScanItem) {
  // 状态列只放短标签，具体原因由单元格 title 承载，避免长句被表格截断。
  if (item.status === "duplicate") return "已存在";
  if (item.status === "invalid") return "无效";
  return item.warnings.some((warning) => warning.includes("密码"))
    ? "待补录密码"
    : "可导入";
}

/**
 * 批量导入：Excel / YAML 模板与 Xshell / SecureCRT 导出的会话文件共用一条入口。
 * 「点击上传」选模板，「客户端导入」选会话文件，结果都进同一张预览表。
 */
export function BatchImportDialog({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<BatchImportPreview | null>(null);
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const busyRef = useRef(false);

  async function previewFile(path?: string) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await command<BatchImportPreview | null>(
        "batch_hosts_preview",
        { path: path ?? null },
      );
      if (result) {
        setPreview(result);
        setScan(null);
        setSelected(new Set());
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  /** 解析客户端导出的会话文件，可传文件，也可传整个导出目录。 */
  async function scanClientFiles(paths: string[]) {
    if (!paths.length || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await command<ScanResult>("host_import_scan_files", {
        paths,
      });
      setScan(result);
      setPreview(null);
      const next = new Set<number>();
      result.items.forEach((item, index) => {
        if (item.status === "new") next.add(index);
      });
      setSelected(next);
      if (!result.items.length) toast.info("文件中没有找到 SSH 会话");
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function pickClientFiles() {
    if (busyRef.current) return;
    try {
      const paths = await command<string[]>("host_import_pick_files");
      if (paths.length) await scanClientFiles(paths);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }

  async function runImport() {
    if (busyRef.current) return;
    if (scan ? !selected.size : !preview?.valid.length) return;
    busyRef.current = true;
    setBusy(true);
    try {
      if (scan) {
        const sessions = [...selected]
          .sort((left, right) => left - right)
          .map((index) => scan.items[index])
          .filter(Boolean)
          .map(toSession);
        const result = await command<{
          imported: number;
          skipped: number;
          needsPassword: number;
        }>("host_import_commit", { sessions });
        await onImported();
        if (!result.imported) {
          toast.warning("没有导入新主机，选中的会话都已存在");
          return;
        }
        const summary = [`已导入 ${result.imported} 台主机`];
        if (result.skipped) summary.push(`跳过 ${result.skipped} 台已存在`);
        if (result.needsPassword) {
          summary.push(`${result.needsPassword} 台待补录密码`);
        }
        toast.success(summary.join("，"));
      } else if (preview) {
        const result = await command<{ count: number }>("batch_hosts_import", {
          path: preview.path,
        });
        await onImported();
        toast.success(`已导入 ${result.count} 台主机`);
      }
      setScan(null);
      setSelected(new Set());
      setPreview(null);
      // 导入期间 busyRef 锁着，这里先解锁再收尾，避免被关闭守卫挡回去。
      busyRef.current = false;
      onOpenChange(false);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!open) {
      setPreview(null);
      setScan(null);
      setSelected(new Set());
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { getCurrentWebview } = await import("@tauri-apps/api/webview");
        const stop = await getCurrentWebview().onDragDropEvent((event) => {
          if (event.payload.type !== "drop") return;
          const paths = event.payload.paths;
          const template = paths.find((path) => TEMPLATE_PATTERN.test(path));
          if (template) {
            void previewFile(template);
            return;
          }
          // 目录没有扩展名，交给后端递归收集导出文件。
          const client = paths.filter(
            (path) => CLIENT_PATTERN.test(path) || !/\.[^\\/]+$/.test(path),
          );
          if (client.length) {
            void scanClientFiles(client);
            return;
          }
          if (paths.length)
            toast.error(
              `仅支持 .xlsx / .xls / .yaml / .yml / .xsh / .xts / .ini / .xml 文件`,
            );
        });
        if (disposed) stop();
        else unlisten = stop;
      } catch {
        // 浏览器预览环境没有拖拽事件，忽略即可。
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
    // previewFile / scanClientFiles 只用到 ref 与 setState，无需进依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function downloadTemplate(format: "excel" | "yaml") {
    try {
      const result = await command<{ cancelled: boolean }>(
        "batch_hosts_template_save",
        { format },
      );
      if (!result.cancelled)
        toast.success(`${format === "excel" ? "Excel" : "YAML"} 模板已保存`);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }

  const importable = scan
    ? scan.items.filter((item) => item.status === "new").length
    : 0;
  const allSelected = importable > 0 && selected.size === importable;
  const canImport = scan ? selected.size > 0 : Boolean(preview?.valid.length);

  function toggle(index: number) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  function toggleAll() {
    const next = new Set<number>();
    if (!allSelected) {
      scan?.items.forEach((item, index) => {
        if (item.status === "new") next.add(index);
      });
    }
    setSelected(next);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="batch-import-dialog" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>批量导入</DialogTitle>
          <DialogDescription className="sr-only">
            支持 Excel 与 YAML 模板，也可导入 Xshell / SecureCRT
            会话文件，密码仅写入系统凭据库。
          </DialogDescription>
        </DialogHeader>
        <div className="batch-import-body">
          <div className="batch-import-note">
            <NoticeInfoIcon />
            <span>
              {
                "支持模板批量导入，Xshell、SecureCRT 会话文件批量导入；模板仅支持密码认证方式。"
              }
            </span>
          </div>
          <div
            className="batch-import-drop"
            aria-disabled={busy}
            onClick={() => {
              if (!busy) void previewFile();
            }}
          >
            {busy ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <UploadCloud aria-hidden="true" />
            )}
            <span className="batch-import-drop__text">
              将文件拖到此处，或
              <button
                type="button"
                className="batch-import-drop__link"
                disabled={busy}
                onClick={(event) => {
                  event.stopPropagation();
                  void previewFile();
                }}
              >
                点击上传
              </button>
              ，或
              <button
                type="button"
                className="batch-import-drop__link"
                disabled={busy}
                onClick={(event) => {
                  event.stopPropagation();
                  void pickClientFiles();
                }}
              >
                客户端导入
              </button>
            </span>
            <span className="batch-import-drop__hint">{FORMAT_HINT}</span>
          </div>
          {scan ? (
            <>
              <div className="batch-import-summary">
                <span>
                  {scan.path}，共 {scan.scanned} 个会话，可导入 {importable} 台
                </span>
                <span>已选 {selected.size} 台</span>
              </div>
              <div className="batch-import-preview batch-import-preview--check">
                <table className="batch-import-table batch-import-table--check">
                  <thead>
                    <tr>
                      <th>
                        <input
                          type="checkbox"
                          className="batch-import-check"
                          aria-label="全选可导入会话"
                          checked={allSelected}
                          disabled={!importable || busy}
                          onChange={toggleAll}
                        />
                      </th>
                      <th>主机名称</th>
                      <th>IP 地址</th>
                      <th>端口</th>
                      <th>用户名</th>
                      <th>分组</th>
                      <th>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scan.items.map((item, index) => (
                      <tr key={`${item.address}-${item.port}-${index}`}>
                        <td>
                          <input
                            type="checkbox"
                            className="batch-import-check"
                            aria-label={`选择 ${item.name}`}
                            checked={selected.has(index)}
                            disabled={item.status !== "new" || busy}
                            onChange={() => toggle(index)}
                          />
                        </td>
                        <td>{item.name}</td>
                        <td>{item.address}</td>
                        <td>{item.port}</td>
                        <td>{item.username}</td>
                        <td>{item.group || "-"}</td>
                        <td
                          title={
                            [...item.warnings, item.reason]
                              .filter(Boolean)
                              .join("；") || undefined
                          }
                        >
                          <span
                            className={
                              item.status === "new"
                                ? "batch-import-status"
                                : "batch-import-muted"
                            }
                          >
                            {statusLabel(item)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}
          {preview?.valid.length ? (
            <div className="batch-import-preview">
              <table className="batch-import-table">
                <thead>
                  <tr>
                    <th>主机名称</th>
                    <th>IP 地址</th>
                    <th>用户名</th>
                    <th>端口</th>
                    <th>密码</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.valid.map((row) => (
                    <tr key={row.row}>
                      <td>{row.name}</td>
                      <td>{row.address}</td>
                      <td>{row.username}</td>
                      <td>{row.port}</td>
                      <td>****</td>
                      <td>
                        <span className="batch-import-status">待导入</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {preview && (preview.skipped.length || preview.invalid.length) ? (
            <div className="batch-import-unavailable">
              <p>
                {preview.invalid.length
                  ? `以下 ${preview.skipped.length + preview.invalid.length} 行不可导入：`
                  : `以下 ${preview.skipped.length} 行因 IP 重复已跳过：`}
              </p>
              <table className="batch-import-table">
                <thead>
                  <tr>
                    <th>行号</th>
                    <th>主机名称</th>
                    <th>IP 地址</th>
                    <th>原因</th>
                  </tr>
                </thead>
                <tbody>
                  {[...preview.skipped, ...preview.invalid].map((row) => (
                    <tr key={`${row.row}-${row.reason}`}>
                      <td>{row.row}</td>
                      <td>{row.name || "-"}</td>
                      <td>{row.address || "-"}</td>
                      <td>{row.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
        <DialogFooter className="batch-import-footer">
          <div className="batch-import-footer__left">
            <span>下载</span>
            <button
              type="button"
              className="host-link"
              disabled={busy}
              onClick={() => void downloadTemplate("excel")}
            >
              EXCEL 模板
            </button>
            <button
              type="button"
              className="host-link"
              disabled={busy}
              onClick={() => void downloadTemplate("yaml")}
            >
              YAML 模板
            </button>
          </div>
          <div className="batch-import-footer__right">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              关闭
            </Button>
            {scan || preview ? (
              <Button
                disabled={busy || !canImport}
                onClick={() => void runImport()}
              >
                {busy
                  ? "导入中..."
                  : scan && selected.size
                    ? `导入 ${selected.size} 台`
                    : "导入"}
              </Button>
            ) : null}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
