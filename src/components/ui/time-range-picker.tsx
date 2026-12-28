import { useState } from "react";
import { ChevronDown, Clock, Search } from "lucide-react";
import {
  localTime,
  presets,
  resolveTimeRange,
  type AbsoluteRange,
  type TimeRange,
} from "@/lib/time-range";
import { Button } from "./button";
import { Input, SearchInput } from "./input";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

const keys = Object.keys(presets) as (keyof typeof presets)[];
const timezone = new Intl.DateTimeFormat("en", { timeZoneName: "longOffset" });

function label(range: TimeRange) {
  return typeof range === "string"
    ? presets[range].label
    : `${localTime.format(range.from)} ~ ${localTime.format(range.until)}`;
}

export function TimeRangePicker({
  value,
  onChange,
}: {
  value: TimeRange;
  onChange: (value: TimeRange) => void;
}) {
  const [open, setOpen] = useState(false);
  const [recent, setRecent] = useState<AbsoluteRange[]>([]);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [keyword, setKeyword] = useState("");
  const from = new Date(start).getTime();
  const until = new Date(end).getTime() + 999;
  const matches = keys.filter((key) =>
    `${presets[key].label} ${key}`.includes(keyword.trim().toLowerCase()),
  );
  const zone = localTime.resolvedOptions().timeZone;
  const offset = timezone
    .formatToParts()
    .find((part) => part.type === "timeZoneName")
    ?.value.replace("GMT", "UTC");

  function toggle(next: boolean) {
    if (next) {
      const bounds = resolveTimeRange(value === "all" ? "1h" : value);
      setStart(localTime.format(bounds.from!).replace(" ", "T"));
      setEnd(localTime.format(bounds.until!).replace(" ", "T"));
      setKeyword("");
    }
    setOpen(next);
  }

  function apply(range: TimeRange) {
    if (typeof range !== "string") {
      setRecent((items) =>
        [
          range,
          ...items.filter(
            (item) => item.from !== range.from || item.until !== range.until,
          ),
        ].slice(0, 3),
      );
    }
    onChange(range);
    setOpen(false);
  }

  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-w-0 flex-1 basis-60 justify-start border border-[var(--input-border)] text-xs font-normal data-[state=open]:border-primary"
          aria-label="时间范围"
          title={label(value)}
        >
          <Clock className="size-3.5 text-muted-foreground" />
          <span className="flex-1 truncate text-left">{label(value)}</span>
          <ChevronDown
            className={`size-3.5 text-muted-foreground ${open ? "rotate-180" : ""}`}
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="选择时间范围"
        className="grid max-h-[var(--radix-popover-content-available-height)] w-[min(548px,calc(100vw-24px))] grid-cols-2 overflow-auto rounded-md border bg-[var(--popover-solid)] text-xs text-popover-foreground shadow-lg max-sm:grid-cols-1"
      >
        <section className="flex flex-col gap-3 border-r p-3 max-sm:border-r-0 max-sm:border-b">
          <h3 className="font-medium">绝对时间范围</h3>
          <label className="grid gap-1 text-muted-foreground">
            开始
            <Input
              type="datetime-local"
              step={1}
              aria-label="开始时间"
              className="h-8 text-foreground md:text-xs"
              value={start}
              onChange={(event) => setStart(event.target.value)}
            />
          </label>
          <label className="grid gap-1 text-muted-foreground">
            结束
            <Input
              type="datetime-local"
              step={1}
              aria-label="结束时间"
              className="h-8 text-foreground md:text-xs"
              value={end}
              onChange={(event) => setEnd(event.target.value)}
            />
          </label>
          <Button
            size="sm"
            className="self-start text-xs"
            disabled={!(from <= until)}
            onClick={() => apply({ from, until })}
          >
            应用时间范围
          </Button>
          {from > until && (
            <span role="alert" className="text-destructive">
              开始时间不能晚于结束时间
            </span>
          )}
          {!!recent.length && (
            <div className="mt-1 grid gap-1">
              <h3 className="mb-1 font-medium">最近使用的绝对范围</h3>
              {recent.map((item) => (
                <button
                  key={item.from + ":" + item.until}
                  type="button"
                  className="truncate text-left text-muted-foreground hover:text-primary"
                  title={label(item)}
                  onClick={() => apply(item)}
                >
                  {label(item)}
                </button>
              ))}
            </div>
          )}
        </section>
        <section className="flex min-w-0 flex-col gap-2 p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2 left-2 size-4 text-muted-foreground" />
            <SearchInput
              type="search"
              placeholder="搜索快速范围"
              aria-label="搜索快速范围"
              className="h-8 pl-8 md:text-xs"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
            />
          </div>
          <div className="h-80 overflow-auto max-sm:h-44">
            {matches.map((key) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant="ghost"
                className="w-full justify-start text-xs font-normal aria-pressed:bg-accent aria-pressed:text-primary"
                aria-pressed={value === key}
                onClick={() => apply(key)}
              >
                {presets[key].label}
              </Button>
            ))}
            {!matches.length && (
              <p className="p-2 text-muted-foreground">无匹配范围</p>
            )}
          </div>
        </section>
        <footer className="col-span-full flex items-center gap-2 border-t px-3 py-2.5 text-muted-foreground">
          本机时间 <span className="truncate font-medium">{zone}</span>
          <span className="ml-auto">{offset}</span>
        </footer>
      </PopoverContent>
    </Popover>
  );
}
