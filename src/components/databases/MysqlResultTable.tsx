import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Columns3,
  Download,
  Search,
} from "lucide-react";
import type { MysqlResult } from "@/lib/databases";
import { mysqlCsv } from "@/lib/databases";
import { downloadMysqlFile } from "@/lib/mysql-data";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { CopyButton } from "@/components/ui/copy-button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function MysqlResultTable({
  result,
  filename = "mysql-result",
}: {
  result: MysqlResult;
  filename?: string;
}) {
  const [keyword, setKeyword] = useState("");
  const [hidden, setHidden] = useState<number[]>([]);
  const [selection, setSelection] = useState<{
    result: MysqlResult;
    rows: number[];
  }>({ result, rows: [] });
  const selected = selection.result === result ? selection.rows : [];
  function setSelected(change: number[] | ((rows: number[]) => number[])) {
    setSelection((previous) => ({
      result,
      rows:
        typeof change === "function"
          ? change(previous.result === result ? previous.rows : [])
          : change,
    }));
  }
  const [sort, setSort] = useState<{
    column: number;
    direction: 1 | -1;
  } | null>(null);
  const [cell, setCell] = useState<{
    column: string;
    value: string | null;
  } | null>(null);
  const needle = keyword.trim().toLowerCase();
  const rows = result.rows
    .map((values, index) => ({ values, index }))
    .filter(
      ({ values }) =>
        !needle ||
        values.some((value) => value?.toLowerCase().includes(needle)),
    );
  if (sort)
    rows.sort((a, b) => {
      const left = a.values[sort.column],
        right = b.values[sort.column];
      return (
        (left === right
          ? 0
          : left === null
            ? -1
            : right === null
              ? 1
              : left.localeCompare(right, undefined, { numeric: true })) *
        sort.direction
      );
    });
  const columns = result.columns
    .map((name, index) => ({ name, index }))
    .filter(({ index }) => !hidden.includes(index));
  const exportRows = selected.length
    ? rows.filter(({ index }) => selected.includes(index))
    : rows;
  const exported = {
    ...result,
    columns: columns.map(({ name }) => name),
    rows: exportRows.map(({ values }) =>
      columns.map(({ index }) => values[index]),
    ),
  };

  function download() {
    downloadMysqlFile(
      `${filename}.csv`,
      mysqlCsv(exported),
      "text/csv;charset=utf-8",
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 py-2">
        <span className="text-xs text-muted-foreground">
          {rows.length} 行 · {result.elapsedMs} ms
          {!result.columns.length ? ` · 影响 ${result.affectedRows} 行` : ""}
          {result.lastInsertId ? ` · 新增 ID ${result.lastInsertId}` : ""}
          {selected.length ? ` · 已选 ${selected.length} 行` : ""}
        </span>
        <div className="host-toolbar__right">
          <label className="host-filter">
            <Search />
            <SearchInput
              aria-label="筛选当前结果"
              placeholder="筛选当前结果"
              value={keyword}
              onChange={(e) => {
                setKeyword(e.target.value);
                setSelected([]);
              }}
            />
          </label>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                title="显示字段"
                aria-label="显示字段"
                disabled={!result.columns.length}
              >
                <Columns3 />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-72 overflow-auto">
              {result.columns.map((name, index) => (
                <DropdownMenuCheckboxItem
                  key={index}
                  checked={!hidden.includes(index)}
                  disabled={!hidden.includes(index) && columns.length === 1}
                  onSelect={(event) => event.preventDefault()}
                  onCheckedChange={(checked) =>
                    setHidden((items) =>
                      checked
                        ? items.filter((value) => value !== index)
                        : [...items, index],
                    )
                  }
                >
                  <input
                    type="checkbox"
                    tabIndex={-1}
                    readOnly
                    checked={!hidden.includes(index)}
                    aria-hidden
                  />
                  {name}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <CopyButton
            value={mysqlCsv(exported)}
            label={selected.length ? "复制选中行" : "复制查询结果"}
            disabled={!result.columns.length}
          />
          <Button
            variant="ghost"
            size="icon-sm"
            title="导出当前结果为 CSV"
            aria-label="导出 CSV"
            disabled={!result.columns.length}
            onClick={download}
          >
            <Download />
          </Button>
        </div>
      </div>
      {result.truncated ? (
        <p role="status" className="text-xs text-muted-foreground mb-3">
          结果已截断（最多 1000 行 / 8 MiB），导出仅包含当前返回的数据。
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="data-table mysql-table" aria-label="MySQL 结果">
          <thead>
            <tr>
              <th className="sticky top-0 w-8 bg-background">
                <input
                  type="checkbox"
                  aria-label="全选结果行"
                  checked={
                    rows.length > 0 &&
                    rows.every(({ index }) => selected.includes(index))
                  }
                  disabled={!rows.length}
                  onChange={(event) =>
                    setSelected(
                      event.target.checked
                        ? rows.map(({ index }) => index)
                        : [],
                    )
                  }
                />
              </th>
              <th className="sticky top-0 w-8 bg-background">#</th>
              {columns.map(({ name, index }) => (
                <th
                  className="sticky top-0 whitespace-nowrap bg-background"
                  key={index}
                  aria-sort={
                    sort?.column === index
                      ? sort.direction === 1
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    className="flex items-center gap-2"
                    title={`排序 ${name}`}
                    onClick={() =>
                      setSort(
                        sort?.column === index && sort.direction === -1
                          ? null
                          : {
                              column: index,
                              direction: sort?.column === index ? -1 : 1,
                            },
                      )
                    }
                  >
                    {name}
                    {sort?.column === index ? (
                      sort.direction === 1 ? (
                        <ArrowUp className="size-3" />
                      ) : (
                        <ArrowDown className="size-3" />
                      )
                    ) : (
                      <ArrowUpDown className="size-3 text-muted-foreground" />
                    )}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ values: row, index: rowIndex }) => (
              <tr key={rowIndex} data-selected={selected.includes(rowIndex)}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`选择结果第 ${rowIndex + 1} 行`}
                    checked={selected.includes(rowIndex)}
                    onChange={(event) =>
                      setSelected((items) =>
                        event.target.checked
                          ? [...items, rowIndex]
                          : items.filter((index) => index !== rowIndex),
                      )
                    }
                  />
                </td>
                <td className="text-muted-foreground">{rowIndex + 1}</td>
                {columns.map(({ index: columnIndex }) => {
                  const value = row[columnIndex];
                  return (
                    <td key={columnIndex} className="max-w-96">
                      <button
                        type="button"
                        className="block max-w-96 truncate whitespace-pre text-left"
                        title="查看完整内容"
                        aria-label={`查看 ${result.columns[columnIndex]} 第 ${rowIndex + 1} 行`}
                        onClick={() =>
                          setCell({
                            column: result.columns[columnIndex],
                            value,
                          })
                        }
                      >
                        {value === null ? (
                          <span className="text-muted-foreground italic">
                            NULL
                          </span>
                        ) : value === "" ? (
                          '""'
                        ) : (
                          value
                        )}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length ? (
          <div className="table-empty">
            {result.columns.length ? "暂无数据" : "执行成功"}
          </div>
        ) : null}
      </div>
      <Dialog
        open={!!cell}
        onOpenChange={(open) => {
          if (!open) setCell(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{cell?.column}</DialogTitle>
            <DialogDescription className="sr-only">
              单元格完整内容
            </DialogDescription>
          </DialogHeader>
          <Textarea
            className="font-mono max-h-96 overflow-auto"
            aria-label="单元格内容"
            readOnly
            value={cell?.value ?? "NULL"}
          />
          <CopyButton label="复制单元格内容" value={cell?.value ?? "NULL"} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
