import { useState, type FormEvent, type ReactNode } from "react";
import { ChevronDown, LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import {
  DATABASE_ENGINES,
  databaseDriver,
  databaseEngineLabel,
  type DatabaseConnection,
} from "@/lib/databases";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

function Row({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="host-form-row">
      <label htmlFor={id} className="host-form-row__label">
        {label}
      </label>
      <div className="host-form-row__control">{children}</div>
    </div>
  );
}

export function MysqlConnectionEditor({
  connection,
  defaultGroup = "",
  groups = [],
  onClose,
  onSaved,
}: {
  connection?: DatabaseConnection;
  defaultGroup?: string;
  groups?: string[];
  onClose: () => void;
  onSaved: (connection: DatabaseConnection) => Promise<void>;
}) {
  const [draft, setDraft] = useState<DatabaseConnection>(
    () =>
      connection ?? {
        id: crypto.randomUUID(),
        engine: "mysql",
        name: "",
        address: "127.0.0.1",
        port: 3306,
        connectTimeoutSeconds: 10,
        ioTimeoutSeconds: 0,
        username: "root",
        database: "",
        group: defaultGroup,
        note: "",
        tls: false,
        tlsCa: "",
        hasPassword: false,
        tags: [],
      },
  );
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [tags, setTags] = useState(connection?.tags?.join(", ") ?? "");
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [error, setError] = useState("");
  const patch = (change: Partial<DatabaseConnection>) =>
    setDraft((value) => ({ ...value, ...change }));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const action =
      (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") ===
      "test"
        ? "test"
        : "save";
    if (busy) return;
    setBusy(action);
    setError("");
    const payload = {
      ...draft,
      tags: tags
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    };
    try {
      const driver = databaseDriver(draft.engine);
      if (action === "test") {
        const result = await driver.test(
          payload,
          password || null,
          clearPassword,
        );
        toast.success(
          `连接成功 · ${databaseEngineLabel(draft.engine)} ${result.rows[0]?.[0] ?? ""}`,
        );
      } else {
        const saved = await driver.save(
          payload,
          password || null,
          clearPassword,
        );
        setPassword("");
        await onSaved(saved);
        toast.success("连接已保存");
        onClose();
      }
    } catch (value) {
      setError(errorMessage(value));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="host-editor" showCloseButton={!busy}>
        <form
          className="host-editor__form"
          onSubmit={(event) => void submit(event)}
        >
          <DialogHeader>
            <DialogTitle>{connection ? "编辑连接" : "新增连接"}</DialogTitle>
            <DialogDescription className="sr-only">
              数据库连接配置
            </DialogDescription>
          </DialogHeader>
          <div className="host-form">
            <fieldset className="contents" disabled={!!busy}>
              <Row id="database-engine" label="数据库类型">
                <Select
                  value={draft.engine}
                  disabled={!!connection || !!busy}
                  onValueChange={(engine) => {
                    if (engine !== "postgresql" && engine !== "mysql") return;
                    const pg = engine === "postgresql";
                    patch({
                      engine,
                      port: [3306, 5432].includes(draft.port)
                        ? pg
                          ? 5432
                          : 3306
                        : draft.port,
                      username: ["root", "postgres"].includes(draft.username)
                        ? pg
                          ? "postgres"
                          : "root"
                        : draft.username,
                      database: ["", "postgres"].includes(draft.database)
                        ? pg
                          ? "postgres"
                          : ""
                        : draft.database,
                    });
                    setError("");
                  }}
                >
                  <SelectTrigger id="database-engine" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    side="bottom"
                    align="start"
                    sideOffset={6}
                  >
                    {DATABASE_ENGINES.map((item) => (
                      <SelectItem
                        key={item.id}
                        value={item.id}
                        disabled={!item.available}
                      >
                        {item.label}
                        {!item.available ? "（待接入）" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Row>
              <Row id="mysql-name" label="连接名称">
                <Input
                  id="mysql-name"
                  autoFocus
                  required
                  maxLength={120}
                  value={draft.name}
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </Row>
              <Row id="mysql-address" label="主机地址">
                <Input
                  id="mysql-address"
                  required
                  value={draft.address}
                  onChange={(e) => patch({ address: e.target.value })}
                />
              </Row>
              <Row id="mysql-user" label="用户名">
                <Input
                  id="mysql-user"
                  required
                  autoComplete="off"
                  value={draft.username}
                  onChange={(e) => patch({ username: e.target.value })}
                />
              </Row>
              <Row id="mysql-password" label="密码">
                <Input
                  id="mysql-password"
                  type="password"
                  autoComplete="new-password"
                  disabled={clearPassword}
                  value={password}
                  placeholder={
                    connection?.hasPassword ? "已保存；留空不修改" : ""
                  }
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Row>
              {connection?.hasPassword ? (
                <Row id="mysql-clear-password" label="清除密码">
                  <label className="resource-switch">
                    <input
                      id="mysql-clear-password"
                      type="checkbox"
                      checked={clearPassword}
                      onChange={(e) => setClearPassword(e.target.checked)}
                    />
                    清除已保存的密码
                  </label>
                </Row>
              ) : null}
              <Row id="mysql-tags" label="标签">
                <Input
                  id="mysql-tags"
                  placeholder={`生产, ${databaseEngineLabel(draft.engine)}, 核心`}
                  value={tags}
                  onChange={(event) => setTags(event.target.value)}
                />
                <p className="host-form-tip">用逗号分隔，可按标签组织连接。</p>
              </Row>
              <Row id="mysql-group" label="分组">
                <Input
                  id="mysql-group"
                  maxLength={120}
                  list="database-groups"
                  value={draft.group}
                  onChange={(e) => patch({ group: e.target.value })}
                />
                <datalist id="database-groups">
                  {groups.map((group) => (
                    <option key={group} value={group} />
                  ))}
                </datalist>
              </Row>
              <Row id="mysql-note" label="备注">
                <Textarea
                  id="mysql-note"
                  maxLength={1000}
                  value={draft.note}
                  onChange={(e) => patch({ note: e.target.value })}
                />
              </Row>
              <button
                type="button"
                className="host-form-more"
                aria-expanded={advanced}
                onClick={() => setAdvanced((value) => !value)}
              >
                高级选项
                <ChevronDown data-open={advanced} />
              </button>
              {advanced ? (
                <div className="host-form-advanced">
                  <Row id="mysql-port" label="端口">
                    <Input
                      id="mysql-port"
                      type="number"
                      required
                      min={1}
                      max={65535}
                      value={draft.port || ""}
                      onChange={(e) => patch({ port: Number(e.target.value) })}
                    />
                  </Row>
                  <Row id="mysql-default-db" label="默认数据库">
                    <Input
                      id="mysql-default-db"
                      value={draft.database}
                      onChange={(e) => patch({ database: e.target.value })}
                    />
                  </Row>
                  <div className="grid grid-cols-2 gap-3 max-[480px]:grid-cols-1">
                    <Row id="mysql-connect-timeout" label="连接超时">
                      <div className="flex items-center gap-2">
                        <Input
                          id="mysql-connect-timeout"
                          type="number"
                          required
                          min={1}
                          value={draft.connectTimeoutSeconds || ""}
                          onChange={(e) =>
                            patch({
                              connectTimeoutSeconds: Number(e.target.value),
                            })
                          }
                        />
                        <span className="text-muted-foreground">秒</span>
                      </div>
                    </Row>
                    <Row id="mysql-io-timeout" label="读写超时">
                      <div className="flex items-center gap-2">
                        <Input
                          id="mysql-io-timeout"
                          type="number"
                          min={0}
                          placeholder="0（不限）"
                          value={draft.ioTimeoutSeconds || ""}
                          onChange={(e) =>
                            patch({ ioTimeoutSeconds: Number(e.target.value) })
                          }
                        />
                        <span className="text-muted-foreground">秒</span>
                      </div>
                    </Row>
                  </div>
                  <Row id="mysql-tls" label="TLS">
                    <label className="resource-switch">
                      <input
                        id="mysql-tls"
                        type="checkbox"
                        checked={draft.tls}
                        onChange={(e) => patch({ tls: e.target.checked })}
                      />
                      启用 TLS 并验证服务器证书
                    </label>
                  </Row>
                  {draft.tls ? (
                    <Row id="mysql-ca" label="CA 证书">
                      <Input
                        id="mysql-ca"
                        value={draft.tlsCa}
                        onChange={(e) => patch({ tlsCa: e.target.value })}
                      />
                    </Row>
                  ) : null}
                </div>
              ) : null}
            </fieldset>
          </div>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          <footer className="host-editor__footer shrink-0">
            <Button
              type="submit"
              value="test"
              variant="outline"
              disabled={!!busy}
            >
              {busy === "test" ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              测试连接
            </Button>
            <div className="host-editor__footer-right">
              <Button
                type="button"
                variant="outline"
                disabled={!!busy}
                onClick={onClose}
              >
                取消
              </Button>
              <Button type="submit" value="save" disabled={!!busy}>
                {busy === "save" ? "保存中..." : "保存"}
              </Button>
            </div>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  );
}
