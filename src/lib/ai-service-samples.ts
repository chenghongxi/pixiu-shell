import catalog from "./mcp-builtins.json";

type Group = {
  state?: string;
  up?: string;
  job?: string;
  count: number;
  dimension?: string;
};
type Report = Record<string, number | string | boolean | Group[]>;

type Ranking = { source: string; metric: string; at: number; from?: number | null };
export type Relation =
  | {
      kind: "alignment";
      a: string;
      b: string;
      source: string;
      toleranceSeconds: number;
      rows: {
        object: string;
        peakAt: number;
        peak: number;
        value: number | null;
        deltaSeconds: number | null;
        windowA?: [number, number];
        windowB?: [number, number];
        sameWindow?: boolean;
      }[];
    }
  | { kind: "ownership"; chain: string[] }
  | {
      kind: "timeline";
      events: { eventAt: string; object: string; detail: string; source: string }[];
      partial: boolean;
    }
  | {
      kind: "cohort";
      a: Ranking;
      b: Ranking;
      matched: [string, number, string][];
      missing: string[];
    }
  | {
      kind: "comparison";
      a: Ranking;
      b: Ranking;
      shared: (string | [string, number, number])[];
      onlyA: string[];
      onlyB: string[];
      ranks: boolean;
    };

export interface ServiceSample {
  tool: string;
  scope?: string;
  origin?: string;
  historical?: boolean;
  title?: string;
  columns?: string[];
  at: number;
  source?: string;
  dimension?: string;
  metric?: string;
  series?: Record<string, [number, number][]>;
  step?: number;
  ascending?: boolean;
  sampled?: number;
  issues?: number;
  completed?: number;
  truncated?: boolean;
  morePages?: boolean;
  rows?: string[][];
  restarts?: string[][];
  restartedContainers?: number;
  restartTotal?: number;
  report?: Report;
  missing?: string[];
}

export type ChartSelection = Pick<ServiceSample, "tool" | "scope" | "origin" | "at"> & {
  names: string[];
};

export function selectChart(samples: ServiceSample[], selection: ChartSelection) {
  const matches = samples.filter((sample) =>
    !sample.historical && sample.at === selection.at &&
    sample.origin === selection.origin && sample.scope === selection.scope &&
    sample.tool === selection.tool,
  );
  const sample = matches[0];
  if (matches.length !== 1 || !sample?.series || !trendChart(sample)) return;
  const rows = sample.rows?.filter(([name]) => selection.names.includes(name));
  if (!rows?.length || rows.length !== selection.names.length ||
      !rows.every(([name]) => Object.hasOwn(sample.series!, name))) return;
  return {
    ...sample,
    historical: true,
    rows,
    series: Object.fromEntries(rows.map(([name]) => [name, sample.series![name]])),
  };
}

export function relationViews(relations: Relation[]): SampleView[] {
  const owners: string[][] = [];
  const views: SampleView[] = [];
  const time = (at: number) =>
    new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
  const label = ({ source, metric, at, from }: Ranking) =>
    `${metric} · ${source} · ${from == null ? time(at) : `分次采集 ${time(from)} 至 ${time(at)}`}`;
  for (const item of relations) {
    if (item.kind === "alignment") {
      const number = (n: number) => String(Number(n.toPrecision(5)));
      const range = ([start, end]: [number, number]) => {
        const from = new Date(start * 1000);
        const to = new Date(end * 1000);
        const last = from.toDateString() === to.toDateString()
          ? time(end * 1000) : to.toLocaleString("zh-CN", { hour12: false });
        return `${from.toLocaleString("zh-CN", { hour12: false })} 至 ${last}`;
      };
      const windows = new Set<string>();
      for (const { windowA, windowB, sameWindow } of item.rows) {
        if (!windowA || !windowB) continue;
        windows.add(sameWindow !== false && windowA.every((v, i) => v === windowB[i])
          ? `采样窗口：${range(windowA)}。`
          : `采样窗口不同：${item.a} ${range(windowA)}；${item.b} ${range(windowB)}。`);
      }
      views.push({
        title: "峰值时刻对照",
        summary: item.source,
        columns: ["对象", `${item.a} 峰值`, "时间", item.b, "偏差"],
        rows: item.rows.map((row) => [
          row.object,
          number(row.peak),
          new Date(row.peakAt * 1000).toLocaleString("zh-CN", { hour12: false }),
          row.value == null ? "未匹配" : number(row.value),
          row.deltaSeconds == null ? "—" : `${row.deltaSeconds > 0 ? "+" : ""}${row.deltaSeconds} 秒`,
        ]),
        note: `${[...windows].join("")}按同一来源和完整对象名匹配最近采样，允许偏差 ${item.toleranceSeconds} 秒。`,
      });
      continue;
    }
    if (item.kind === "timeline") {
      views.push({
        title: "事件时间线",
        summary: `${item.partial ? "最近 " : ""}${item.events.length} 条`,
        columns: ["发生时间", "对象", "事件", "来源"],
        rows: item.events.map(({ eventAt, object, detail, source }) => [
          new Date(eventAt).toLocaleString("zh-CN", { hour12: false }), object, detail, source,
        ]),
      });
      continue;
    }
    if (item.kind === "cohort") {
      views.push({
        title: "原对象对比",
        summary: `同名 ${item.matched.length} 项，缺失 ${item.missing.length} 项`,
        columns: ["对象", "原序号", item.b.metric],
        rows: [
          ...item.matched.map((row) => row.map(String)),
          ...item.missing.map((name) => [name, "—", "未匹配"]),
        ],
        note: `原样本：${label(item.a)}；本次：${label(item.b)}`,
      });
      continue;
    }
    if (item.kind === "ownership") {
      const [id, kind, owner, parentKind, parent] = item.chain;
      owners.push([id, `${kind} · ${owner}`, `${parentKind} · ${parent}`]);
      continue;
    }
    const { a, b, shared, onlyA, onlyB, ranks } = item;
    const rows = shared.map((v) =>
      typeof v === "string" ? [v, "两榜都有"] : v.map(String),
    );
    for (const name of onlyA)
      rows.push(ranks ? [name, "在榜", "未上榜"] : [name, "仅 A"]);
    for (const name of onlyB)
      rows.push(ranks ? [name, "未上榜", "在榜"] : [name, "仅 B"]);
    views.push({
      title: ranks ? "名次变化" : "榜单对比",
      summary: `同名 ${shared.length} 项`,
      columns: ranks ? ["对象", "A 名次", "B 名次"] : ["对象", "所在榜单"],
      rows,
      note: `A：${label(a)}；B：${label(b)}`,
    });
  }
  if (owners.length)
    views.push({
      title: "资源归属",
      summary: `${owners.length} 项`,
      columns: ["对象", "控制器", "上级控制器"],
      rows: owners,
    });
  return views;
}

const aggregates = new Map([
  ["avg", "平均值"], ["max", "最大值"], ["min", "最小值"],
  ["sum", "总和"], ["count", "序列数"],
]);
const metricNames = new Map([
  ["scrape_duration_seconds", "抓取耗时"],
  ["scrape_samples_scraped", "抓取样本数"],
  ["scrape_samples_post_metric_relabeling", "重标记后样本数"],
  ["scrape_series_added", "新增时间序列数"],
  ["up", "抓取状态"],
]);
const dimensions = new Map([
  ["alertname", "告警名"], ["severity", "级别"], ["namespace", "命名空间"],
  ["job", "任务"], ["cluster", "集群"], ["service", "服务"], ["node", "节点"],
  ["container", "容器"], ["pod", "Pod"], ["device", "设备"], ["resource", "资源"],
  ["phase", "阶段"], ["status", "状态"], ["state", "状态"], ["reason", "原因"],
  ["condition", "条件"], ["type", "类型"], ["code", "状态码"], ["mode", "模式"],
  ["method", "方法"],
]);

// 两个 Prometheus 工具分别返回简写和带括号的查询标题，历史记录也沿用这两种格式。
function metricDisplay(sample: ServiceSample) {
  const raw = sample.metric ?? sample.title ?? "趋势";
  const fallback = { title: raw, unit: "", legend: "汇总" };
  if (sample.tool !== "prometheus_metrics" && sample.tool !== "prometheus_query")
    return fallback;
  const text = raw.replace(/^Prometheus · /, "");
  const range = text.match(/^(\d+)([mh]) 趋势 · /);
  const duration = range ? `${range[1]} ${range[2] === "h" ? "小时" : "分钟"}` : "";
  const expression = text.slice(range?.[0].length ?? 0).replace(/^即时 · /, "");
  const match = expression.match(/^(\w+)(?: by \((\w+)\))? (.+)$/);
  const legend = match && aggregates.get(match[1]);
  if (!match || !legend) return fallback;
  const [, op, group, body] = match;
  const metric = body.startsWith("(") && body.endsWith(")") ? body.slice(1, -1) : body;
  const [, key, filters] = metric.match(/^([\w:]+)(\{.*\})?$/) ?? ["", metric];
  const name = metricNames.get(key) ?? key;
  const label = legend.endsWith("值") && metricNames.has(key)
    ? `${legend.slice(0, -1)}${name}` : `${name} · ${legend}`;
  const title = [
    label,
    duration && (sample.historical ? duration : `近 ${duration}`),
    group && `按${dimensions.get(group) ?? group}分组`,
    filters,
  ].filter(Boolean).join(" · ");
  return { title, legend, unit: op !== "count" && key.endsWith("_seconds") ? "秒" : "" };
}

function isSummary(sample: ServiceSample) {
  return sample.dimension === "汇总" ||
    (sample.tool === "prometheus_query" && sample.columns?.[0] === "范围");
}

export function trendChart(sample: ServiceSample) {
  if (!sample.series || !sample.step || sample.truncated) return;
  const entries = Object.entries(sample.series);
  const rank = new Map(sample.rows?.map(([name], i) => [name, i]));
  entries.sort(([a], [b]) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
  const axis = entries[0]?.[1];
  if (!axis || axis.length < 2 || entries.length > 5) return;
  const colors = ["--trend-blue", "--trend-green", "--trend-amber", "--trend-purple", "--trend-rose"];
  for (const [, points] of entries) {
    if (
      points.length !== axis.length ||
      points.some(
        ([t, n], i) =>
          t !== axis[i][0] ||
          t !== axis[0][0] + i * sample.step! ||
          !Number.isFinite(n) ||
          n < 0,
      )
    )
      return;
  }
  const metric = sample.metric ?? sample.title ?? "趋势";
  const cpu = metric.endsWith("CPU (m)");
  const memory = metric.endsWith("内存 (MiB)");
  const display = metricDisplay(sample);
  const name = cpu ? "CPU" : memory ? "内存" : display.title;
  const order = sample.ascending ? "最低" : "最高";
  const ranked = !sample.historical && sample.dimension && sample.dimension !== "汇总";
  return {
    title: sample.historical ? `历史采样 · ${name}` : ranked ? `${order} ${entries.length} ${name}` : name,
    note: [sample.historical && new Date(sample.at).toLocaleString("zh-CN"), sample.dimension, metric, ranked && "按末值排名", sample.tool === "prometheus_query" && rank.size > entries.length && `仅展示前 ${entries.length} 组趋势`, sample.source]
      .filter(Boolean)
      .join(" · "),
    unit: cpu ? "核" : memory ? "MiB" : display.unit,
    labels: axis.map(([time]) =>
      new Date(time * 1000).toLocaleTimeString("zh-CN", { hour12: false }),
    ),
    series: entries.map(([name, points], i) => ({
      name: isSummary(sample) && entries.length === 1 ? display.legend : name,
      values: points.map(([, n]) => (cpu ? n / 1000 : n)),
      color: entries.length === 1 ? "--primary" : colors[i],
    })),
  };
}

export interface SampleView {
  title: string;
  summary: string;
  columns: string[];
  rows: string[][];
  note?: string;
  attention?: boolean;
  dated?: boolean;
}

const statistics = new Map<
  string,
  { title: string; fields: Record<string, string> }
>();
for (const provider of catalog) {
  for (const [name, operation] of Object.entries(provider.tools)) {
    if ("fields" in operation) {
      statistics.set(name, {
        title: `${provider.name} · ${operation.label}`,
        fields: operation.fields,
      });
    }
  }
}

function metricValue(key: string, value: Report[string]) {
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value !== "number") return String(value);
  if (key === "residentMiB") return `${value.toLocaleString("zh-CN")} MiB`;
  if (key === "maxReplayLagMs") return `${value.toLocaleString("zh-CN")} ms`;
  if (key === "Uptime") return `${value.toLocaleString("zh-CN")} 秒`;
  if (key === "maxmemory" && value === 0) return "未限制";
  if (key === "maxmemory" || key.startsWith("used_memory")) {
    const i = Math.min(4, Math.floor(Math.log2(Math.max(1, value)) / 10));
    return `${+(value / 1024 ** i).toFixed(2)} ${["B", "KiB", "MiB", "GiB", "TiB"][i]}`;
  }
  return value.toLocaleString("zh-CN");
}

export function serviceViews(sample: ServiceSample): SampleView[] {
  const { tool, sampled = 0, issues = 0, rows = [], report = {} } = sample;
  const note = sample.morePages
    ? "仅统计已返回的页面"
    : sample.truncated
      ? "仅展示部分明细"
      : undefined;
  if (sample.title && sample.columns) {
    const display = metricDisplay(sample);
    return [
      {
        title: sample.tool === "prometheus_query" ? display.title : sample.title,
        summary: `${rows.length} 项`,
        columns: sample.tool === "prometheus_query"
          ? sample.columns.map((column) => column === "采样值" && display.unit
              ? `采样值（${display.unit}）` : dimensions.get(column) ?? column)
          : sample.columns,
        rows,
        note,
      },
    ];
  }
  if (sample.metric) {
    const dimension = sample.dimension ?? "对象";
    const { title, unit, legend } = metricDisplay(sample);
    const column = sample.series ? "末次采样" : unit ? "采样值" : title;
    return [
      {
        title,
        summary: rows.length
          ? `${dimension} · ${rows.length} 项 · ${sample.ascending ? "升序" : "降序"}`
          : `${dimension} · 未返回样本`,
        columns: [dimension, unit ? `${column}（${unit}）` : column],
        rows: isSummary(sample) && rows.length === 1 && rows[0][0] === "total"
          ? [[legend, ...rows[0].slice(1)]] : rows,
        note:
          sample.truncated && rows.length
            ? "数据不完整，仅展示已采集的结果"
            : undefined,
      },
    ];
  }
  if (tool === "k8s_nodes" || tool === "k8s_pods") {
    const pods = tool === "k8s_pods";
    const views: SampleView[] = [
      {
        title: pods ? "Pod" : "节点",
        summary: `${sampled} 个 · ${issues} 异常${sample.completed ? ` · ${sample.completed} 已完成` : ""}`,
        columns: pods
          ? ["Pod", "状态", "等待原因"]
          : ["节点", "状态", "异常条件"],
        rows,
        attention: issues > 0,
        note: sample.morePages || issues > rows.length ? note : undefined,
      },
    ];
    if (pods && sample.restartedContainers)
      views.push({
        title: "历史重启",
        summary: `${sample.restartedContainers} 个容器${sample.restartTotal == null ? "" : ` · 累计 ${sample.restartTotal} 次`}`,
        columns: ["Pod / 容器", "次数及上次退出", "退出时间"],
        rows: sample.restarts ?? [],
        dated: true,
        note:
          sample.morePages ||
          sample.restartedContainers > (sample.restarts?.length ?? 0)
            ? note
            : undefined,
      });
    return views;
  }
  if (tool === "k8s_warnings")
    return [
      {
        title: "Warning 事件",
        summary: `${issues} 条`,
        columns: ["对象", "原因", "发生时间"],
        rows,
        attention: issues > 0,
        dated: true,
        note:
          issues > rows.length
            ? `仅展示最近 ${rows.length} 条${sample.morePages ? "（当前页）" : ""}`
            : note,
      },
    ];
  if (tool === "k8s_services")
    return [
      {
        title: "集群服务",
        summary: `${sampled} 个`,
        rows,
        columns: ["命名空间 / 服务", "端口"],
        note,
      },
    ];
  if (tool === "grafana_dashboards")
    return [
      {
        title: "Grafana 仪表盘",
        summary: `采样 ${sampled} 个`,
        rows: [],
        columns: [],
        note,
      },
    ];
  if (tool === "prometheus_alerts" || tool === "prometheus_targets") {
    const groups = Array.isArray(report.groups) ? report.groups : [];
    const alerts = tool === "prometheus_alerts";
    const dimension = typeof report.groupBy === "string" ? dimensions.get(report.groupBy) : undefined;
    const count = (key: string) =>
      groups.reduce(
        (n, g) => n + ((alerts ? g.state : g.up) === key ? g.count : 0),
        0,
      );
    const problemState = alerts ? "firing" : "0";
    const problems = count(problemState);
    const priority = (group: Group) =>
      Number((alerts ? group.state : group.up) === problemState);
    return [
      {
        title: alerts ? "Prometheus 告警" : "抓取目标",
        summary: !groups.length
          ? alerts
            ? "未返回活跃告警序列"
            : "未返回抓取数据"
          : alerts
            ? `${problems} 触发 · ${count("pending")} 等待`
            : `${count("1")} 在线 · ${problems} 离线`,
        attention: problems > 0,
        columns: [
          ...(dimension ? [dimension] : []),
          ...(alerts ? [] : ["任务"]),
          "状态",
          "数量",
        ],
        rows: [...groups]
          .sort((a, b) => priority(b) - priority(a))
          .map((g) => [
            ...(dimension ? [g.dimension || "未标注"] : []),
            ...(alerts
              ? [
                  g.state === "firing"
                    ? "触发"
                    : g.state === "pending"
                      ? "等待"
                      : "未知",
                ]
              : [
                  g.job ?? "",
                  g.up === "1" ? "在线" : g.up === "0" ? "离线" : "未知",
                ]),
            String(g.count),
          ]),
        note: [
          !groups.length &&
            (alerts ? "未核实规则是否加载" : "无法判断抓取状态"),
          report.truncated && "分组不完整",
          report.warnings && `查询提示 ${report.warnings} 条`,
        ]
          .filter(Boolean)
          .join(" · "),
      },
    ];
  }
  const schema = statistics.get(tool);
  if (!schema) return [];
  const metrics = Object.entries(schema.fields)
    .filter(([key]) => Object.hasOwn(report, key))
    .map(([key, label]) => [label, metricValue(key, report[key])]);
  if (!metrics.length) return [];
  let detail = note;
  if (
    tool === "postgresql_database" &&
    typeof report.blockHits === "number" &&
    typeof report.blockReads === "number"
  ) {
    const total = report.blockHits + report.blockReads;
    metrics.push([
      "缓冲区命中率",
      total ? `${((100 * report.blockHits) / total).toFixed(2)}%` : "暂无样本",
    ]);
  }
  if (tool === "postgresql_replication" && report.lagSamples === 0)
    detail = "未报告回放延迟";
  if (tool === "postgresql_activity" && report.hiddenSessions)
    detail = "部分会话不可见，仅统计可见活动";
  if (tool === "nginx_config") detail = "仅主配置，不含引入文件，未校验语法";
  if (
    tool === "nginx_access" &&
    report.parsedLines != null &&
    report.sampleLines != null &&
    report.parsedLines !== report.sampleLines
  )
    detail = "部分日志格式无法识别，仅统计已解析行";
  if (report.sampleLines === 0) detail = "日志样本为空";
  const attention = !!(
    report.leaderless ||
    report.offlineReplicas ||
    report.underReplicated ||
    report.metadataErrors ||
    report.lockWaiters ||
    report.longRunning ||
    report.http5xx ||
    report.upstreamTimeouts ||
    report.upstreamClosed ||
    report.upstreamRefused ||
    report.timedOut ||
    report.unassignedShards ||
    report.health === "red" ||
    report.health === "yellow" ||
    (report.database != null && report.database !== "ok")
  );
  return [
    {
      title: sample.title ?? schema.title,
      summary: attention ? "需关注" : `${metrics.length} 项`,
      columns: ["指标", "采样值"],
      rows: metrics,
      attention,
      note: sample.missing?.length
        ? `未返回：${sample.missing.map((key) => schema.fields[key]).join("、")}`
        : detail,
    },
  ];
}
