type Resource = "host" | "database";
type Visit = { id: string; time: number };
export const recentChanged = "pixiu-recent-connections-changed";

function recentVisits(kind: Resource): Visit[] {
  try {
    const data = JSON.parse(
      localStorage.getItem(`pixiu-recent-${kind}`) ?? "[]",
    );
    return Array.isArray(data)
      ? data.filter(
          (entry) =>
            typeof entry?.id === "string" && Number.isFinite(entry.time),
        )
      : [];
  } catch {
    return [];
  }
}

export function recordVisit(kind: Resource, id: string) {
  const visits = recentVisits(kind).filter((entry) => entry.id !== id);
  visits.unshift({ id, time: Date.now() });
  try {
    localStorage.setItem(
      `pixiu-recent-${kind}`,
      JSON.stringify(visits.slice(0, 20)),
    );
    window.dispatchEvent(new Event(recentChanged));
  } catch {
    // History is optional; storage failures must not interrupt a connection.
  }
}

export function visitTimes() {
  const times = new Map<string, number>();
  for (const kind of ["host", "database"] as const) {
    for (const { id, time } of recentVisits(kind)) {
      times.set(`${kind}:${id}`, time);
    }
  }
  return times;
}

export function orderByRecent<T extends { kind: string; key: string }>(
  entries: T[],
  times: Map<string, number>,
) {
  return [...entries].sort((a, b) => {
    if (a.kind === "session") return b.kind === "session" ? 0 : -1;
    if (b.kind === "session") return 1;
    return (times.get(b.key) ?? 0) - (times.get(a.key) ?? 0);
  });
}
