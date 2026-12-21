import { useRef, useState, type ReactNode } from "react";
import { Popover } from "radix-ui";
import { AlignRight, GripVertical, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export interface MysqlListColumn {
  id: string;
  label: string;
  width: number;
}

export interface MysqlListAppearance {
  stripe: boolean;
  border: boolean;
  header: boolean;
}

export function MysqlColumnSettings({
  columns,
  hidden,
  onHidden,
  onMove,
  children,
  keepOne = false,
}: {
  columns: { id: string; label: string }[];
  hidden: Set<string>;
  onHidden: (id: string, hidden: boolean) => void;
  onMove: (id: string, offset: number) => void;
  children?: ReactNode;
  keepOne?: boolean;
}) {
  const dragged = useRef<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const visibleCount = columns.filter(
    (column) => !hidden.has(column.id),
  ).length;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="mysql-list-tool"
          title="列设置"
          aria-label="列设置"
        >
          <AlignRight />
          {children}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={6}
          aria-label="列设置"
          className="mysql-list-settings mysql-column-settings"
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          {columns.map((column, index) => (
            <div
              key={column.id}
              className="mysql-list-settings__column"
              data-drop-target={over === column.id}
              onDragOver={(event) => {
                if (!dragged.current) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setOver(column.id);
              }}
              onDrop={(event) => {
                event.preventDefault();
                const from = columns.findIndex(
                  (item) => item.id === dragged.current,
                );
                if (from >= 0 && from !== index)
                  onMove(columns[from].id, index - from);
                dragged.current = null;
                setOver(null);
              }}
            >
              <button
                type="button"
                className="mysql-column-settings__drag"
                draggable
                title={`拖动${column.label}`}
                aria-label={`拖动${column.label}`}
                onDragStart={(event) => {
                  dragged.current = column.id;
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", column.id);
                }}
                onDragEnd={() => {
                  dragged.current = null;
                  setOver(null);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown")
                    return;
                  event.preventDefault();
                  const offset = event.key === "ArrowUp" ? -1 : 1;
                  if (index + offset >= 0 && index + offset < columns.length)
                    onMove(column.id, offset);
                }}
              >
                <GripVertical />
              </button>
              <label>
                <input
                  type="checkbox"
                  checked={!hidden.has(column.id)}
                  disabled={
                    keepOne && visibleCount === 1 && !hidden.has(column.id)
                  }
                  onChange={(event) =>
                    onHidden(column.id, !event.target.checked)
                  }
                />
                <span>{column.label}</span>
              </label>
            </div>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function MysqlListSettings({
  columns,
  hidden,
  onHidden,
  onMove,
  appearance,
  onAppearance,
}: {
  columns: MysqlListColumn[];
  hidden: Set<string>;
  onHidden: (id: string, hidden: boolean) => void;
  onMove: (id: string, offset: number) => void;
  appearance: MysqlListAppearance;
  onAppearance: (key: keyof MysqlListAppearance, value: boolean) => void;
}) {
  return (
    <>
      <MysqlColumnSettings
        columns={columns}
        hidden={hidden}
        onHidden={onHidden}
        onMove={onMove}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="mysql-list-tool"
            title="表格设置"
            aria-label="表格设置"
          >
            <Settings />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="mysql-list-settings">
          {(
            [
              ["stripe", "斑马纹"],
              ["border", "边框"],
              ["header", "表头背景"],
            ] as const
          ).map(([key, label]) => (
            <DropdownMenuCheckboxItem
              key={key}
              checked={appearance[key]}
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={(checked) => onAppearance(key, checked)}
            >
              <input
                type="checkbox"
                checked={appearance[key]}
                tabIndex={-1}
                readOnly
                aria-hidden="true"
              />
              {label}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
