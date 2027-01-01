import { useMemo, useRef, useState, type ReactNode } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { HoverCard } from "radix-ui";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useDatabaseDialect } from "@/lib/databases";
import { formatMysqlSql } from "@/lib/mysql-statements";
import { SqlPreview } from "./SqlEditor";

export function SqlSummary({ sql }: { sql: string }) {
  const code = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="mysql-history__sql">
      <HoverCard.Root
        open={open}
        openDelay={300}
        onOpenChange={(next) => {
          const el = code.current;
          setOpen(
            next &&
              !!el &&
              (el.scrollWidth > el.clientWidth || sql.includes("\n")),
          );
        }}
      >
        <HoverCard.Trigger asChild>
          <code ref={code} className="truncate">
            {sql}
          </code>
        </HoverCard.Trigger>
        <HoverCard.Portal>
          <HoverCard.Content
            align="start"
            sideOffset={5}
            collisionPadding={12}
            className="mysql-history-preview"
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <pre>{sql}</pre>
          </HoverCard.Content>
        </HoverCard.Portal>
      </HoverCard.Root>
      <span onDoubleClick={(event) => event.stopPropagation()}>
        <CopyButton value={sql} label="复制 SQL" />
      </span>
    </div>
  );
}

export function MysqlSqlDetail({
  title,
  sql,
  onOpen,
  children,
}: {
  title: string;
  sql: string | null;
  onOpen?: () => void;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [original, setOriginal] = useState(false);
  const { pg } = useDatabaseDialect();
  const formatted = useMemo(() => {
    if (!sql) return "";
    try {
      return formatMysqlSql(sql, pg);
    } catch {
      return sql;
    }
  }, [sql, pg]);
  const toggle = `${expanded ? "还原" : "展开"}${title}`;
  return (
    <DialogContent
      className="mysql-history-detail"
      data-expanded={expanded}
      aria-describedby={undefined}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        heading.current?.focus();
      }}
    >
      <div className="flex items-center justify-between pr-7">
        <DialogTitle
          ref={heading}
          tabIndex={-1}
          className="text-sm font-medium outline-none"
        >
          {title}
        </DialogTitle>
        {sql && (
          <Button
            variant="ghost"
            size="icon-xs"
            title={toggle}
            aria-label={toggle}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </Button>
        )}
      </div>
      {children}
      {sql && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="font-medium">
              {original || formatted === sql ? "原始 SQL" : "格式化 SQL"}
            </h3>
            {formatted !== sql && (
              <button
                type="button"
                className="host-link"
                onClick={() => setOriginal(!original)}
              >
                {original ? "格式化" : "查看原文"}
              </button>
            )}
            <CopyButton className="ml-auto" label="复制原始 SQL" value={sql}>
              复制 SQL
            </CopyButton>
            {onOpen && (
              <button type="button" className="host-link" onClick={onOpen}>
                在 SQL 控制台中打开
              </button>
            )}
          </div>
          <div className="mysql-history-detail__sql">
            <SqlPreview value={original ? sql : formatted} />
          </div>
        </>
      )}
    </DialogContent>
  );
}
