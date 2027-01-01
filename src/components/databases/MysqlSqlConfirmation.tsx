import { useRef } from "react";
import { Info } from "lucide-react";
import type { DatabaseConnection } from "@/lib/databases";
import type { inspectSqlExecution } from "@/lib/sql-execution-risk";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";

export function MysqlSqlConfirmation({
  request,
  onCancel,
  onConfirm,
}: {
  request: {
    connection: DatabaseConnection;
    database: string;
    sql: string;
    inspection: ReturnType<typeof inspectSqlExecution>;
  } | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const inspection = request?.inspection;
  return (
    <Dialog
      open={!!request}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent
        className="mysql-sql-confirmation"
        showCloseButton={false}
        onPointerDownOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>执行确认</DialogTitle>
        </DialogHeader>
        <div className="mysql-sql-confirmation__body">
          <div className="mysql-sql-confirmation__warning">
            <Info aria-hidden="true" />
            <DialogDescription>
              {inspection?.operations.includes("EXPLAIN ANALYZE")
                ? "EXPLAIN ANALYZE 会实际执行目标语句。"
                : "此操作可能修改数据或数据库对象，请核对目标和 SQL。"}
            </DialogDescription>
          </div>
          <dl className="mysql-sql-confirmation__details">
            <dt>实例</dt>
            <dd>{request?.connection.name}</dd>
            <dt>数据库</dt>
            {request?.connection.engine === "postgresql" ? (
              <>
                <dd>{request.connection.database}</dd>
                <dt>模式</dt>
                <dd>{request.database || "默认搜索路径"}</dd>
              </>
            ) : (
              <dd>{request?.database || "连接默认库"}</dd>
            )}
            <dt>表</dt>
            <dd className="mysql-sql-confirmation__tables">
              {inspection?.tables.length
                ? `${inspection.tables.join("、")}${inspection.unknownTarget ? "（其余目标请以 SQL 为准）" : ""}`
                : "未识别，请以 SQL 为准"}
            </dd>
            <dt>操作</dt>
            <dd className="font-semibold">
              {inspection?.operations.join(" / ")}
            </dd>
          </dl>
          <div className="mysql-sql-confirmation__label">待执行 SQL</div>
          <pre tabIndex={0} aria-label="待执行的 SQL">
            {request?.sql}
          </pre>
        </div>
        <DialogFooter>
          <Button ref={cancel} variant="outline" onClick={onCancel}>
            取消
          </Button>
          <Button disabled={!request} onClick={onConfirm}>
            确认执行
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
