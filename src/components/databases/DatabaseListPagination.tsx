import { useState } from "react";
import { ChevronLeft, ChevronRight, Ellipsis } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function DatabaseListPagination({
  total,
  page,
  pageSize,
  label,
  onPage,
  onPageSize,
  showTotal = true,
  disabled = false,
  pageSizes = [10, 20, 30, 50, 100],
}: {
  total: number;
  page: number;
  pageSize: number;
  label: string;
  onPage: (page: number) => void;
  onPageSize?: (size: number) => void;
  showTotal?: boolean;
  disabled?: boolean;
  pageSizes?: number[];
}) {
  const [jump, setJump] = useState<{ page: number; value: string } | null>(
    null,
  );
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const value = jump?.page === page ? jump.value : String(page);
  const numbers: (number | "previous" | "next")[] =
    pages <= 5
      ? Array.from({ length: pages }, (_, index) => index + 1)
      : [
          1,
          ...(page > 3 ? (["previous"] as const) : []),
          ...Array.from(
            { length: 3 },
            (_, index) => Math.max(2, Math.min(page - 1, pages - 3)) + index,
          ),
          ...(page < pages - 2 ? (["next"] as const) : []),
          pages,
        ];
  function go(next: number) {
    const bounded = Math.min(pages, Math.max(1, next || 1));
    onPage(bounded);
    setJump(null);
  }
  return (
    <nav
      className="host-pagination workspace-host-pagination mysql-list-pagination"
      aria-label={label}
    >
      {showTotal && (
        <span className="host-pagination__total">共 {total} 条</span>
      )}
      <Button
        variant="outline"
        size="icon-sm"
        title="上一页"
        aria-label="上一页"
        disabled={disabled || page <= 1}
        onClick={() => go(page - 1)}
      >
        <ChevronLeft />
      </Button>
      <div className="host-pagination__pages">
        {numbers.map((number) => (
          <button
            key={number}
            type="button"
            className="host-pagination__page"
            data-active={number === page}
            aria-current={number === page ? "page" : undefined}
            aria-label={
              typeof number === "number"
                ? undefined
                : number === "previous"
                  ? "向前跳转 3 页"
                  : "向后跳转 3 页"
            }
            title={
              typeof number === "number"
                ? undefined
                : number === "previous"
                  ? "向前跳转 3 页"
                  : "向后跳转 3 页"
            }
            disabled={disabled}
            onClick={() =>
              go(
                typeof number === "number"
                  ? number
                  : page + (number === "previous" ? -3 : 3),
              )
            }
          >
            {typeof number === "number" ? number : <Ellipsis size={14} />}
          </button>
        ))}
      </div>
      <Button
        variant="outline"
        size="icon-sm"
        title="下一页"
        aria-label="下一页"
        disabled={disabled || page >= pages}
        onClick={() => go(page + 1)}
      >
        <ChevronRight />
      </Button>
      {onPageSize && (
        <Select
          value={String(pageSize)}
          disabled={disabled}
          onValueChange={(size) => onPageSize(Number(size))}
        >
          <SelectTrigger
            className="host-pagination__size"
            aria-label="每页条数"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent
            className="host-pagination__size-content"
            position="popper"
            side="bottom"
            align="start"
            sideOffset={6}
          >
            {pageSizes.map((size) => (
              <SelectItem key={size} value={String(size)}>
                {size}条/页
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <label className="host-pagination__jump">
        前往
        <SearchInput
          inputMode="numeric"
          aria-label="跳转页码"
          disabled={disabled}
          value={value}
          onChange={(event) =>
            setJump({ page, value: event.target.value.replace(/[^0-9]/g, "") })
          }
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              go(Number(value));
            }
          }}
          onBlur={() => go(Number(value))}
        />
        页
      </label>
    </nav>
  );
}
