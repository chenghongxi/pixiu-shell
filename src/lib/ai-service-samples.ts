type Group = {
  state?: string;
  up?: string;
  job?: string;
  count: number;
  dimension?: string;
};
type Report = Record<string, number | string | boolean | Group[]>;

export interface ServiceSample {
  tool: string;
  at: number;
  source?: string;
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

const metricTitles: Record<string, string> = {
  nginx_status: "Nginx 连接与请求",
  nginx_access: "Nginx 访问日志",
  nginx_config: "Nginx 主配置",
  nginx_upstream: "Nginx 上游错误",
  postgresql_activity: "PostgreSQL 会话",
  postgresql_database: "PostgreSQL 当前库",
  postgresql_replication: "PostgreSQL 复制",
  rabbitmq_overview: "RabbitMQ 消息与连接",
  elasticsearch_health: "Elasticsearch 集群",
  mongodb_status: "MongoDB 实例",
  redis_memory: "Redis 内存",
  redis_stats: "Redis 运行统计",
  mysql_status: "MySQL 运行状态",
  mysql_innodb: "InnoDB 统计",
  kafka_metadata: "Kafka 集群",
  grafana_health: "Grafana 健康状态",
};
const metricNames: Record<string, string> = {
  active: "当前连接",
  accepted: "累计接受连接",
  handled: "累计处理连接",
  requests: "累计请求",
  reading: "读取中",
  writing: "写入中",
  waiting: "空闲等待",
  includes: "include 指令",
  listeners: "listen 指令",
  proxies: "proxy_pass 指令",
  statusPages: "stub_status 指令",
  sampleLines: "采样行数",
  parsedLines: "已解析行数",
  http5xx: "5xx 合计",
  http502: "其中 502",
  http504: "其中 504",
  upstreamTimeouts: "上游超时",
  upstreamRefused: "上游拒绝连接",
  upstreamClosed: "上游提前关闭",
  clientSessions: "客户端会话",
  activeSessions: "可见活跃会话",
  hiddenSessions: "状态不可见",
  longRunning: "执行超过 5 秒",
  lockWaiters: "等待锁的会话",
  deadlocks: "累计死锁",
  blockHits: "缓冲区命中",
  blockReads: "读取块数",
  inRecovery: "恢复模式",
  replicaLinks: "下游复制连接",
  streamingLinks: "流式传输中",
  lagSamples: "已报告延迟",
  maxReplayLagMs: "最大回放延迟",
  queues: "队列",
  consumers: "消费者",
  connections: "当前连接",
  ready: "待消费消息",
  unacked: "未确认消息",
  health: "集群状态",
  timedOut: "查询超时",
  nodes: "节点",
  dataNodes: "数据节点",
  activeShards: "活跃分片",
  unassignedShards: "未分配分片",
  availableConnections: "可用连接",
  residentMiB: "常驻内存",
  used_memory: "已用内存",
  used_memory_rss: "常驻内存",
  used_memory_peak: "内存峰值",
  maxmemory: "内存上限",
  mem_fragmentation_ratio: "内存碎片比",
  total_connections_received: "累计连接",
  rejected_connections: "累计拒绝连接",
  instantaneous_ops_per_sec: "每秒操作数",
  evicted_keys: "累计淘汰键",
  keyspace_hits: "缓存命中",
  keyspace_misses: "缓存未命中",
  Uptime: "运行时间",
  Threads_connected: "当前连接",
  Threads_running: "活跃线程",
  Max_used_connections: "连接峰值",
  Aborted_connects: "连接失败",
  Slow_queries: "累计慢查询",
  Questions: "累计请求",
  Innodb_row_lock_waits: "累计行锁等待",
  Innodb_row_lock_current_waits: "当前行锁等待",
  Innodb_deadlocks: "累计死锁",
  Innodb_buffer_pool_reads: "缓冲池物理读",
  Innodb_buffer_pool_read_requests: "缓冲池读请求",
  brokers: "Broker",
  controllerKnown: "已识别控制器",
  visibleTopics: "可见主题",
  partitions: "分区",
  leaderless: "缺失 Leader",
  underReplicated: "副本不同步",
  offlineReplicas: "离线副本",
  metadataErrors: "元数据错误",
  database: "数据库连接",
  version: "版本",
};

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
    const dimensions: Record<string, string> = {
      alertname: "告警名",
      severity: "级别",
      namespace: "命名空间",
      job: "任务",
    };
    const dimension =
      typeof report.groupBy === "string" &&
      Object.hasOwn(dimensions, report.groupBy)
        ? dimensions[report.groupBy]
        : undefined;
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
  if (!metricTitles[tool]) return [];
  const metrics = Object.entries(report)
    .filter(([key]) => Object.hasOwn(metricNames, key))
    .map(([key, value]) => [metricNames[key], metricValue(key, value)]);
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
  if (tool === "postgresql_replication" && !report.lagSamples)
    detail = "未报告回放延迟";
  if (tool === "postgresql_activity" && report.hiddenSessions)
    detail = "部分会话不可见，仅统计可见活动";
  if (tool === "nginx_config") detail = "仅主配置，不含引入文件，未校验语法";
  if (tool === "nginx_access" && report.parsedLines !== report.sampleLines)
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
    (tool === "grafana_health" && report.database !== "ok")
  );
  return [
    {
      title: metricTitles[tool],
      summary: attention ? "需关注" : `${metrics.length} 项`,
      columns: ["指标", "采样值"],
      rows: metrics,
      attention,
      note: detail,
    },
  ];
}
