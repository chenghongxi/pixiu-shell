import type { AgentResult } from "@/lib/ai-agent";
import { memo } from "react";
import { ChevronRight, TriangleAlert } from "lucide-react";
import { Metric, MetricChart } from "./MetricChart";
import {
  relationViews,
  serviceViews,
  trendChart,
  type SampleView,
} from "@/lib/ai-service-samples";

function SampleTime({ at }: { at: number }) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  return (
    <time
      dateTime={date.toISOString()}
      title={date.toLocaleString("zh-CN", { timeZoneName: "short" })}
      className="text-xs tabular-nums text-muted-foreground"
    >
      {date.toLocaleTimeString("zh-CN", { hour12: false })}
    </time>
  );
}

function EventTime({ value }: { value: string }) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return <>{value || "时间未知"}</>;
  return (
    <time
      dateTime={date.toISOString()}
      title={date.toLocaleString("zh-CN", { timeZoneName: "short" })}
    >
      <span className="block text-muted-foreground">
        {date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })}
      </span>
      {date.toLocaleTimeString("zh-CN", { hour12: false })}
    </time>
  );
}

const eventReasons = new Map([
  ["FailedGetResourceMetric", "获取资源指标失败"],
  ["FailedComputeMetricsReplicas", "计算副本数失败"],
  ["FinalizerUpdateFailed", "更新终结器失败"],
  ["InternalError", "内部错误"],
  ["FailedScheduling", "调度失败"],
  ["FailedMount", "挂载失败"],
  ["BackOff", "等待重试"],
  ["Unhealthy", "健康检查失败"],
]);

export function SampleTable({
  title,
  columns,
  rows,
  dated,
  cellTitle,
}: Pick<SampleView, "title" | "columns" | "rows" | "dated"> & {
  cellTitle?: (row: number, column: number) => string | undefined;
}) {
  const headers = dated
    ? [`${columns[0]} · ${columns[1]}`, columns[2]]
    : columns;
  return (
    <div
      className="data-table-wrap ai-markdown-table max-h-64 overflow-auto"
      role="region"
      aria-label={title}
      tabIndex={0}
    >
      <table className="data-table mysql-table">
        <thead>
          <tr>
            {headers.map((name) => (
              <th key={name} scope="col">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {dated ? (
                <>
                  <td className="whitespace-pre-line wrap-anywhere">
                    <strong title={row[1]}>
                      {eventReasons.get(row[1]) ?? row[1]}
                    </strong>
                    <span className="block text-muted-foreground">
                      {row[0]}
                    </span>
                  </td>
                  <td className="w-px whitespace-nowrap">
                    <EventTime value={row[2]} />
                  </td>
                </>
              ) : (
                row.map((value, j) => (
                  <td
                    key={columns[j]}
                    title={j === 0 ? value : cellTitle?.(i, j)}
                    className="whitespace-pre-line wrap-anywhere"
                  >
                    {value || "—"}
                  </td>
                ))
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const AiTrends = memo(function AiTrends({
  services,
}: Pick<AgentResult, "services">) {
  return services?.map((sample, i) => {
    const chart = trendChart(sample);
    if (!chart) return null;
    return (
      <div key={`${sample.at}-${i}`} className="w-full min-w-0">
        <MetricChart {...chart} height={174} legend />
      </div>
    );
  });
});

function AiServiceResults({ result }: { result: AgentResult }) {
  if (!result?.services?.length) return null;
  return (
    <div
      className="grid w-full min-w-0 divide-y divide-border text-xs"
      aria-label="服务采样"
    >
      {result.services.flatMap((sample, i) =>
        serviceViews(sample).map((view) => {
          const { title, summary, attention, note, rows } = view;
          const header = (
            <>
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-medium">{title}</span>
                <span
                  className={
                    attention
                      ? "inline-flex items-center gap-1 text-destructive"
                      : "text-muted-foreground"
                  }
                >
                  {attention && <TriangleAlert className="size-3.5" />}
                  {summary}
                </span>
              </span>
              <span className="ml-auto shrink-0">
                <SampleTime at={sample.at} />
              </span>
            </>
          );
          const caption = [sample.source, note].filter(Boolean).join(" · ");
          return (
            <section
              className="min-w-0 py-1.5"
              key={`${sample.at}-${i}-${title}`}
            >
              {rows.length ? (
                <details
                  className="group/sample"
                  open={sample.tool !== "k8s_services"}
                >
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 hover:text-primary">
                    <ChevronRight className="size-3.5 shrink-0 group-open/sample:rotate-90" />
                    {header}
                  </summary>
                  <SampleTable {...view} />
                </details>
              ) : (
                <div className="flex items-center gap-1.5 pl-5">{header}</div>
              )}
              {caption && (
                <div className="mt-0.5 pl-5 wrap-anywhere text-muted-foreground">
                  {caption}
                </div>
              )}
            </section>
          );
        }),
      )}
    </div>
  );
}

function HostSamples({ result }: { result: AgentResult }) {
  if (!result.tables?.length) {
    const times = [
      ...new Set(
        result.references?.map((ref) => Math.floor(ref.at / 1000) * 1000),
      ),
    ];
    if (!times.length || !result.meters.length) return null;
    return (
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        采样 <SampleTime at={Math.min(...times)} />
        {times.length > 1 && (
          <>
            至 <SampleTime at={Math.max(...times)} />
          </>
        )}
      </div>
    );
  }
  return result.tables.map(({ at, title, columns, rows }, index) => (
    <section className="min-w-0 w-full text-xs" key={`${title}-${at}-${index}`}>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-medium">{title}</span>
        <SampleTime at={at} />
      </div>
      <SampleTable title={title} columns={columns} rows={rows} />
    </section>
  ));
}

export function AiSampleTables({ result }: { result: AgentResult }) {
  return (
    <>
      <HostSamples result={result} />
      {relationViews(result.relations ?? []).map((view, i) => (
        <details key={`${view.title}-${i}`} className="min-w-0 py-1.5 text-xs">
          <summary className="cursor-pointer hover:text-primary">
            {view.title} · {view.summary}
          </summary>
          {view.note && (
            <div className="wrap-anywhere text-muted-foreground">
              {view.note}
            </div>
          )}
          <SampleTable {...view} />
        </details>
      ))}
      {!!result.meters.length && (
        <div className="monitor-summary w-full" aria-label="本次采样">
          {result.meters.map(({ label, percent }) => (
            <Metric
              key={label}
              label={label}
              value={`${percent}%`}
              percent={percent}
            />
          ))}
        </div>
      )}
      <AiServiceResults result={result} />
    </>
  );
}
