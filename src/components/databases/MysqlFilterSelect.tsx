import { useEffect, useId, useRef, useState } from "react";
import { Popover } from "radix-ui";
import { Check, ChevronDown, X } from "lucide-react";
import { SearchInput } from "@/components/ui/input";

export function MysqlFilterSelect({
  value,
  options,
  label,
  placeholder,
  empty,
  className,
  disabled,
  onChange,
}: {
  value: string;
  options: string[];
  label: string;
  placeholder: string;
  empty: string;
  className: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const open = opened && !disabled;
  const filtered = options.filter((option) =>
    option.toLowerCase().includes(query.toLowerCase()),
  );
  const index = filtered.indexOf(highlighted ?? value);
  const active = index < 0 ? 0 : index;
  useEffect(() => {
    if (open)
      list.current
        ?.querySelectorAll<HTMLElement>('[role="option"]')
        [active]?.scrollIntoView({ block: "nearest" });
  }, [active, open, query]);
  function changeOpen(next: boolean) {
    setOpened(next);
    setQuery("");
    setHighlighted(null);
  }
  function choose(next: string) {
    onChange(next);
    changeOpen(false);
    input.current?.focus();
  }
  return (
    <Popover.Root open={open} onOpenChange={changeOpen}>
      <Popover.Anchor asChild>
        <div
          className={`mysql-filter-select ${className}`}
          data-disabled={disabled}
          data-open={open}
        >
          <SearchInput
            ref={input}
            role="combobox"
            aria-label={label}
            aria-expanded={open}
            aria-controls={id}
            aria-autocomplete="list"
            aria-activedescendant={
              open && filtered.length ? `${id}-${active}` : undefined
            }
            disabled={disabled}
            placeholder={open ? value || placeholder : placeholder}
            value={open ? query : value}
            onClick={() => {
              if (!open) changeOpen(true);
            }}
            onChange={(event) => {
              setOpened(true);
              setQuery(event.target.value);
              setHighlighted(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (!open) {
                  changeOpen(true);
                  return;
                }
                const next =
                  (active +
                    (event.key === "ArrowDown" ? 1 : -1) +
                    filtered.length) %
                  filtered.length;
                setHighlighted(filtered[next] ?? null);
              } else if (event.key === "Enter" && open) {
                event.preventDefault();
                if (filtered[active]) choose(filtered[active]);
              } else if (event.key === "Escape" || event.key === "Tab") {
                changeOpen(false);
              }
            }}
          />
          {value && !disabled && (
            <button
              type="button"
              className="mysql-filter-select__clear"
              aria-label={`清空${label}`}
              title={`清空${label}`}
              onClick={() => choose("")}
              onMouseDown={(event) => event.preventDefault()}
            >
              <X />
            </button>
          )}
          <button
            type="button"
            className="mysql-filter-select__toggle"
            tabIndex={-1}
            aria-label={`展开${label}`}
            title={`展开${label}`}
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              changeOpen(!open);
              input.current?.focus();
            }}
          >
            <ChevronDown />
          </button>
        </div>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={6}
          className="mysql-filter-select__content"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            if (input.current?.parentElement?.contains(event.target as Node))
              event.preventDefault();
          }}
        >
          <div ref={list} id={id} role="listbox" aria-label={label}>
            {filtered.map((option, optionIndex) => (
              <button
                type="button"
                key={option}
                id={`${id}-${optionIndex}`}
                role="option"
                aria-selected={option === value}
                data-highlighted={optionIndex === active}
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setHighlighted(option)}
                onClick={() => choose(option)}
              >
                <span>{option}</span>
                {option === value && <Check aria-hidden="true" />}
              </button>
            ))}
            {!filtered.length && (
              <div className="mysql-console-select__empty" role="status">
                {empty}
              </div>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
