import { useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import { Popover } from "radix-ui";
import { errorMessage } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export function MysqlQueryValueSelect({
  value,
  values = [],
  options = [],
  pageOptions,
  loadAll,
  placeholder = "选择筛选值",
  searchPlaceholder = "搜索值...",
  label = "筛选值",
  className,
  multiple = false,
  disabled = false,
  scopeToggle = false,
  onChange,
  onChangeValues,
}: {
  value: string;
  values?: string[];
  options?: string[];
  pageOptions?: string[];
  loadAll?: () => Promise<string[]>;
  placeholder?: string;
  searchPlaceholder?: string;
  label?: string;
  className?: string;
  multiple?: boolean;
  disabled?: boolean;
  scopeToggle?: boolean;
  onChange: (value: string) => void;
  onChangeValues?: (values: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"page" | "all">("page");
  const [allOptions, setAllOptions] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const loaded = useRef(false);
  const id = useId();
  const selected = multiple ? values : value ? [value] : [];
  const source =
    scopeToggle && scope === "all" ? allOptions : (pageOptions ?? options);
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return source.filter((option) => option.toLowerCase().includes(keyword));
  }, [source, query]);
  const display = multiple
    ? selected.length
      ? selected.length === 1
        ? selected[0] || '""'
        : `已选 ${selected.length} 项`
      : placeholder
    : value || placeholder;

  function close() {
    setOpen(false);
    setQuery("");
  }
  function pick(option: string) {
    if (multiple) {
      const next = selected.includes(option)
        ? selected.filter((item) => item !== option)
        : [...selected, option];
      onChangeValues?.(next);
      return;
    }
    onChange(option);
    close();
  }
  async function changeScope(next: "page" | "all") {
    setScope(next);
    if (next !== "all" || loaded.current || !loadAll) return;
    setLoading(true);
    setError("");
    try {
      const items = await loadAll();
      loaded.current = true;
      setAllOptions(items);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }

  return (
    <Popover.Root
      modal={false}
      open={open && !disabled}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <Popover.Trigger asChild>
        <button
          type="button"
          className={cn("mysql-query-value", className)}
          disabled={disabled}
          aria-label={label}
          aria-expanded={open && !disabled}
        >
          <span data-placeholder={!selected.length || undefined}>
            {display}
          </span>
          <ChevronDown />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={6}
          className={cn(
            "mysql-query-value__content",
            scopeToggle && "mysql-query-value__content--scope",
          )}
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <div className="mysql-query-value__search">
            <Search />
            <SearchInput
              autoFocus
              aria-label={searchPlaceholder}
              placeholder={searchPlaceholder}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                const next = query.trim();
                if (!next) return;
                pick(next);
              }}
            />
            {scopeToggle && (
              <div
                className="mysql-query-value__scope"
                role="group"
                aria-label="取值范围"
              >
                <button
                  type="button"
                  data-active={scope === "page"}
                  onClick={() => void changeScope("page")}
                >
                  当前页
                </button>
                <button
                  type="button"
                  data-active={scope === "all"}
                  onClick={() => void changeScope("all")}
                >
                  全部页
                </button>
              </div>
            )}
          </div>
          <div
            id={id}
            className="mysql-query-value__list"
            role="listbox"
            aria-label={label}
            aria-busy={loading}
          >
            {loading ? (
              <div className="mysql-query-value__empty" role="status">
                正在加载...
              </div>
            ) : error ? (
              <div className="mysql-query-value__empty" role="alert">
                {error}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void changeScope("all")}
                >
                  重试
                </Button>
              </div>
            ) : filtered.length ? (
              filtered.slice(0, 500).map((option) => {
                const checked = selected.includes(option);
                return (
                  <button
                    type="button"
                    key={option}
                    role="option"
                    aria-selected={checked}
                    title={option}
                    onClick={() => pick(option)}
                  >
                    {multiple && (
                      <input
                        type="checkbox"
                        readOnly
                        checked={checked}
                        tabIndex={-1}
                      />
                    )}
                    <span>{option || '""'}</span>
                    {!multiple && checked && <Check />}
                  </button>
                );
              })
            ) : (
              <div className="mysql-query-value__empty" role="status">
                {query.trim() ? "没有匹配的值" : "暂无可选值"}
              </div>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
