import { RotateCw } from "lucide-react";
import type { AgentResult } from "@/lib/ai-agent";
import {
  comparisonRow,
  type CheckReport,
  type CheckRequest,
  type Comparison,
  type MonitorCheck,
} from "@/lib/metric-comparison";
import { Button } from "./ui/button";
import { SampleTable } from "./AiSampleTables";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

function ComparisonTable({
  rows,
  title,
}: {
  rows: Comparison[];
  title: string;
}) {
  return (
    <SampleTable
      title={title}
      columns={["指标", "原采样", "复查", "变化"]}
      rows={rows.map(comparisonRow)}
      cellTitle={(i, j) => {
        const { before, after, delta } = rows[i];
        const metric = j === 1 ? before : after;
        if (j === 3)
          return delta != null
            ? `${Number(delta.toPrecision(12))} ${before?.unit === "%" ? "个百分点" : before?.unit}`
            : undefined;
        return metric && `${metric.value} ${metric.unit}`;
      }}
    />
  );
}

function Samples({ report }: { report: CheckReport }) {
  const { before, after, changed, unchanged, notes } = report;
  if (changed.length || unchanged.length) {
    return (
      <div className="ai-check-comparison my-1 min-w-0 space-y-1 text-xs">
        <div className="whitespace-pre-line text-muted-foreground">
          {notes.join("\n")}
        </div>
        <ComparisonTable
          title="复查指标"
          rows={changed.length ? changed : unchanged}
        />
        {!!changed.length && unchanged.length > 0 && (
          <details>
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
              其余 {unchanged.length} 项未变
            </summary>
            <ComparisonTable title="未变化指标" rows={unchanged} />
          </details>
        )}
      </div>
    );
  }
  return (
    <div className="my-1 divide-y overflow-hidden rounded-md border text-xs">
      {[before, after].map(({ at, text }, index) => (
        <div key={index} className="min-w-0 p-2">
          <div className="mb-1 text-muted-foreground">
            {index ? "复查" : "原采样"} ·{" "}
            {new Date(at).toLocaleString("zh-CN", { hour12: false })}
          </div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono">
            {text}
          </pre>
        </div>
      ))}
    </div>
  );
}

export function CheckResults({
  result,
  monitor = result?.monitor,
  source = result?.source,
  disabled,
  onRepeat,
}: {
  result?: AgentResult;
  monitor?: MonitorCheck;
  source?: string;
  disabled: boolean;
  onRepeat?: (request: CheckRequest) => void;
}) {
  const checks =
    result?.evidence.flatMap((sample) =>
      sample.check && sample.status === "complete"
        ? [{ sample, check: sample.check }]
        : [],
    ) ?? [];
  if (!result?.report && !monitor && !checks.length) return null;
  return (
    <>
      {result?.report && <Samples report={result.report} />}
      {source && onRepeat && (
        <div className="flex gap-1 text-muted-foreground">
          {monitor && (
            <Button
              variant="ghost"
              size="xs"
              disabled={disabled}
              onClick={() => onRepeat({ kind: "monitor", source, ...monitor })}
            >
              <RotateCw />
              复查监控
            </Button>
          )}
          {checks.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="xs" disabled={disabled}>
                  <RotateCw />
                  复查指标
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-60 max-w-72">
                {checks.map(({ sample, check }) => (
                  <DropdownMenuItem
                    key={sample.id}
                    onSelect={() =>
                      onRepeat({
                        kind: "tool",
                        source,
                        before: sample,
                        label: check.label,
                        check,
                      })
                    }
                  >
                    <span className="truncate">
                      {sample.id} · {check.label}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      )}
    </>
  );
}
