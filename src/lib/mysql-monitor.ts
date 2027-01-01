import type { MysqlResult } from "./databases";

export interface MysqlSample {
  at: number;
  uptime: number;
  connected?: number;
  running?: number;
  slow?: number;
  counters: Map<string, number>;
}

export function readMysqlSample(result: MysqlResult, at: number): MysqlSample {
  const counters = new Map<string, number>();
  for (const [name, value] of result.rows) {
    if (name && value && /^\d+$/.test(value)) {
      counters.set(name.toLowerCase(), Number(value));
    }
  }
  const uptime = counters.get("uptime");
  if (uptime == null) throw new Error("无法读取数据库实例运行时间");
  return {
    at,
    uptime,
    connected: counters.get("threads_connected"),
    running: counters.get("threads_running"),
    slow: counters.get("slow_queries"),
    counters,
  };
}

export function mysqlRates(previous: MysqlSample, current: MysqlSample) {
  const seconds = (current.at - previous.at) / 1000;
  if (seconds <= 0 || previous.uptime > current.uptime) return null;
  function delta(name: string) {
    const a = previous.counters.get(name);
    const b = current.counters.get(name);
    if (a == null || b == null || b < a) return undefined;
    return b - a;
  }
  function rate(name: string) {
    const change = delta(name);
    return change == null ? undefined : change / seconds;
  }
  const commits = delta("com_commit");
  const rollbacks = delta("com_rollback");
  const requests = delta("innodb_buffer_pool_read_requests");
  const reads = delta("innodb_buffer_pool_reads");
  const hits = delta("blocks_hit");
  const disk = delta("blocks_read");
  return {
    at: current.at,
    qps: rate("questions"),
    commits: rate("com_commit"),
    rollbacks: rate("com_rollback"),
    hits: rate("blocks_hit"),
    disk: rate("blocks_read"),
    returned: rate("rows_returned"),
    inserted: rate("rows_inserted"),
    updated: rate("rows_updated"),
    deleted: rate("rows_deleted"),
    tps:
      commits != null && rollbacks != null
        ? (commits + rollbacks) / seconds
        : undefined,
    received: rate("bytes_received"),
    sent: rate("bytes_sent"),
    select: rate("com_select"),
    insert: rate("com_insert"),
    update: rate("com_update"),
    delete: rate("com_delete"),
    hitRate:
      hits != null && disk != null && hits + disk > 0
        ? (100 * hits) / (hits + disk)
        : requests && reads != null && reads <= requests
          ? 100 * (1 - reads / requests)
          : undefined,
  };
}
