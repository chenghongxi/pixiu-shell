import {
  memo,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ClipboardCopy,
  Copy,
  Download,
  Ellipsis,
  Funnel,
  FunnelX,
  Info,
  ListFilter,
  Plus,
  RefreshCw,
  Trash2,
  EyeOff,
  X,
} from "lucide-react";
import { ContextMenu } from "radix-ui";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import {
  mysqlCsv,
  quoteMysqlIdentifier,
  type MysqlResult,
} from "@/lib/databases";
import {
  downloadMysqlFile,
  mysqlCanEdit,
  mysqlChangesSql,
  mysqlColumnWidth,
  mysqlValueSql,
  type MysqlEditTarget,
  type MysqlRowChange,
} from "@/lib/mysql-data";
import {
  mysqlFilterLabels,
  mysqlColumnFilterSql,
  mysqlGridPredicate,
  mysqlGridExport,
  mysqlGridCompare,
  mysqlPasteRows,
  type MysqlGridFilter,
} from "@/lib/mysql-grid";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { DatabaseListPagination } from "./DatabaseListPagination";
import { MysqlTableInspector } from "./MysqlTableInspector";
import { MysqlColumnSettings } from "./MysqlListSettings";
import { MysqlColumnFilterDialog } from "./MysqlColumnFilterDialog";
import { MysqlOverlayScroll } from "./MysqlOverlayScroll";

export interface MysqlExecutionOptions {
  timeoutSeconds?: number;
  maxRows?: number;
}
export type MysqlRunSql = (
  sql: string,
  options?: MysqlExecutionOptions,
) => Promise<MysqlResult[] | null>;

interface MysqlGridResizeOptions {
  element: HTMLElement;
  handle?: HTMLElement;
  vertical: boolean;
  value: number;
  min: number;
  max: number;
  property: string;
  onChange: (value: number) => void;
}

function useMysqlGridResize() {
  const stop = useRef<((commit: boolean) => void) | null>(null);
  useEffect(() => () => stop.current?.(false), []);
  function startResize(
    event: ReactPointerEvent<HTMLElement>,
    {
      element,
      handle,
      vertical,
      value,
      min,
      max,
      property,
      onChange,
    }: MysqlGridResizeOptions,
  ) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    stop.current?.(true);
    const pointer = event.pointerId;
    const start = vertical ? event.clientX : event.clientY;
    const previous = element.style.getPropertyValue(property);
    const previousCursor = document.body.style.cursor;
    const previousSelect = document.body.style.userSelect;
    let next = value;
    let painted = value;
    let frame = 0;
    document.body.style.cursor = vertical ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
    element.dataset.mysqlResizing = vertical ? "column" : "row";
    const shield = document.createElement("div");
    shield.className = "mysql-grid-resize-shield";
    shield.style.cursor = vertical ? "col-resize" : "row-resize";
    shield.setAttribute("aria-hidden", "true");
    document.body.append(shield);
    // Preview dimensions without rerendering every cell on pointer movement.
    const preview = () => {
      frame = 0;
      if (next === painted) return;
      element.style.setProperty(property, `${next}px`);
      handle?.setAttribute("aria-valuenow", String(next));
      painted = next;
    };
    const update = (event: PointerEvent) => {
      next = Math.max(
        min,
        Math.min(
          max,
          Math.round(
            value + (vertical ? event.clientX : event.clientY) - start,
          ),
        ),
      );
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointer) return;
      event.preventDefault();
      update(event);
      if (!frame) frame = requestAnimationFrame(preview);
    };
    const finish = (event: PointerEvent) => {
      if (event.pointerId !== pointer) return;
      if (event.type === "pointerup") update(event);
      stop.current?.(true);
    };
    const cancel = () => stop.current?.(true);
    stop.current = (commit) => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", cancel);
      shield.remove();
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousSelect;
      delete element.dataset.mysqlResizing;
      delete element.dataset.columnEdge;
      stop.current = null;
      if (commit) {
        preview();
        if (next !== value) onChange(next);
      } else {
        element.style.setProperty(property, previous);
      }
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", cancel);
  }
  return { startResize, resizing: stop };
}

function MysqlGridResizeHandle({
  label,
  orientation,
  ...options
}: Omit<MysqlGridResizeOptions, "element" | "handle" | "vertical"> & {
  label: string;
  orientation: "horizontal" | "vertical";
}) {
  const { startResize } = useMysqlGridResize();
  const { value, min, max, onChange } = options;
  const vertical = orientation === "vertical";
  const resize = (next: number) =>
    onChange(Math.max(min, Math.min(max, Math.round(next))));
  return (
    <div
      className={vertical ? "mysql-column-drag" : "mysql-row-drag"}
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={orientation}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      onKeyDown={(event) => {
        const decrease = vertical ? "ArrowLeft" : "ArrowUp";
        const increase = vertical ? "ArrowRight" : "ArrowDown";
        if (event.key === decrease || event.key === increase) {
          event.preventDefault();
          resize(value + (event.key === decrease ? -10 : 10));
        }
      }}
      onPointerDown={(event) => {
        const handle = event.currentTarget;
        const element = handle.closest(vertical ? "table" : "tr");
        if (!element) return;
        startResize(event, { ...options, element, handle, vertical });
      }}
    />
  );
}

export function MysqlRowStatusSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger className="mysql-row-status" aria-label="行状态">
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" className="mysql-table-select-content">
        {[
          ["all", "全部行"],
          ["changed", "变更项"],
          ["updated", "更新项"],
          ["new", "新增项"],
          ["deleted", "删除项"],
        ].map(([value, label]) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export const MysqlDataGrid = memo(function MysqlDataGrid({
  result,
  target,
  filename,
  disabled = false,
  leading,
  showStatus = true,
  rowStatus,
  toolbarContainer,
  queryActionsContainer,
  changesContainer,
  onRefresh,
  onApply,
  onDirty,
  onSort,
  onFilter,
  onLoadFilterValues,
  offset = 0,
  consoleMode = false,
  layoutKey,
  connectionId,
}: {
  result: MysqlResult;
  target?: MysqlEditTarget;
  filename: string;
  disabled?: boolean;
  leading?: ReactNode;
  showStatus?: boolean;
  rowStatus?: string;
  toolbarContainer?: HTMLElement | null;
  queryActionsContainer?: HTMLElement | null;
  changesContainer?: HTMLElement | null;
  onRefresh: () => void;
  onApply: MysqlRunSql;
  onDirty?: (dirty: boolean) => void;
  onSort?: (name: string, direction: "ASC" | "DESC") => void;
  onFilter?: (expression: string) => void;
  onLoadFilterValues?: (column: string) => Promise<string[]>;
  offset?: number;
  consoleMode?: boolean;
  layoutKey?: string;
  connectionId?: string;
}) {
  const [draft, setDraft] = useState<{
    result: MysqlResult;
    changes: MysqlRowChange[];
  }>({ result, changes: [] });
  const changes = useMemo(
    () => (draft.result === result ? draft.changes : []),
    [draft, result],
  );
  const [selection, setSelection] = useState<{
    result: MysqlResult;
    ids: string[];
  }>({ result, ids: [] });
  const selected = useMemo(
    () => (selection.result === result ? selection.ids : []),
    [selection, result],
  );
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const [localStatus, setStatus] = useState("all");
  const status = rowStatus ?? localStatus;
  const [keyword, setKeyword] = useState("");
  const [hidden, setHidden] = useState<string[]>([]);
  const [order, setOrder] = useState<string[]>([]);
  const signature = JSON.stringify([
    result.columnMetadata?.[0]?.database ?? target?.database,
    result.columnMetadata?.[0]?.table ?? target?.table,
    result.columns,
  ]);
  const [widths, setWidths] = useState<Record<string, number>>(() => {
    try {
      return layoutKey
        ? (JSON.parse(localStorage.getItem(layoutKey) ?? "{}")[signature] ?? {})
        : {};
    } catch {
      return {};
    }
  });
  const [rowHeights, setRowHeights] = useState<Record<string, number>>({});
  const [pageState, setPage] = useState({ key: "", page: 1 });
  const [pageSize, setPageSize] = useState(50);
  const [searchExpanded, setSearchExpanded] = useState(false);
  const [filters, setFilters] = useState<MysqlGridFilter[]>([]);
  const [filterColumn, setFilterColumn] = useState<string | null>(null);
  const [exportDialog, setExportDialog] = useState<{
    format: string;
    scope: string;
  } | null>(null);
  const [exportStatus, setExportStatus] = useState("");
  const [paste, setPaste] = useState<string | null>(null);
  const [skipAuto, setSkipAuto] = useState(true);
  const [clone, setClone] = useState(false);
  const [excludePrimary, setExcludePrimary] = useState(true);
  const [tableInfo, setTableInfo] = useState(false);
  const [range, setRange] = useState<{
    anchor: [number, number];
    focus: [number, number];
  } | null>(null);
  const dragging = useRef(false);
  const rowDragging = useRef(false);
  const rowAnchor = useRef(0);
  const tableRef = useRef<HTMLTableElement>(null);
  const cellMenu = useRef<{ rowId: string; name: string } | null>(null);
  const pendingSelectedIds = useRef<string[] | null>(null);
  const pendingClearRange = useRef(false);
  const selectionFrame = useRef(0);
  const ctrlSelecting = useRef(false);
  const { startResize: resizeColumn, resizing } = useMysqlGridResize();
  const searchInput = useRef<HTMLInputElement>(null);
  const resultRef = useRef(result);
  const selectionRef = useRef(selection);
  resultRef.current = result;
  selectionRef.current = selection;
  const flushPendingSelection = () => {
    if (selectionFrame.current) {
      cancelAnimationFrame(selectionFrame.current);
      selectionFrame.current = 0;
    }
    const nextIds = pendingSelectedIds.current;
    if (!nextIds) return;
    const shouldClearRange = pendingClearRange.current;
    pendingClearRange.current = false;
    const currentResult = resultRef.current;
    const currentSelection = selectionRef.current;
    if (currentSelection.result !== currentResult || currentSelection.ids !== nextIds) {
      setSelection({ result: currentResult, ids: nextIds });
    }
    if (shouldClearRange) setRange((current) => (current ? null : current));
  };
  useEffect(() => {
    const stopDrag = () => {
      dragging.current = false;
      rowDragging.current = false;
      if (!ctrlSelecting.current) flushPendingSelection();
    };
    const stopAll = () => {
      dragging.current = false;
      rowDragging.current = false;
      ctrlSelecting.current = false;
      flushPendingSelection();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== "Control" && event.key !== "Meta") return;
      ctrlSelecting.current = false;
      flushPendingSelection();
    };
    window.addEventListener("pointerup", stopDrag);
    window.addEventListener("pointercancel", stopAll);
    window.addEventListener("blur", stopAll);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("pointerup", stopDrag);
      window.removeEventListener("pointercancel", stopAll);
      window.removeEventListener("blur", stopAll);
      window.removeEventListener("keyup", onKeyUp);
      if (selectionFrame.current) cancelAnimationFrame(selectionFrame.current);
    };
  }, []);
  useEffect(() => {
    if (pendingSelectedIds.current === selected) {
      pendingSelectedIds.current = null;
    }
  }, [selected]);
  const [sort, setSort] = useState<{
    name: string;
    direction: "ASC" | "DESC";
  } | null>(null);
  const [edit, setEdit] = useState<{
    id: string;
    column: string;
    value: string;
  } | null>(null);
  const [detail, setDetail] = useState<{
    title: string;
    content: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [bulk, setBulk] = useState<{
    column: string;
    value: string;
    null: boolean;
  } | null>(null);
  const busy = disabled || submitting;
  const canEdit = useMemo(() => mysqlCanEdit(result, target), [result, target]);
  const dirty = changes.length > 0;
  const notifyDirty = useEffectEvent((value: boolean) => onDirty?.(value));
  useEffect(() => {
    notifyDirty(dirty);
  }, [dirty]);
  const columnIndexes = useMemo(() => {
    const indexes = new Map<string, number>();
    result.columns.forEach((name, index) => {
      if (!indexes.has(name)) indexes.set(name, index);
    });
    return indexes;
  }, [result.columns]);
  const columnMetadata = useMemo(
    () => new Map(target?.columns.map((column) => [column.name, column])),
    [target?.columns],
  );
  const columnNames = useMemo(
    () => [
      ...order.filter((name) => columnIndexes.has(name)),
      ...result.columns.filter((name) => !order.includes(name)),
    ],
    [order, result.columns, columnIndexes],
  );
  const columns = useMemo(
    () => columnNames.filter((name) => !hidden.includes(name)),
    [columnNames, hidden],
  );
  const columnInfo = (name: string) => columnMetadata.get(name);
  const columnIndex = (name: string) => columnIndexes.get(name) ?? -1;
  const type = (name: string) =>
    columnInfo(name)?.type ??
    result.columnMetadata?.[columnIndex(name)]?.columnType
      .replace(/^MYSQL_TYPE_/, "")
      .toLowerCase() ??
    "";
  const writable = (name: string, row: number | null) =>
    !!target &&
    (row === null || canEdit) &&
    !/generated|blob|binary|bit/i.test(
      `${columnInfo(name)?.extra ?? ""} ${type(name)}`,
    ) &&
    !!columnInfo(name);
  const source = useMemo(
    () => [
      ...result.rows.map((values, index) => ({
        id: String(index),
        row: index as number | null,
        values,
      })),
      ...changes
        .filter((change) => change.row === null)
        .map((change) => ({
          id: change.id,
          row: null,
          values: result.columns.map(() => null),
        })),
    ],
    [result, changes],
  );
  const predicates = useMemo(
    () =>
      filters.map((filter) => ({
        index: columnIndexes.get(filter.column) ?? -1,
        matches: mysqlGridPredicate(filter),
      })),
    [filters, columnIndexes],
  );
  const rows = useMemo(() => {
    const changesById = new Map(changes.map((change) => [change.id, change]));
    const needle = keyword.toLowerCase();
    const columnMatch =
      !!needle && columns.some((name) => name.toLowerCase().includes(needle));
    const rows = (
      consoleMode
        ? [
            ...source.filter((row) => row.row === null),
            ...source.filter((row) => row.row !== null),
          ]
        : source
    )
      .map((item) => {
        const change = changesById.get(item.id);
        return {
          ...item,
          change,
          values: change
            ? result.columns.map((name, index) =>
                Object.hasOwn(change.values, name)
                  ? change.values[name]
                  : item.values[index],
              )
            : item.values,
        };
      })
      .filter(
        (item) =>
          (status === "all" ||
            (status === "changed" && item.change) ||
            (status === "updated" &&
              item.change &&
              item.row !== null &&
              !item.change.deleted) ||
            (status === "new" && item.row === null && !item.change?.deleted) ||
            (status === "deleted" && item.change?.deleted)) &&
          (!needle ||
            columnMatch ||
            item.values.some((value) =>
              value?.toLowerCase().includes(needle),
            )) &&
          predicates.every(({ index, matches }) =>
            matches(item.values[index] ?? null),
          ),
      );
    if (sort && !onSort)
      rows.sort((a, b) => {
        if (consoleMode && (a.row === null || b.row === null))
          return a.row === b.row ? 0 : a.row === null ? -1 : 1;
        const index = columnIndexes.get(sort.name) ?? -1;
        return mysqlGridCompare(
          a.values[index],
          b.values[index],
          sort.direction,
        );
      });
    return rows;
  }, [
    source,
    changes,
    consoleMode,
    result.columns,
    status,
    keyword,
    columns,
    predicates,
    sort,
    onSort,
    columnIndexes,
  ]);
  const viewKey = JSON.stringify([
    keyword,
    filters,
    sort,
    status,
    pageSize,
    hidden,
    order,
  ]);
  if (pageState.key && pageState.key !== viewKey)
    setPage({ key: viewKey, page: 1 });
  const page = Math.min(
    pageState.key === viewKey ? pageState.page : 1,
    Math.max(1, Math.ceil(rows.length / pageSize)),
  );
  const visibleRows = useMemo(
    () =>
      consoleMode ? rows.slice((page - 1) * pageSize, page * pageSize) : rows,
    [consoleMode, rows, page, pageSize],
  );
  const bounds = useMemo(
    () =>
      range
        ? {
            top: Math.min(range.anchor[0], range.focus[0]),
            bottom: Math.max(range.anchor[0], range.focus[0]),
            left: Math.min(range.anchor[1], range.focus[1]),
            right: Math.max(range.anchor[1], range.focus[1]),
          }
        : null,
    [range],
  );
  const selectedIds = useMemo(
    () =>
      selected.length
        ? selected
        : bounds
          ? visibleRows
              .slice(bounds.top, bounds.bottom + 1)
              .map((row) => row.id)
          : [],
    [selected, bounds, visibleRows],
  );
  const exportedRows = useMemo(() => {
    if (!selectedIds.length) return rows;
    const ids = new Set(selectedIds);
    return rows.filter((row) => ids.has(row.id));
  }, [rows, selectedIds]);
  const exported: MysqlResult = useMemo(
    () => ({
      ...result,
      columns,
      rows: exportedRows.map((row) =>
        columns.map((name) => row.values[columnIndexes.get(name) ?? -1]),
      ),
    }),
    [result, columns, exportedRows, columnIndexes],
  );
  const sourceById = useMemo(
    () => new Map(source.map((row) => [row.id, row])),
    [source],
  );
  function resetSelection() {
    select([], true);
    setEdit(null);
  }
  function setWidth(name: string, width: number) {
    const next = {
      ...widths,
      [name]: Math.max(90, Math.min(1600, Math.round(width))),
    };
    setWidths(next);
    if (layoutKey) {
      try {
        const saved = JSON.parse(localStorage.getItem(layoutKey) ?? "{}");
        localStorage.setItem(
          layoutKey,
          JSON.stringify({ ...saved, [signature]: next }),
        );
      } catch {
        /* Resizing remains usable when storage is unavailable. */
      }
    }
  }
  function bodyColumnEdge(event: { target: EventTarget; clientX: number }) {
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      target.closest(
        "input, textarea, button, [role=separator], [role=combobox]",
      )
    )
      return -1;
    const cell = target.closest("td");
    if (!cell || cell.cellIndex === 0) return -1;
    const bounds = cell.getBoundingClientRect();
    if (Math.abs(event.clientX - bounds.right) <= 4) return cell.cellIndex - 1;
    if (Math.abs(event.clientX - bounds.left) <= 4 && cell.cellIndex > 1)
      return cell.cellIndex - 2;
    return -1;
  }
  function change(update: (items: MysqlRowChange[]) => MysqlRowChange[]) {
    setDraft((previous) => ({
      result,
      changes: update(previous.result === result ? previous.changes : []),
    }));
  }
  function paintRowSelection(ids: string[]) {
    const body = tableRef.current?.tBodies[0];
    if (!body) return;
    const selected = new Set(ids);
    for (const row of body.rows) {
      const id = row.dataset.rowId;
      if (!id) continue;
      if (selected.has(id)) row.setAttribute("data-selected", "true");
      else row.removeAttribute("data-selected");
    }
  }
  function select(ids: string[], clearRange = false) {
    paintRowSelection(ids);
    pendingSelectedIds.current = ids;
    if (clearRange) pendingClearRange.current = true;
    if (rowDragging.current || ctrlSelecting.current) return;
    if (selectionFrame.current) return;
    selectionFrame.current = requestAnimationFrame(() => {
      selectionFrame.current = 0;
      flushPendingSelection();
    });
  }
  function valueChange(
    ids: string | string[],
    name: string,
    value: string | null,
  ) {
    if (busy || uncertain) return;
    change((items) => {
      const next = new Map(items.map((item) => [item.id, item]));
      for (const id of typeof ids === "string" ? [ids] : ids) {
        const row = sourceById.get(id);
        if (!row || !writable(name, row.row)) continue;
        const existing = next.get(id) ?? {
          id,
          row: row.row,
          values: {},
          deleted: false,
        };
        const values = { ...existing.values, [name]: value };
        if (
          row.row !== null &&
          value === result.rows[row.row][columnIndex(name)]
        )
          delete values[name];
        next.delete(id);
        if (Object.keys(values).length || row.row === null || existing.deleted)
          next.set(id, { ...existing, values });
      }
      return [...next.values()];
    });
  }
  function commit() {
    if (!edit) return;
    if (consoleMode && /^json$/i.test(type(edit.column))) {
      try {
        JSON.parse(edit.value);
      } catch {
        toast.error("JSON 格式不正确");
        return;
      }
    }
    valueChange(edit.id, edit.column, edit.value);
    setEdit(null);
  }
  function copySelection(format: string) {
    const names =
      bounds && !selected.length
        ? columns.slice(bounds.left, bounds.right + 1)
        : columns;
    const data = {
      ...result,
      columns: names,
      rows: exportedRows.map((item) =>
        names.map((key) => item.values[columnIndex(key)]),
      ),
    };
    try {
      void copy(
        format === "tsv"
          ? data.rows
              .map((row) => row.map((value) => value ?? "NULL").join("\t"))
              .join("\n")
          : mysqlGridExport(data, format, target),
      );
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  function copyUpdates() {
    if (!target || !canEdit) return;
    try {
      const keys = target.columns.filter((column) => column.key === "PRI");
      const names = columns.filter(
        (name) => writable(name, 0) && !keys.some((key) => key.name === name),
      );
      if (!names.length) throw new Error("没有可复制的更新字段");
      void copy(
        exportedRows
          .filter((item) => item.row !== null)
          .map(
            (item) =>
              `UPDATE ${quoteMysqlIdentifier(target.database)}.${quoteMysqlIdentifier(target.table)} SET ${names.map((name) => `${quoteMysqlIdentifier(name)} = ${mysqlValueSql(item.values[columnIndex(name)], type(name))}`).join(", ")} WHERE ${keys.map((key) => `${quoteMysqlIdentifier(key.name)} <=> ${mysqlValueSql(result.rows[item.row!][columnIndex(key.name)], key.type)}`).join(" AND ")} LIMIT 1;`,
          )
          .join("\n"),
      );
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  function add(clone?: string) {
    if (!target || busy || uncertain) return;
    const id = crypto.randomUUID();
    const original = rows.find((item) => item.id === clone);
    const values = original
      ? Object.fromEntries(
          target.columns
            .filter(
              (column) =>
                !/auto_increment|generated/i.test(column.extra) &&
                (!consoleMode || !excludePrimary || column.key !== "PRI") &&
                writable(column.name, null) &&
                result.columns.includes(column.name),
            )
            .map((column) => [
              column.name,
              original.values[columnIndex(column.name)],
            ]),
        )
      : {};
    change((items) => [...items, { id, row: null, values, deleted: false }]);
    setStatus("all");
    setKeyword("");
    setFilters([]);
    setPage({ key: "", page: 1 });
    setRange(null);
    select([id]);
  }
  function remove(ids: string[], restore = false) {
    if (busy || uncertain) return;
    change((items) => {
      let next = [...items];
      for (const id of ids) {
        const row = sourceById.get(id);
        if (!row || (row.row !== null && !canEdit)) continue;
        const previous = next.find((item) => item.id === id);
        next = next.filter((item) => item.id !== id);
        if (row.row !== null)
          next.push({
            id,
            row: row.row,
            values: previous?.values ?? {},
            deleted: !restore,
          });
      }
      return next.filter(
        (item) =>
          item.row === null || item.deleted || Object.keys(item.values).length,
      );
    });
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("已复制");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  function exportFile(format: string, scope?: string) {
    if (consoleMode && !scope) {
      setExportDialog({
        format,
        scope: selectedIds.length ? "selected" : "all",
      });
      return;
    }
    try {
      const exportColumns =
        scope === "selected" && bounds && !selected.length
          ? columns.slice(bounds.left, bounds.right + 1)
          : columns;
      const exportSource =
        scope === "page" ? visibleRows : scope === "all" ? rows : exportedRows;
      if (!exportSource.length) {
        toast.error("当前没有可导出的数据");
        return;
      }
      const data = {
        ...result,
        columns: exportColumns,
        rows: exportSource.map((row) =>
          exportColumns.map((name) => row.values[columnIndex(name)]),
        ),
      };
      const text = mysqlGridExport(data, format, target);
      downloadMysqlFile(`${filename}.${format}`, text);
      setExportStatus(
        `已导出 ${data.rows.length} 行 · ${new TextEncoder().encode(text).length} B`,
      );
      setExportDialog(null);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function apply() {
    if (!target || !dirty || busy || uncertain) return;
    try {
      const sql = mysqlChangesSql(result, target, changes);
      if (!sql) {
        change(() => []);
        return;
      }
      setSubmitting(true);
      const output = await onApply(sql);
      if (!output) return;
      if (
        output.some((set) => set.affectedRows !== "1") ||
        output.length !==
          changes.filter((item) => item.row !== null || !item.deleted).length
      ) {
        setUncertain(true);
        toast.error("影响行数与预期不符，请刷新核对服务器数据，勿重复提交");
        return;
      }
      change(() => []);
      onDirty?.(false);
      toast.success("已提交变更");
      onRefresh();
    } catch (error) {
      setUncertain(true);
      toast.error(
        `${errorMessage(error)}。执行可能部分完成，请刷新核对后再编辑。`,
      );
    } finally {
      setSubmitting(false);
    }
  }
  function sortBy(name: string, direction?: "ASC" | "DESC") {
    setSort(direction ? { name, direction } : null);
    if (direction) onSort?.(name, direction);
    if (consoleMode) resetSelection();
  }
  function moveColumn(name: string, offset: number) {
    const next = [...columnNames],
      index = next.indexOf(name),
      to = index + offset;
    if (to < 0 || to >= next.length) return;
    next.splice(to, 0, next.splice(index, 1)[0]);
    setOrder(next);
    if (consoleMode) resetSelection();
  }
  async function dropColumn(name: string) {
    if (!target || dirty || busy || uncertain) return;
    try {
      const output = await onApply(
        `ALTER TABLE ${quoteMysqlIdentifier(target.database)}.${quoteMysqlIdentifier(target.table)} DROP COLUMN ${quoteMysqlIdentifier(name)};`,
      );
      if (output) onRefresh();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  const changesToolbar = dirty && (
    <div className="mysql-data-changes">
      <span role="status">
        {uncertain
          ? "提交结果未确认，请刷新核对服务器数据"
          : `${changes.length} 行待提交`}
      </span>
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => {
          change(() => []);
          onDirty?.(false);
          setUncertain(false);
          setEdit(null);
          if (uncertain) onRefresh();
        }}
      >
        撤销变更
      </Button>
      <Button
        size="sm"
        disabled={busy || uncertain}
        onClick={() => void apply()}
      >
        应用变更
      </Button>
    </div>
  );
  const exportMenu = (
    <>
      {["csv", "json", "tsv", "md", "sql"].map((format) => (
        <DropdownMenuItem
          key={format}
          disabled={
            !exported.rows.length ||
            (format === "sql" &&
              (!target ||
                columns.some((name) => /binary|blob|bit/i.test(type(name)))))
          }
          onSelect={() => exportFile(format)}
        >
          导出{" "}
          {format === "md"
            ? "Markdown"
            : format === "sql"
              ? "SQL INSERT"
              : format.toUpperCase()}
          {!consoleMode && selected.length ? "（选中行）" : ""}
        </DropdownMenuItem>
      ))}
    </>
  );
  const queryActions = (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        className={`mysql-list-tool${consoleMode ? " mysql-query-refresh" : ""}`}
        title="刷新结果"
        aria-label="刷新结果"
        disabled={busy}
        onClick={onRefresh}
      >
        <RefreshCw className={busy ? "animate-spin" : ""} />
        <span className="mysql-grid-action-label">刷新</span>
      </Button>
      {!consoleMode && onFilter && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="mysql-list-tool"
              title="按字段筛选"
              aria-label="按字段筛选"
              disabled={busy}
            >
              <Funnel />
              <span className="mysql-grid-action-label">筛选</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="mysql-table-menu mysql-grid-filter-menu">
            {columnNames.map((name) => (
              <DropdownMenuItem
                key={name}
                disabled={/binary|blob|bit/i.test(type(name))}
                onSelect={() => setFilterColumn(name)}
              >
                <Funnel />
                <span>{name}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Button
        variant="ghost"
        size="icon-sm"
        className="mysql-list-tool"
        title={target ? "新增行" : "当前结果不可新增行"}
        aria-label="新增行"
        disabled={busy || !target || uncertain}
        onClick={() => add()}
      >
        <Plus />
        <span className="mysql-grid-action-label">新增行</span>
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="mysql-list-tool"
        title="删除行"
        aria-label="删除行"
        disabled={!selected.length || !canEdit || busy || uncertain}
        onClick={() => remove(selected)}
      >
        <Trash2 />
        <span className="mysql-grid-action-label">删除行</span>
      </Button>
    </>
  );
  const toolbar = (
    <div className="mysql-data-toolbar">
      {leading}
      {showStatus && rowStatus === undefined && (
        <MysqlRowStatusSelect value={status} onChange={setStatus} />
      )}
      {!showStatus && (searchExpanded || !consoleMode) && (
        <Input
          ref={searchInput}
          className="mysql-result-search"
          aria-label="筛选当前结果"
          placeholder="搜索结果 / 列名"
          value={keyword}
          onChange={(event) => {
            setKeyword(event.target.value);
            resetSelection();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setKeyword("");
              setSearchExpanded(false);
              resetSelection();
            }
          }}
        />
      )}
      {consoleMode && !searchExpanded && result.columns.length > 0 && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setSearchExpanded(true);
            requestAnimationFrame(() => searchInput.current?.focus());
          }}
        >
          搜索
        </Button>
      )}
      {!queryActionsContainer && queryActions}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="mysql-list-tool"
            title="更多操作"
            aria-label="更多操作"
          >
            <Ellipsis />
            <span className="mysql-grid-action-label">
              {consoleMode ? "更多" : "行操作"}
            </span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="mysql-table-menu">
          {consoleMode && (
            <>
              <DropdownMenuItem
                disabled={!target || busy || uncertain}
                onSelect={() => setPaste("")}
              >
                粘贴为新增行
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!target || !selectedIds.length || busy || uncertain}
                onSelect={() => {
                  select(selectedIds);
                  setClone(true);
                }}
              >
                克隆所选行为新行
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!canEdit || !selectedIds.length || busy || uncertain}
                onSelect={() => {
                  const column = columns.find((name) => writable(name, 0));
                  if (column) {
                    select(selectedIds);
                    setBulk({ column, value: "", null: false });
                  }
                }}
              >
                批量修改所选
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!target || !connectionId}
                onSelect={() => setTableInfo(true)}
              >
                表信息
              </DropdownMenuItem>
            </>
          )}
          {!consoleMode && (
            <>
              <DropdownMenuItem
                onSelect={() => select(rows.map((row) => row.id))}
              >
                全选行
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!selected.length}
                onSelect={() => select([])}
              >
                清除选择
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!selected.length}
                onSelect={() => void copy(mysqlCsv(exported))}
              >
                复制选中行
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!selected.length || !canEdit || busy || uncertain}
                onSelect={() => remove(selected)}
              >
                删除选中行
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!selected.length || !canEdit || busy || uncertain}
                onSelect={() => {
                  const column = columns.find((name) => writable(name, 0));
                  if (column) setBulk({ column, value: "", null: false });
                }}
              >
                批量编辑
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!selected.length || busy || uncertain}
                onSelect={() => remove(selected, true)}
              >
                还原选中行
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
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
        <DropdownMenuContent align="end" className="mysql-table-menu">{exportMenu}</DropdownMenuContent>
      </DropdownMenu>
      <MysqlColumnSettings
        columns={columnNames.map((name) => ({ id: name, label: name }))}
        hidden={new Set(hidden)}
        keepOne
        onHidden={(name, hide) => {
          if (consoleMode) resetSelection();
          setHidden((items) =>
            hide ? [...items, name] : items.filter((item) => item !== name),
          );
        }}
        onMove={moveColumn}
      >
        <span className="mysql-grid-action-label">
          {consoleMode ? "列设置" : "列"}
        </span>
      </MysqlColumnSettings>
    </div>
  );
  return (
    <div
      className={`mysql-data-view${consoleMode ? " mysql-query-grid" : ""}`}
      onKeyDown={(event) => {
        if (
          !consoleMode ||
          !(event.ctrlKey || event.metaKey) ||
          event.key.toLowerCase() !== "c" ||
          (event.target instanceof HTMLElement &&
            event.target.closest("input, textarea"))
        )
          return;
        if (!selectedIds.length) return;
        event.preventDefault();
        copySelection("tsv");
      }}
    >
      {toolbarContainer ? createPortal(toolbar, toolbarContainer) : toolbar}
      {queryActionsContainer &&
        createPortal(queryActions, queryActionsContainer)}
      {!consoleMode &&
        (changesContainer
          ? createPortal(changesToolbar, changesContainer)
          : changesToolbar)}
      {consoleMode && filters.length > 0 && (
        <div className="mysql-query-filters" aria-label="筛选条件">
          {filters.map((filter, index) => (
            <Button
              key={`${filter.column}:${index}`}
              variant="outline"
              size="sm"
              title="移除筛选条件"
              onClick={() => {
                setFilters((items) => items.filter((item) => item !== filter));
                resetSelection();
              }}
            >
              {filter.column} {mysqlFilterLabels[filter.op]}{" "}
              {filter.values?.join(", ") ?? filter.value}
              <X />
            </Button>
          ))}
        </div>
      )}
      {!consoleMode && result.truncated && (
        <p className="px-2 py-1 text-muted-foreground" role="status">
          结果已截断，导出仅包含当前返回的数据，暂不支持回写。
        </p>
      )}
      <MysqlOverlayScroll>
        <table
          ref={tableRef}
          className="mysql-data-grid"
          aria-label="MySQL 数据表格"
          style={
            {
              ...Object.fromEntries(
                columns.map((name, index) => [
                  `--mysql-column-${index}`,
                  `${widths[name] ?? mysqlColumnWidth(name, type(name))}px`,
                ]),
              ),
              width: `max(100%, calc(48px${columns.map((_, index) => ` + var(--mysql-column-${index})`).join("")}))`,
              minWidth: `max(100%, calc(48px${columns.map((_, index) => ` + var(--mysql-column-${index})`).join("")}))`,
            } as CSSProperties
          }
        >
          <colgroup>
            <col style={{ width: 48 }} />
            {columns.map((name, index) => (
              <col
                key={name}
                style={{
                  width: `var(--mysql-column-${index})`,
                }}
              />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th className="mysql-data-rownum">
                <button
                  title="全选行"
                  onClick={() => {
                    const scope = consoleMode ? visibleRows : rows;
                    select(
                      scope.every((row) => selectedSet.has(row.id))
                        ? []
                        : scope.map((row) => row.id),
                      true,
                    );
                  }}
                >
                  #
                </button>
              </th>
              {columns.map((name, index) => (
                <th
                  key={name}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.currentTarget
                      .querySelector<HTMLButtonElement>(
                        `button[aria-label$="列操作"]`,
                      )
                      ?.click();
                  }}
                  aria-sort={
                    sort?.name === name
                      ? sort.direction === "ASC"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <div className="mysql-data-heading">
                    <span className="mysql-data-field">
                      <strong
                        data-search-hit={
                          !!keyword &&
                          name.toLowerCase().includes(keyword.toLowerCase())
                        }
                      >
                        {name}
                      </strong>
                      <span title={type(name)}>{type(name) || "—"}</span>
                    </span>
                    <button
                      title={`排序 ${name}`}
                      aria-label={`排序 ${name}`}
                      disabled={busy}
                      onClick={() =>
                        sortBy(
                          name,
                          sort?.name === name
                            ? sort.direction === "ASC"
                              ? "DESC"
                              : consoleMode
                                ? undefined
                                : "ASC"
                            : "ASC",
                        )
                      }
                    >
                      {sort?.name === name ? (
                        sort.direction === "ASC" ? (
                          <ArrowUp />
                        ) : (
                          <ArrowDown />
                        )
                      ) : (
                        <ArrowUpDown />
                      )}
                    </button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          aria-label={`${name} 列操作`}
                          title={`${name} 列操作`}
                        >
                          <ChevronDown />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent className="mysql-table-menu mysql-column-menu">
                        {(consoleMode || onFilter) && (
                          <>
                            <DropdownMenuItem
                              disabled={
                                busy || /binary|blob|bit/i.test(type(name))
                              }
                              onSelect={() => {
                                setFilterColumn(name);
                              }}
                            >
                              <Funnel />
                              筛选
                            </DropdownMenuItem>
                          </>
                        )}
                        {consoleMode && (
                          <>
                            <DropdownMenuItem
                              disabled={
                                !filters.some((item) => item.column === name)
                              }
                              onSelect={() => {
                                setFilters((items) =>
                                  items.filter((item) => item.column !== name),
                                );
                                resetSelection();
                              }}
                            >
                              <FunnelX />
                              清除列筛选
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={sort?.name !== name}
                              onSelect={() => sortBy(name)}
                            >
                              <ListFilter />
                              清除排序
                            </DropdownMenuItem>
                          </>
                        )}
                        <DropdownMenuItem
                          disabled={busy}
                          onSelect={() => sortBy(name, "ASC")}
                        >
                          <ArrowUp />
                          升序排列
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={busy}
                          onSelect={() => sortBy(name, "DESC")}
                        >
                          <ArrowDown />
                          降序排列
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() =>
                            setDetail({
                              title: `字段 ${name}`,
                              content: JSON.stringify(
                                columnInfo(name) ??
                                  result.columnMetadata?.[
                                    columnIndex(name)
                                  ] ?? { name, type: type(name) },
                                null,
                                2,
                              ),
                            })
                          }
                        >
                          <Info />
                          列详情
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => void copy(name)}>
                          <Copy />
                          复制列名
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() =>
                            void copy(
                              rows
                                .map(
                                  (row) =>
                                    row.values[columnIndex(name)] ?? "NULL",
                                )
                                .join("\n"),
                            )
                          }
                        >
                          <ClipboardCopy />
                          复制列数据
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={columns.length < 2}
                          onSelect={() => {
                            setHidden((items) => [...items, name]);
                            if (consoleMode) resetSelection();
                          }}
                        >
                          <EyeOff />
                          隐藏列
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={
                            !target ||
                            dirty ||
                            busy ||
                            uncertain ||
                            target.columns.length <= 1
                          }
                          onSelect={() => void dropColumn(name)}
                        >
                          <Trash2 />
                          删除列
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                  <MysqlGridResizeHandle
                    label={`调整 ${name} 列宽`}
                    orientation="vertical"
                    value={widths[name] ?? mysqlColumnWidth(name, type(name))}
                    min={90}
                    max={1600}
                    property={`--mysql-column-${index}`}
                    onChange={(width) => setWidth(name, width)}
                  />
                </th>
              ))}
            </tr>
          </thead>
          <ContextMenu.Root>
          <ContextMenu.Trigger asChild>
          <tbody
            onDoubleClickCapture={(event) => {
              if (bodyColumnEdge(event) < 0) return;
              event.preventDefault();
              event.stopPropagation();
            }}
            onPointerMove={(event) => {
              if (event.buttons || resizing.current) return;
              const table = event.currentTarget.closest("table");
              if (!table) return;
              if (bodyColumnEdge(event) >= 0) {
                if (!table.hasAttribute("data-column-edge"))
                  table.dataset.columnEdge = "";
              } else delete table.dataset.columnEdge;
            }}
            onPointerLeave={(event) => {
              const table = event.currentTarget.closest("table");
              if (table) delete table.dataset.columnEdge;
            }}
            onPointerDownCapture={(event) => {
              const index = bodyColumnEdge(event);
              const table = event.currentTarget.closest("table");
              const name = columns[index];
              if (!table || name === undefined) return;
              resizeColumn(event, {
                element: table,
                handle:
                  table.tHead?.rows[0]?.cells[
                    index + 1
                  ]?.querySelector<HTMLElement>('[role="separator"]') ??
                  undefined,
                vertical: true,
                property: `--mysql-column-${index}`,
                value: widths[name] ?? mysqlColumnWidth(name, type(name)),
                min: 90,
                max: 1600,
                onChange: (width) => setWidth(name, width),
              });
            }}
          >
            {visibleRows.map((row, position) => (
              <tr
                key={row.id}
                data-row-id={row.id}
                style={
                  {
                    "--mysql-row-height": `${rowHeights[row.id] ?? 34}px`,
                  } as CSSProperties
                }
                data-selected={
                  (pendingSelectedIds.current ?? selected).includes(row.id)
                }
                data-change={
                  row.change?.deleted
                    ? "deleted"
                    : row.row === null
                      ? "new"
                      : row.change
                        ? "updated"
                        : undefined
                }
              >
                <td className="mysql-data-rownum">
                  <button
                    aria-label={`选择第 ${position + 1} 行`}
                    onPointerDown={(event) => {
                      if (event.button !== 0 || busy) return;
                      event.preventDefault();
                      ctrlSelecting.current = event.ctrlKey || event.metaKey;
                      rowDragging.current = true;
                      if (event.shiftKey)
                        select(
                          visibleRows
                            .slice(
                              Math.min(rowAnchor.current, position),
                              Math.max(rowAnchor.current, position) + 1,
                            )
                            .map((item) => item.id),
                          true,
                        );
                      else {
                        rowAnchor.current = position;
                        const live = pendingSelectedIds.current ?? selected;
                        select(
                          event.ctrlKey || event.metaKey
                            ? live.includes(row.id)
                              ? live.filter((id) => id !== row.id)
                              : [...live, row.id]
                            : [row.id],
                          true,
                        );
                      }
                    }}
                    onPointerEnter={() => {
                      if (!rowDragging.current) return;
                      select(
                        visibleRows
                          .slice(
                            Math.min(rowAnchor.current, position),
                            Math.max(rowAnchor.current, position) + 1,
                          )
                          .map((item) => item.id),
                      );
                    }}
                    onClick={(event) => {
                      if (event.detail !== 0) return;
                      if (event.shiftKey && selected.length) {
                        const scope = consoleMode ? visibleRows : rows;
                        const last = scope.findIndex(
                          (item) => item.id === selected[selected.length - 1],
                        );
                        select(
                          scope
                            .slice(
                              Math.min(last, position),
                              Math.max(last, position) + 1,
                            )
                            .map((item) => item.id),
                          true,
                        );
                      } else {
                        const live = pendingSelectedIds.current ?? selected;
                        select(
                          event.ctrlKey || event.metaKey
                            ? live.includes(row.id)
                              ? live.filter((id) => id !== row.id)
                              : [...live, row.id]
                            : [row.id],
                          true,
                        );
                      }
                    }}
                  >
                    {row.row === null
                      ? consoleMode
                        ? "新"
                        : "+"
                      : consoleMode
                        ? (page - 1) * pageSize + position + 1
                        : row.row + offset + 1}
                  </button>
                  <MysqlGridResizeHandle
                    label={`调整第 ${position + 1} 行高`}
                    orientation="horizontal"
                    property="--mysql-row-height"
                    value={rowHeights[row.id] ?? 34}
                    min={34}
                    max={320}
                    onChange={(height) =>
                      setRowHeights((items) => ({ ...items, [row.id]: height }))
                    }
                  />
                </td>
                {columns.map((name, columnPosition) => {
                  const value = row.values[columnIndex(name)];
                  const editable =
                    writable(name, row.row) &&
                    !busy &&
                    !uncertain &&
                    !row.change?.deleted;
                  return (
                    <td
                      key={name}
                      data-modified={
                        row.change && Object.hasOwn(row.change.values, name)
                      }
                      data-range={
                        consoleMode &&
                        bounds &&
                        position >= bounds.top &&
                        position <= bounds.bottom &&
                        columnPosition >= bounds.left &&
                        columnPosition <= bounds.right
                          ? true
                          : undefined
                      }
                    >
                          <div
                            className="mysql-data-cell"
                            tabIndex={0}
                            aria-label={`${name} 第 ${position + 1} 行`}
                            title={value ?? "NULL"}
                            onPointerDown={(event) => {
                              if (
                                event.button !== 0 ||
                                busy ||
                                (event.target instanceof HTMLElement &&
                                  event.target.closest(
                                    "input, textarea, [data-slot=select-trigger]",
                                  ))
                              )
                                return;
                              if (!consoleMode) {
                                ctrlSelecting.current =
                                  event.ctrlKey || event.metaKey;
                                if (event.shiftKey)
                                  select(
                                    visibleRows
                                      .slice(
                                        Math.min(rowAnchor.current, position),
                                        Math.max(rowAnchor.current, position) +
                                          1,
                                      )
                                      .map((item) => item.id),
                                    true,
                                  );
                                else {
                                  rowAnchor.current = position;
                                  const live =
                                    pendingSelectedIds.current ?? selected;
                                  select(
                                    event.ctrlKey || event.metaKey
                                      ? live.includes(row.id)
                                        ? live.filter((id) => id !== row.id)
                                        : [...live, row.id]
                                      : [row.id],
                                    true,
                                  );
                                }
                                return;
                              }
                              select([]);
                              setRange({
                                anchor:
                                  event.shiftKey && range
                                    ? range.anchor
                                    : [position, columnPosition],
                                focus: [position, columnPosition],
                              });
                              dragging.current = true;
                            }}
                            onPointerEnter={() => {
                              if (!dragging.current) return;
                              setRange((current) =>
                                current
                                  ? {
                                      ...current,
                                      focus: [position, columnPosition],
                                    }
                                  : null,
                              );
                            }}
                            onContextMenu={() => {
                              cellMenu.current = { rowId: row.id, name };
                              if (
                                !selectedSet.has(row.id) &&
                                !(
                                  bounds &&
                                  position >= bounds.top &&
                                  position <= bounds.bottom &&
                                  columnPosition >= bounds.left &&
                                  columnPosition <= bounds.right
                                )
                              ) {
                                select([row.id], true);
                              }
                            }}
                            onDoubleClick={() =>
                              editable
                                ? setEdit({
                                    id: row.id,
                                    column: name,
                                    value: value ?? "",
                                  })
                                : setDetail({
                                    title: name,
                                    content: value ?? "NULL",
                                  })
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Enter" && editable)
                                setEdit({
                                  id: row.id,
                                  column: name,
                                  value: value ?? "",
                                });
                            }}
                          >
                            {edit?.id === row.id && edit.column === name ? (
                              consoleMode &&
                              (/^enum\(/i.test(type(name)) ||
                                /^(bool|boolean|tinyint\(1\))$/i.test(
                                  type(name),
                                )) ? (
                                <Select
                                  value={edit.value || "__empty__"}
                                  onValueChange={(value) => {
                                    valueChange(
                                      row.id,
                                      name,
                                      value === "__empty__" ? "" : value,
                                    );
                                    setEdit(null);
                                  }}
                                >
                                  <SelectTrigger
                                    autoFocus
                                    aria-label={`编辑 ${name}`}
                                  >
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent position="popper" className="mysql-table-select-content">
                                    {(/^enum\(/i.test(type(name))
                                      ? Array.from(
                                          type(name).matchAll(
                                            /'((?:''|\\.|[^'])*)'/g,
                                          ),
                                          (match) =>
                                            match[1]
                                              .replace(/''/g, "'")
                                              .replace(/\\(.)/g, "$1"),
                                        )
                                      : ["0", "1"]
                                    ).map((value) => (
                                      <SelectItem
                                        key={value}
                                        value={value || "__empty__"}
                                      >
                                        {value || '""'}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              ) : consoleMode && /^json$/i.test(type(name)) ? (
                                <Textarea
                                  autoFocus
                                  aria-label={`编辑 ${name}`}
                                  value={edit.value}
                                  onChange={(event) =>
                                    setEdit({
                                      ...edit,
                                      value: event.target.value,
                                    })
                                  }
                                  onBlur={commit}
                                  onKeyDown={(event) => {
                                    event.stopPropagation();
                                    if (event.key === "Escape") setEdit(null);
                                    if (
                                      (event.ctrlKey || event.metaKey) &&
                                      event.key === "Enter"
                                    )
                                      commit();
                                  }}
                                />
                              ) : (
                                <input
                                  autoFocus
                                  step={1}
                                  type={
                                    consoleMode && /^date$/i.test(type(name))
                                      ? "date"
                                      : consoleMode &&
                                          /^(datetime|timestamp)/i.test(
                                            type(name),
                                          )
                                        ? "datetime-local"
                                        : "text"
                                  }
                                  aria-label={`编辑 ${name}`}
                                  value={
                                    consoleMode &&
                                    /^(datetime|timestamp)/i.test(type(name))
                                      ? edit.value.replace(" ", "T")
                                      : edit.value
                                  }
                                  onChange={(event) =>
                                    setEdit({
                                      ...edit,
                                      value:
                                        consoleMode &&
                                        /^(datetime|timestamp)/i.test(
                                          type(name),
                                        )
                                          ? event.target.value.replace("T", " ")
                                          : event.target.value,
                                    })
                                  }
                                  onBlur={commit}
                                  onKeyDown={(event) => {
                                    event.stopPropagation();
                                    if (event.key === "Enter") commit();
                                    if (event.key === "Escape") setEdit(null);
                                  }}
                                />
                              )
                            ) : value === null ? (
                              <span className="mysql-null">
                                {row.row === null &&
                                !Object.hasOwn(row.change?.values ?? {}, name)
                                  ? "DEFAULT"
                                  : "NULL"}
                              </span>
                            ) : value === "" ? (
                              <span className="mysql-null">""</span>
                            ) : (
                              value
                            )}
                          </div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          </ContextMenu.Trigger>
                        <ContextMenu.Portal>
                          <ContextMenu.Content className="dropdown-menu-content mysql-grid-context">
                            {(() => {
                              const target = cellMenu.current;
                              const row = target
                                ? rows.find((item) => item.id === target.rowId)
                                : undefined;
                              const name = target?.name ?? "";
                              if (!row || !name) return null;
                              const value = row.values[columnIndex(name)];
                              const editable =
                                writable(name, row.row) &&
                                !busy &&
                                !uncertain &&
                                !row.change?.deleted;
                              return (
                            <>
                            {consoleMode && (
                              <>
                                <ContextMenu.Sub>
                                  <ContextMenu.SubTrigger className="dropdown-menu-item">
                                    复制
                                    <ChevronDown className="ml-auto size-3" />
                                  </ContextMenu.SubTrigger>
                                  <ContextMenu.Portal>
                                    <ContextMenu.SubContent className="dropdown-menu-content">
                                      <ContextMenu.Item
                                        className="dropdown-menu-item"
                                        onSelect={() => copySelection("tsv")}
                                      >
                                        复制选中区域（TSV）
                                      </ContextMenu.Item>
                                      {[
                                        ["csv", "CSV"],
                                        ["json", "JSON"],
                                        ["md", "Markdown"],
                                        ["sql", "SQL INSERT"],
                                      ].map(([format, label]) => (
                                        <ContextMenu.Item
                                          key={format}
                                          className="dropdown-menu-item"
                                          disabled={
                                            format === "sql" &&
                                            (!target ||
                                              columns.some((name) =>
                                                /blob|binary|bit/i.test(
                                                  type(name),
                                                ),
                                              ))
                                          }
                                          onSelect={() => copySelection(format)}
                                        >
                                          复制为 {label}
                                        </ContextMenu.Item>
                                      ))}
                                      <ContextMenu.Item
                                        className="dropdown-menu-item"
                                        disabled={!canEdit}
                                        onSelect={copyUpdates}
                                      >
                                        复制为 SQL UPDATE
                                      </ContextMenu.Item>
                                      <ContextMenu.Item
                                        className="dropdown-menu-item"
                                        onSelect={() => void copy(name)}
                                      >
                                        复制列名
                                      </ContextMenu.Item>
                                    </ContextMenu.SubContent>
                                  </ContextMenu.Portal>
                                </ContextMenu.Sub>
                                <ContextMenu.Item
                                  className="dropdown-menu-item"
                                  disabled={!row.change || busy}
                                  onSelect={() => {
                                    change((items) =>
                                      items
                                        .map((item) => {
                                          if (item.id !== row.id) return item;
                                          const values = { ...item.values };
                                          delete values[name];
                                          return { ...item, values };
                                        })
                                        .filter(
                                          (item) =>
                                            item.row === null ||
                                            item.deleted ||
                                            Object.keys(item.values).length,
                                        ),
                                    );
                                  }}
                                >
                                  撤销此单元格修改
                                </ContextMenu.Item>
                                <ContextMenu.Item
                                  className="dropdown-menu-item"
                                  disabled={!selectedIds.length || busy}
                                  onSelect={() =>
                                    change((items) =>
                                      items.filter(
                                        (item) =>
                                          !selectedIds.includes(item.id),
                                      ),
                                    )
                                  }
                                >
                                  撤销所选修改
                                </ContextMenu.Item>
                                <ContextMenu.Item
                                  className="dropdown-menu-item"
                                  disabled={!selectedIds.length}
                                  onSelect={resetSelection}
                                >
                                  清除选区
                                </ContextMenu.Item>
                              </>
                            )}
                            {consoleMode && (
                              <ContextMenu.Item
                                className="dropdown-menu-item"
                                disabled={!selectedIds.length}
                                onSelect={() => copySelection("tsv")}
                              >
                                复制所选内容
                              </ContextMenu.Item>
                            )}
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              onSelect={() =>
                                setDetail({
                                  title: name,
                                  content: value ?? "NULL",
                                })
                              }
                            >
                              单元格详情
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              onSelect={() =>
                                setDetail({
                                  title: "行详情",
                                  content: JSON.stringify(
                                    Object.fromEntries(
                                      result.columns.map((key, index) => [
                                        key,
                                        row.values[index],
                                      ]),
                                    ),
                                    null,
                                    2,
                                  ),
                                })
                              }
                            >
                              行详情
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              onSelect={() => void copy(value ?? "NULL")}
                            >
                              复制单元格
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              onSelect={() =>
                                void copy(
                                  JSON.stringify(
                                    Object.fromEntries(
                                      result.columns.map((key, index) => [
                                        key,
                                        row.values[index],
                                      ]),
                                    ),
                                  ),
                                )
                              }
                            >
                              复制行为 JSON
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              disabled={
                                (!onFilter && !consoleMode) ||
                                busy ||
                                /binary|blob|bit/i.test(type(name))
                              }
                              onSelect={() => {
                                if (consoleMode) {
                                  setFilters((items) => [
                                    ...items.filter(
                                      (item) => item.column !== name,
                                    ),
                                    {
                                      column: name,
                                      op: value === null ? "isNull" : "equals",
                                      value: value ?? "",
                                    },
                                  ]);
                                  resetSelection();
                                } else
                                  onFilter?.(
                                    `${quoteMysqlIdentifier(name)} <=> ${mysqlValueSql(value, type(name))}`,
                                  );
                              }}
                            >
                              以此值筛选
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              disabled={!editable}
                              onSelect={() =>
                                setEdit({
                                  id: row.id,
                                  column: name,
                                  value: value ?? "",
                                })
                              }
                            >
                              编辑单元格
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              disabled={
                                !editable || !columnInfo(name)?.nullable
                              }
                              onSelect={() => valueChange(row.id, name, null)}
                            >
                              设为 NULL
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              disabled={!editable}
                              onSelect={() => {
                                const targets = (
                                  selectedIds.length ? selectedIds : [row.id]
                                ).filter((id) => {
                                  const item = sourceById.get(id);
                                  return item && writable(name, item.row);
                                });
                                if (targets.length < 2) {
                                  toast.error("请先选择至少两行");
                                  return;
                                }
                                const index = columnIndex(name);
                                if (
                                  !targets.some((id) => {
                                    const item = rows.find((current) => current.id === id);
                                    return (item?.values[index] ?? null) !== value;
                                  })
                                ) {
                                  toast.error("选中行已是该值");
                                  return;
                                }
                                valueChange(targets, name, value);
                              }}
                            >
                              将此值应用到选中行
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              disabled={!editable || !selectedIds.length}
                              onSelect={() => {
                                select(selectedIds);
                                setBulk({
                                  column: name,
                                  value: value ?? "",
                                  null: value === null,
                                });
                              }}
                            >
                              批量编辑
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              disabled={!target || busy || uncertain}
                              onSelect={() => add(row.id)}
                            >
                              克隆行
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              disabled={!editable}
                              onSelect={() => remove([row.id])}
                            >
                              删除行
                            </ContextMenu.Item>
                            {consoleMode && (
                              <ContextMenu.Item
                                className="dropdown-menu-item"
                                disabled={
                                  !canEdit ||
                                  !selectedIds.length ||
                                  busy ||
                                  uncertain
                                }
                                onSelect={() => remove(selectedIds)}
                              >
                                删除所选行
                              </ContextMenu.Item>
                            )}
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              disabled={!row.change || busy}
                              onSelect={() =>
                                change((items) =>
                                  items.filter((item) => item.id !== row.id),
                                )
                              }
                            >
                              还原行
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              onSelect={() =>
                                select(
                                  (consoleMode ? visibleRows : rows).map(
                                    (item) => item.id,
                                  ),
                                )
                              }
                            >
                              全选行
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              onSelect={() => exportFile("csv")}
                            >
                              导出 CSV
                            </ContextMenu.Item>
                            <ContextMenu.Item
                              className="dropdown-menu-item"
                              onSelect={() => exportFile("json")}
                            >
                              导出 JSON
                            </ContextMenu.Item>
                            </>
                              );
                            })()}
                          </ContextMenu.Content>
                        </ContextMenu.Portal>

          </ContextMenu.Root>
        </table>
        {!rows.length && (
          <div className="table-empty">
            {result.columns.length
              ? "暂无数据"
              : `执行成功，影响 ${result.affectedRows} 行`}
          </div>
        )}
      </MysqlOverlayScroll>
      {consoleMode && (
        <footer className="mysql-data-footer">
          <div className="mysql-query-status">
            <span className="mysql-data-timing">
              {result.columns.length
                ? `${result.rows.length} 行`
                : `影响 ${result.affectedRows} 行`}{" "}
              · {result.elapsedMs} ms{result.truncated ? " · 已截断" : ""}
            </span>
            {changesToolbar}
            {exportStatus && <span role="status">{exportStatus}</span>}
          </div>
          {result.columns.length > 0 && (
            <DatabaseListPagination
              total={rows.length}
              page={page}
              pageSize={pageSize}
              pageSizes={[50, 100, 500, 1000]}
              label="结果分页"
              disabled={busy}
              onPage={(page) => {
                setPage({ key: viewKey, page });
                resetSelection();
              }}
              onPageSize={(size) => {
                setPageSize(size);
                resetSelection();
              }}
            />
          )}
        </footer>
      )}
      {filterColumn !== null && (
        <MysqlColumnFilterDialog
          key={filterColumn}
          column={filterColumn}
          initial={filters.filter((item) => item.column === filterColumn)}
          values={result.rows
            .map((row) => row[columnIndex(filterColumn)])
            .filter((value): value is string => value !== null)}
          loadValues={
            onLoadFilterValues
              ? () => onLoadFilterValues(filterColumn)
              : undefined
          }
          onApply={(conditions) => {
            if (consoleMode) {
              setFilters((items) => [
                ...items.filter((item) => item.column !== filterColumn),
                ...conditions,
              ]);
              resetSelection();
            } else onFilter?.(mysqlColumnFilterSql(conditions));
          }}
          onClear={() => {
            setFilters((items) =>
              items.filter((item) => item.column !== filterColumn),
            );
            resetSelection();
          }}
          onClose={() => setFilterColumn(null)}
        />
      )}
      <Dialog
        open={!!exportDialog}
        onOpenChange={(open) => {
          if (!open) setExportDialog(null);
        }}
      >
        <DialogContent className="mysql-table-dialog">
          <DialogHeader>
            <DialogTitle>导出结果集</DialogTitle>
            <DialogDescription className="sr-only">
              选择导出格式及范围
            </DialogDescription>
          </DialogHeader>
          {exportDialog && (
            <>
              <label className="text-xs">格式</label>
              <Select
                value={exportDialog.format}
                onValueChange={(format) =>
                  setExportDialog({ ...exportDialog, format })
                }
              >
                <SelectTrigger aria-label="导出格式">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper" className="mysql-table-select-content">
                  {[
                    ["csv", "CSV"],
                    ["json", "JSON"],
                    ["tsv", "TSV"],
                    ["md", "Markdown"],
                    ["sql", "SQL INSERT"],
                  ].map(([value, label]) => (
                    <SelectItem
                      key={value}
                      value={value}
                      disabled={
                        value === "sql" &&
                        (!target ||
                          columns.some((name) =>
                            /binary|blob|bit/i.test(type(name)),
                          ))
                      }
                    >
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <fieldset className="flex flex-wrap gap-4 text-xs">
                <legend className="mb-2">范围</legend>
                {[
                  ["all", "全部结果"],
                  ["page", "当前页"],
                  ["selected", "所选内容"],
                ].map(([value, label]) => (
                  <label key={value} className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="mysql-export-scope"
                      value={value}
                      checked={exportDialog.scope === value}
                      disabled={value === "selected" && !selectedIds.length}
                      onChange={() =>
                        setExportDialog({ ...exportDialog, scope: value })
                      }
                    />
                    {label}
                  </label>
                ))}
              </fieldset>
              <p className="text-xs text-muted-foreground">
                {`将导出 ${exportDialog.scope === "all" ? rows.length : exportDialog.scope === "page" ? visibleRows.length : exportedRows.length} 行 × ${exportDialog.scope === "selected" && bounds && !selected.length ? bounds.right - bounds.left + 1 : columns.length} 列`}
                {result.truncated ? "（仅包含已返回数据）" : ""}
              </p>
              <DialogFooter>
                <Button variant="outline" onClick={() => setExportDialog(null)}>
                  取消
                </Button>
                <Button
                  onClick={() =>
                    exportFile(exportDialog.format, exportDialog.scope)
                  }
                >
                  导出
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={paste !== null}
        onOpenChange={(open) => {
          if (!open) setPaste(null);
        }}
      >
        <DialogContent className="mysql-table-dialog">
          <DialogHeader>
            <DialogTitle>粘贴为新增行</DialogTitle>
            <DialogDescription>
              按当前可见列顺序粘贴 Tab 分隔数据。留空使用默认值，大写 NULL
              表示空值。
            </DialogDescription>
          </DialogHeader>
          <Textarea
            aria-label="粘贴数据"
            autoFocus
            rows={8}
            value={paste ?? ""}
            onChange={(event) => setPaste(event.target.value)}
          />
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={skipAuto}
              onChange={(event) => setSkipAuto(event.target.checked)}
            />
            忽略自增列
          </label>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPaste(null)}>
              取消
            </Button>
            <Button
              disabled={!paste?.trim() || !target || busy || uncertain}
              onClick={() => {
                try {
                  const names = columns.filter(
                    (name) =>
                      writable(name, null) &&
                      (!skipAuto ||
                        !/auto_increment/i.test(columnInfo(name)?.extra ?? "")),
                  );
                  const input = mysqlPasteRows(paste ?? "");
                  if (
                    !names.length ||
                    input.some((row) => row.length > names.length)
                  )
                    throw new Error("粘贴列数超过可写入的可见列数量");
                  const inserted = input.map((row) => ({
                    id: crypto.randomUUID(),
                    row: null,
                    deleted: false,
                    values: Object.fromEntries(
                      row.flatMap((value, index) =>
                        value === ""
                          ? []
                          : [[names[index], value === "NULL" ? null : value]],
                      ),
                    ),
                  }));
                  change((items) => [...items, ...inserted]);
                  setStatus("all");
                  setKeyword("");
                  setFilters([]);
                  setRange(null);
                  select(inserted.map((row) => row.id));
                  setPage({ key: "", page: 1 });
                  setPaste(null);
                } catch (error) {
                  toast.error(errorMessage(error));
                }
              }}
            >
              确定
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={clone} onOpenChange={setClone}>
        <DialogContent className="mysql-table-dialog">
          <DialogHeader>
            <DialogTitle>克隆所选行为新行</DialogTitle>
            <DialogDescription>
              复制所选的 {selected.length} 行，应用修改后写入数据库。
            </DialogDescription>
          </DialogHeader>
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={excludePrimary}
              onChange={(event) => setExcludePrimary(event.target.checked)}
            />
            排除主键列
          </label>
          <DialogFooter>
            <Button variant="outline" onClick={() => setClone(false)}>
              取消
            </Button>
            <Button
              disabled={busy || uncertain}
              onClick={() => {
                selected.forEach((id) => add(id));
                setClone(false);
              }}
            >
              确定
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={tableInfo} onOpenChange={setTableInfo}>
        <DialogContent className="mysql-table-dialog mysql-properties mysql-query-properties">
          <DialogHeader>
            <DialogTitle>表信息</DialogTitle>
            <DialogDescription className="sr-only">
              {target?.table}
            </DialogDescription>
          </DialogHeader>
          {connectionId && target && (
            <MysqlTableInspector
              connectionId={connectionId}
              database={target.database}
              table={target.table}
              onClose={() => setTableInfo(false)}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!bulk}
        onOpenChange={(open) => {
          if (!open) setBulk(null);
        }}
      >
        <DialogContent className="mysql-table-dialog mysql-batch-edit">
          <DialogHeader>
            <DialogTitle>批量编辑</DialogTitle>
            <DialogDescription>
              修改已选的 {selected.length} 行，应用后仍需提交变更。
            </DialogDescription>
          </DialogHeader>
          {bulk && (
            <>
              <div className="mysql-batch-edit__form">
                <label className="mysql-batch-edit__field">
                  <span>列</span>
                  <Select
                    value={bulk.column}
                    onValueChange={(column) =>
                      setBulk({ ...bulk, column, null: false })
                    }
                  >
                    <SelectTrigger aria-label="批量编辑字段">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper" className="mysql-table-select-content">
                      {columns
                        .filter((name) => writable(name, 0))
                        .map((name) => (
                          <SelectItem key={name} value={name}>
                            {name}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="mysql-batch-edit__field">
                  <span>值</span>
                  <Textarea
                    aria-label="批量编辑值"
                    rows={3}
                    disabled={bulk.null}
                    value={bulk.value}
                    onChange={(event) =>
                      setBulk({ ...bulk, value: event.target.value })
                    }
                  />
                </label>
              </div>
              <DialogFooter>
                <label className="mysql-batch-edit__null">
                  <input
                    type="checkbox"
                    checked={bulk.null}
                    disabled={!columnInfo(bulk.column)?.nullable}
                    onChange={(event) =>
                      setBulk({ ...bulk, null: event.target.checked })
                    }
                  />
                  设为 NULL
                </label>
                <Button variant="outline" onClick={() => setBulk(null)}>
                  取消
                </Button>
                <Button
                  onClick={() => {
                    valueChange(
                      selected,
                      bulk.column,
                      bulk.null ? null : bulk.value,
                    );
                    setBulk(null);
                  }}
                >
                  应用到选中行
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!detail}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
      >
        <DialogContent className="mysql-table-dialog">
          <DialogHeader>
            <DialogTitle>{detail?.title}</DialogTitle>
            <DialogDescription className="sr-only">完整内容</DialogDescription>
          </DialogHeader>
          <Textarea
            className="max-h-96 font-mono"
            readOnly
            value={detail?.content ?? ""}
          />
          <Button
            variant="outline"
            onClick={() => void copy(detail?.content ?? "")}
          >
            复制
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  );
});
