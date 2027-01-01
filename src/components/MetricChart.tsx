import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Info, Maximize, Maximize2, Minimize, Minimize2, Triangle } from "lucide-react";
import { Tooltip } from "radix-ui";
import { clock } from "@/lib/monitor";
import { Hint } from "./ui/hint";
import { ProgressBar } from "./ui/progress-bar";
import { AssistantIcon } from "./MonitorIcon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";

export function Metric({ label, value, percent }: { label: string; value: string; percent?: number }) {
  return (
    <div className="monitor-metric">
      <span>{label}</span>
      <strong>{value}</strong>
      {percent !== undefined && <ProgressBar label={label} percent={percent} />}
    </div>
  );
}

export interface MetricSeries {
  name: string;
  color: string;
  values: number[];
  /** Dashed strokes keep two same-colour curves apart (e.g. RX vs TX). */
  dashed?: boolean;
}

/** Dashed series repeat their colour so the swatch matches the curve. */
function swatch(item: MetricSeries) {
  return item.dashed
    ? `repeating-linear-gradient(90deg, var(${item.color}) 0 3px, transparent 3px 6px)`
    : `var(${item.color})`;
}

function TrendTooltip({ point, time, series, index, unit, focus }: {
  point: { x: number; y: number };
  time: string;
  series: MetricSeries[];
  index: number;
  unit: string;
  focus: string | null;
}) {
  const tip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = tip.current;
    if (!node) return;
    const position = (cursor: number, size: number, viewport: number) => {
      const gap = 12;
      const limit = viewport - size - gap;
      const offset = cursor + gap <= limit ? cursor + gap : cursor - size - gap;
      return Math.max(gap, Math.min(offset, limit));
    };
    node.style.left = `${position(point.x, node.offsetWidth, window.innerWidth)}px`;
    node.style.top = `${position(point.y, node.offsetHeight, window.innerHeight)}px`;
  }, [point, focus, index]);
  const rows = series.filter((s) => Number.isFinite(s.values[index]))
    .sort((a, b) => b.values[index] - a.values[index]);
  return createPortal(
    <div ref={tip} role="tooltip" className="metric-trend-tooltip">
      <div className="metric-trend-tooltip__header">
        <span>{time}</span>
        <span>{unit === "核" || unit === "MiB" ? "使用量" : "数值"}</span>
      </div>
      {rows.map((item) => (
        <div
          key={item.name}
          className="metric-trend-tooltip__row"
          data-focused={focus ? focus === item.name : undefined}
        >
          <i style={{ background: swatch(item) }} />
          <span className="min-w-0 truncate">{item.name}</span>
          <span>{Number(item.values[index].toPrecision(5))} {unit}</span>
        </div>
      ))}
    </div>,
    document.body,
  );
}

/**
 * Lightweight SVG line chart shaped after the Pixiu console metric panels:
 * bordered card, small title, smooth line with a fading area and a hover cursor.
 */
export function MetricChart({
  title,
  series,
  labels,
  timeline,
  unit = "",
  max,
  height = 112,
  note,
  onAnalyze,
  legend = false,
}: {
  title: string;
  series: MetricSeries[];
  labels: string[];
  timeline?: { times: number[]; start: number; end: number; gaps: number[] };
  unit?: string;
  max?: number;
  height?: number;
  note?: string;
  onAnalyze?: (range: "latest" | "minute" | "all") => void;
  legend?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  // Keeps area gradient ids unique across several cards on screen.
  const gradientId = useId();
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const [hidden, setHidden] = useState<string[]>([]);
  const [focus, setFocus] = useState<string | null>(null);
  const [legendStart, setLegendStart] = useState(0);
  const visible = useMemo(
    () => series.filter((item) => !hidden.includes(item.name)),
    [series, hidden],
  );
  const [expanded, setExpanded] = useState(false);
  const tracking = legend && point !== null;
  const clearHover = useCallback(() => {
    setPoint(null);
    setHover(null);
    setFocus(null);
  }, []);
  useEffect(() => {
    if (!tracking) return;
    window.addEventListener("scroll", clearHover, true);
    window.addEventListener("resize", clearHover);
    window.addEventListener("blur", clearHover);
    return () => {
      window.removeEventListener("scroll", clearHover, true);
      window.removeEventListener("resize", clearHover);
      window.removeEventListener("blur", clearHover);
    };
  }, [tracking, clearHover]);
  // Re-runs on expand/collapse: the plot node is rebuilt then, and the
  // observer must follow the new node or width sticks at 0 forever.
  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(entry.contentRect.width),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded]);

  // Escape closes the enlarged view as well.
  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setExpanded(false);
        clearHover();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded, clearHover]);

  const chartHeight = expanded ? 380 : height;
  const { pad, plotWidth, plotHeight, count, x, y, paths, ticks, axisLabels, tickLabel, timeAt } =
    useMemo(() => {
      const count = Math.max(
        ...series.map((item) => item.values.length),
        labels.length,
        0,
      );
      const ceiling =
        max ?? niceCeiling(Math.max(0, ...visible.flatMap((item) => item.values)) || 1);
      const ticks = Array.from({ length: 6 }, (_, i) => (ceiling / 5) * i);
      const tickLabel = (value: number) => {
        if (!legend || !unit) return formatTick(value);
        const digits = Math.max(unit === "核" ? 3 : 0, 1 - Math.floor(Math.log10(ceiling)));
        return `${digits > 6 ? formatTick(value) : Number(value.toPrecision(6)).toFixed(digits)} ${unit}`;
      };
      const pad = legend
        ? { top: 19, right: 6, bottom: 22, left: Math.max(...ticks.map((t) => tickLabel(t).length)) * 6 + 8 }
        : { top: 10, right: 10, bottom: 16, left: 20 };
      const plotWidth = Math.max(width - pad.left - pad.right, 10);
      const plotHeight = Math.max(chartHeight - pad.top - pad.bottom, 10);
      const span = timeline ? timeline.end - timeline.start : 0;
      const timeAt = (ratio: number) => (timeline?.start ?? 0) + ratio * span;
      const x = (index: number) => {
        const ratio = timeline ? (timeline.times[index] - timeline.start) / span
          : count > 1 ? index / (count - 1) : 0.5;
        return pad.left + ratio * plotWidth;
      };
      const y = (value: number) =>
        pad.top +
        plotHeight -
        (Math.min(value, ceiling) / ceiling) * plotHeight;
      const path = (values: number[], offset: number) => {
        const points = values.map(
          (value, index) => [x(index + offset), y(value)] as const,
        );
        if (!points.length) return "";
        if (points.length === 1) {
          const [px, py] = points[0];
          const radius = timeline ? 1 : 6;
          return `M ${px - radius} ${py} L ${px + radius} ${py}`;
        }
        if (timeline) return `M ${points.join(" L ")}`;
        let d = `M ${points[0][0]} ${points[0][1]}`;
        for (let i = 0; i < points.length - 1; i++) {
          const previous = points[i - 1] ?? points[i];
          const start = points[i];
          const end = points[i + 1];
          const next = points[i + 2] ?? end;
          const c1x = start[0] + (end[0] - previous[0]) / 6;
          const c1y = start[1] + (end[1] - previous[1]) / 6;
          const c2x = end[0] - (next[0] - start[0]) / 6;
          const c2y = end[1] - (next[1] - start[1]) / 6;
          d += ` C ${c1x} ${c1y} ${c2x} ${c2y} ${end[0]} ${end[1]}`;
        }
        return d;
      };
      // 断采区间不连线，面积也按连续采样段分别闭合。
      const starts = [0];
      if (timeline) {
        timeline.times.forEach((at, i) => {
          if (i && at - timeline.times[i - 1] > Math.max(timeline.gaps[i], timeline.gaps[i - 1])) starts.push(i);
        });
      }
      const base = pad.top + plotHeight;
      const paths = visible.map(({ values }) => {
        let line = "";
        let area = "";
        starts.forEach((start, i) => {
          const end = starts[i + 1] ?? values.length;
          const segment = path(values.slice(start, end), start);
          line += segment;
          if (end - start > 1)
            area += `${segment} L ${x(end - 1)} ${base} L ${x(start)} ${base} Z`;
        });
        return { line, area };
      });
      const divisions = legend
        ? [12, 10, 8, 6, 5, 4, 3, 2].find(
            (n) => (count - 1) % n === 0 && (n + 1) * 46 <= plotWidth,
          ) ?? 1
        : plotWidth < 160 ? 1 : plotWidth < 300 ? 2 : 4;
      const steps = timeline && count ? divisions : Math.min(divisions, count - 1);
      const axisLabels = Array.from({ length: steps + 1 }, (_, i) => {
        const ratio = steps ? i / steps : 0.5;
        const index = Math.round(ratio * (count - 1));
        return {
          position: timeline ? pad.left + ratio * plotWidth : x(index),
          label: timeline ? clock(timeAt(ratio)) : labels[index],
        };
      });
      return {
        pad,
        plotWidth,
        plotHeight,
        count,
        x,
        y,
        paths,
        ticks,
        tickLabel,
        axisLabels,
        timeAt,
      };
    }, [series, visible, labels, timeline, width, chartHeight, max, legend, unit]);
  const hovered = hover != null && hover < count ? hover : null;
  const area = !legend;
  const shortTimes = legend && new Set(labels.map((s) => s.slice(0, 5))).size === labels.length;
  const perPage = Math.max(1, Math.floor((width - 62) / 200));
  const pages = Math.ceil(series.length / perPage);
  const page = Math.min(Math.floor(legendStart / perPage), Math.max(0, pages - 1));
  const start = page * perPage;
  const ExpandIcon = legend ? (expanded ? Minimize : Maximize) : (expanded ? Minimize2 : Maximize2);
  const expandLabel = expanded ? "还原图表" : "放大图表";
  const expandButton = (
    <button
      type="button"
      className="metric-card__expand"
      aria-label={expandLabel}
      title={legend ? undefined : expandLabel}
      onClick={() => {
        clearHover();
        setExpanded((value) => !value);
      }}
    >
      <ExpandIcon />
    </button>
  );
  const card = (
    <div className={`metric-card${expanded ? " metric-card--expanded" : ""}${legend ? " metric-card--trend" : ""}`}>
      <div className="metric-card__header">
        <span className="metric-card__title" title={title}>{title}</span>
        {legend && note ? (
          <Hint text={note}>
            <span className="metric-card__info" aria-label={note} role="img" tabIndex={0}>
              <Info size={14} />
            </span>
          </Hint>
        ) : note ? <span className="metric-card__note">{note}</span> : null}
        {onAnalyze && labels.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="monitor-analyze" title="AI 分析" aria-label={`AI 分析${title}`}>
                <AssistantIcon />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {([["latest", "最新采样"], ["minute", "最近 1 分钟"], ["all", "当前图表"]] as const).map(([range, label]) => (
                <DropdownMenuItem key={range} onSelect={() => {
                  setExpanded(false);
                  onAnalyze(range);
                }}>
                  {label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {legend ? <Hint text={expandLabel}>{expandButton}</Hint> : expandButton}
      </div>
      <div
        className="metric-card__plot"
        ref={box}
        style={{ height: chartHeight }}
        onMouseLeave={clearHover}
        onMouseMove={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          const ratio = (event.clientX - bounds.left - pad.left) / plotWidth;
          if (legend) {
            const dy = event.clientY - bounds.top - pad.top;
            if (ratio < 0 || ratio > 1 || dy < 0 || dy > plotHeight) {
              clearHover();
              return;
            }
            setPoint({ x: event.clientX, y: event.clientY });
            setFocus((event.target as Element).getAttribute("data-series"));
          }
          if (timeline && count) {
            const at = timeAt(Math.max(0, Math.min(1, ratio)));
            const times = timeline.times;
            const nearest = times.reduce((best, t, i) =>
              Math.abs(t - at) < Math.abs(times[best] - at) ? i : best, 0);
            setHover(at < times[0] || Math.abs(times[nearest] - at) > timeline.gaps[nearest] / 2 ? null : nearest);
            return;
          }
          const index = Math.round(ratio * (count - 1));
          setHover(count <= 1 ? 0 : Math.min(Math.max(index, 0), count - 1));
        }}
      >
        {width > 0 ? (
          <svg className="overflow-visible" width={width} height={chartHeight} aria-hidden="true">
            <defs>
              {area && visible.map((item, position) => (
                <linearGradient
                  key={item.name}
                  id={`${gradientId}-${position}`}
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="1"
                >
                  <stop offset="0%" stopColor={`var(${item.color})`} stopOpacity="0.2" />
                  <stop offset="100%" stopColor={`var(${item.color})`} stopOpacity="0.02" />
                </linearGradient>
              ))}
            </defs>
            {ticks.map((tick) => (
              <g key={tick}>
                <line
                  className="metric-card__grid"
                  x1={pad.left}
                  x2={pad.left + plotWidth}
                  y1={y(tick)}
                  y2={y(tick)}
                />
                <text className="metric-card__axis" x={pad.left - (legend ? 7 : 3)} y={y(tick)} dominantBaseline="central" textAnchor="end">
                  {tickLabel(tick)}
                </text>
              </g>
            ))}
            <line
              className="metric-card__axis-line"
              x1={pad.left}
              x2={pad.left + plotWidth}
              y1={pad.top + plotHeight}
              y2={pad.top + plotHeight}
            />
            {!legend && (
              <line
                className="metric-card__axis-line"
                x1={pad.left}
                x2={pad.left}
                y1={pad.top}
                y2={pad.top + plotHeight}
              />
            )}
            {visible.map((item, position) => (
              <g key={item.name} opacity={focus && focus !== item.name ? 0.25 : 1}>
                {area && <path
                  className="metric-card__area"
                  style={{ fill: `url(#${gradientId}-${position})` }}
                  d={paths[position].area}
                />}
                <path
                  className="metric-card__line"
                  style={{ stroke: `var(${item.color})`, strokeWidth: focus === item.name ? 2 : undefined }}
                  strokeDasharray={item.dashed ? "3 3" : undefined}
                  d={paths[position].line}
                />
                {hovered != null && item.values[hovered] != null ? (
                  <circle
                    cx={x(hovered)}
                    cy={y(item.values[hovered])}
                    r={2.6}
                    style={{ fill: `var(${item.color})` }}
                  />
                ) : null}
              </g>
            ))}
            {hovered != null ? (
              <line
                className="metric-card__cursor"
                x1={x(hovered)}
                x2={x(hovered)}
                y1={pad.top}
                y2={pad.top + plotHeight}
              />
            ) : null}
            {legend && visible.map((item, position) => (
              <path
                key={item.name}
                data-series={item.name}
                d={paths[position].line}
                stroke="transparent"
                strokeWidth={9}
                fill="none"
              />
            ))}
            {axisLabels.map(({ position, label }, index) => (
              <text
                key={index}
                className="metric-card__axis"
                x={position}
                y={chartHeight - 4}
                textAnchor={axisLabels.length === 1 ? "middle" : index === 0 ? "start" : index === axisLabels.length - 1 ? "end" : "middle"}
              >
                {shortTimes ? label?.slice(0, 5) : label}
              </text>
            ))}
          </svg>
        ) : null}
        {count === 0 ? <p className="metric-card__empty">暂无数据</p> : null}
        {hovered != null && point && (
          <TrendTooltip
            point={point}
            index={hovered}
            time={labels[hovered]}
            series={visible}
            unit={unit}
            focus={focus}
          />
        )}
        {!legend && hovered != null ? (
          <div
            className="metric-card__tooltip"
            style={{
              left: Math.min(Math.max(x(hovered) + 8, 8), Math.max(width - 120, 8)),
            }}
          >
            <span className="metric-card__tooltip-time">{labels[hovered] ?? ""}</span>
            {visible.map((item) => (
              <span key={item.name} className="metric-card__tooltip-row">
                <i style={{ background: swatch(item) }} />
                <span className="truncate">{item.name}</span>
                <b>{`${formatValue(item.values[hovered] ?? 0)}${unit}`}</b>
              </span>
            ))}
          </div>
        ) : null}
      </div>
      {legend && (
        <div className="metric-card__legends">
          {series.slice(start, start + perPage).map((item) => {
            const show = !hidden.includes(item.name);
            return (
              <Hint text={item.name} key={item.name}>
                <button
                  type="button"
                  className="metric-card__legend"
                  aria-pressed={show}
                  onMouseEnter={() => setFocus(show ? item.name : null)}
                  onMouseLeave={() => setFocus(null)}
                  onClick={() => {
                    setFocus(null);
                    setHidden(show
                      ? visible.length === 1 ? [] : [...hidden, item.name]
                      : hidden.filter((name) => name !== item.name));
                  }}
                >
                  <i aria-hidden style={{ color: `var(${item.color})` }} />
                  <span className="min-w-0 flex-1 truncate text-left">{item.name}</span>
                </button>
              </Hint>
            );
          })}
          {pages > 1 && (
            <div className="metric-card__pages">
              <Hint text="上一页图例">
                <button type="button" aria-label="上一页图例" disabled={!page}
                  onClick={() => setLegendStart(start - perPage)}>
                  <Triangle className="-rotate-90" />
                </button>
              </Hint>
              <span>{page + 1}/{pages}</span>
              <Hint text="下一页图例">
                <button type="button" aria-label="下一页图例" disabled={page + 1 >= pages}
                  onClick={() => setLegendStart(start + perPage)}>
                  <Triangle className="rotate-90" />
                </button>
              </Hint>
            </div>
          )}
        </div>
      )}
    </div>
  );
  const panel = legend
    ? <Tooltip.Provider delayDuration={180} disableHoverableContent>{card}</Tooltip.Provider>
    : card;
  if (!expanded) return panel;
  return createPortal(
    <>
      <div className="metric-card-backdrop" onClick={() => setExpanded(false)} />
      {panel}
    </>,
    document.body,
  );
}

function niceCeiling(value: number) {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (value <= magnitude * step) return magnitude * step;
  }
  return magnitude * 10;
}
function formatTick(value: number) {
  if (value >= 1e9) return `${value / 1e9}G`;
  if (value >= 1e6) return `${value / 1e6}M`;
  if (value >= 1e3) return `${value / 1e3}k`;
  if (value > 0 && value < 0.001) return value.toExponential(0);
  return String(Number(value.toPrecision(3)));
}
function formatValue(value: number) {
  if (!Number.isFinite(value)) return "0";
  return Math.abs(value) >= 100 ? value.toFixed(0) : value.toFixed(1);
}
