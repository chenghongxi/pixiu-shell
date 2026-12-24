import { ArrowDown, ArrowUp, ArrowUpDown, Download } from "lucide-react";
import { mysqlExportFormats } from "@/lib/mysql-grid";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export function MysqlExportMenu({
  empty,
  allowInsert = false,
  selected = false,
  align = "end",
  onExport,
}: {
  empty: boolean;
  allowInsert?: boolean;
  selected?: boolean;
  align?: "start" | "end";
  onExport: (format: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="mysql-list-tool"
          title="导出数据"
          aria-label="导出数据"
        >
          <Download />
          <span className="mysql-grid-action-label">导出</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="mysql-table-menu">
        {mysqlExportFormats.map(([format, label]) => (
          <DropdownMenuItem
            key={format}
            disabled={empty || (format === "sql" && !allowInsert)}
            onSelect={() => onExport(format)}
          >
            导出 {label}
            {selected ? "（选中行）" : ""}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type Direction = "ASC" | "DESC";

export function MysqlSortButton({
  label,
  direction,
  disabled,
  clearable,
  onSort,
}: {
  label: string;
  direction?: Direction;
  disabled?: boolean;
  clearable?: boolean;
  onSort: (direction?: Direction) => void;
}) {
  const Icon =
    direction === "ASC"
      ? ArrowUp
      : direction === "DESC"
        ? ArrowDown
        : ArrowUpDown;
  const next =
    direction === "ASC" ? "DESC" : direction && clearable ? undefined : "ASC";
  return (
    <button
      type="button"
      className="mysql-sort-button"
      title={`排序 ${label}`}
      aria-label={`排序 ${label}`}
      disabled={disabled}
      onClick={() => onSort(next)}
    >
      <Icon />
    </button>
  );
}
