import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { errorMessage } from "./api";
import {
  invalidateMysqlInspections,
  mysqlInspect,
  type MysqlResult,
} from "./databases";

export interface CatalogEntry {
  data?: MysqlResult;
  loading: boolean;
}

export function catalogKey(id: string, database = "") {
  return JSON.stringify([id, database]);
}

export function useMysqlCatalog(enabled: boolean) {
  const [entries, setEntries] = useState<Record<string, CatalogEntry>>({});
  const cache = useRef(entries);
  const pending = useRef(
    new Map<string, { refresh: boolean; promise?: Promise<void> }>(),
  );
  useEffect(() => () => pending.current.clear(), []);
  const invalidate = useCallback((id: string) => {
    invalidateMysqlInspections(id);
    for (const key of pending.current.keys()) {
      if (JSON.parse(key)[0] === id) pending.current.delete(key);
    }
    cache.current = Object.fromEntries(
      Object.entries(cache.current).filter(
        ([key]) => JSON.parse(key)[0] !== id,
      ),
    );
    setEntries(cache.current);
  }, []);
  const load = useCallback(
    async (id: string, database = "", refresh = false) => {
      if (!enabled) return;
      const key = catalogKey(id, database);
      const existing = pending.current.get(key);
      if (existing) {
        existing.refresh ||= refresh;
        return existing.promise;
      }
      if (cache.current[key]?.data && !refresh) return;
      const request = {
        refresh: false,
        promise: undefined as Promise<void> | undefined,
      };
      pending.current.set(key, request);
      const commit = (entry: CatalogEntry) => {
        if (pending.current.get(key) !== request) return;
        cache.current = { ...cache.current, [key]: entry };
        setEntries(cache.current);
      };
      request.promise = (async () => {
        do {
          request.refresh = false;
          const previous = cache.current[key];
          commit({ ...previous, loading: true });
          try {
            const data = await mysqlInspect(
              id,
              database ? "objects" : "databases",
              database,
            );
            commit({ data, loading: false });
          } catch (value) {
            if (pending.current.get(key) !== request || request.refresh) continue;
            commit({ ...previous, loading: false });
            toast.error(errorMessage(value), { id: `mysql-catalog-${key}` });
          }
        } while (request.refresh && pending.current.get(key) === request);
        if (pending.current.get(key) === request) pending.current.delete(key);
      })();
      return request.promise;
    },
    [enabled],
  );
  return { entries, load, invalidate };
}
