import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  ArrowUpRight,
  ChevronRight,
  CornerDownLeft,
  Database,
  FileInput,
  KeyRound,
  Keyboard,
  Search,
  Server,
  Settings2,
  Terminal,
  TerminalSquare,
  X,
} from "lucide-react";
import {
  matchConnections,
  type ConnectionEntry,
} from "@/lib/connection-search";
import {
  orderByRecent,
  recentChanged,
  visitTimes,
} from "@/lib/recent-connections";
import { AssistantIcon } from "./MonitorIcon";
import { HomeSessionPreview } from "./HomeSessionPreview";
import { Choice } from "./Choice";
import "./HomePage.css";

interface HomePageProps {
  entries: ConnectionEntry[];
  searchRef: RefObject<HTMLInputElement | null>;
  loading: boolean;
  onShell: () => void;
  onCreateHost: () => void;
  onCreateDatabase: () => void;
  onAllHosts: () => void;
  onAllDatabases: () => void;
  onImport: () => void;
  onKeys: () => void;
  onShortcuts: () => void;
  onAssistant: () => void;
}

const views = {
  all: "全部",
  host: "主机",
  database: "数据库",
  session: "已开终端",
};
type View = keyof typeof views;
const viewOptions = Object.entries(views).map(([value, label]) => ({
  value,
  label,
}));
const symbols = { host: Server, database: Database, session: TerminalSquare };

function visitLabel(time: number, now: number) {
  const date = new Date(time);
  const today = new Date(now);
  const minutes = Math.floor((now - time) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (date.toDateString() === today.toDateString())
    return `今天 ${date.toTimeString().slice(0, 5)}`;
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "昨天";
  return date.toLocaleDateString("zh-CN");
}

export function HomePage({ entries, searchRef, ...props }: HomePageProps) {
  const [times, setTimes] = useState(visitTimes);
  const [now, setNow] = useState(Date.now);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>("all");
  const [cursor, setCursor] = useState<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    const refresh = () => setTimes(visitTimes());
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    window.addEventListener(recentChanged, refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(recentChanged, refresh);
    };
  }, []);
  const ordered = useMemo(
    () => orderByRecent(entries, times),
    [entries, times],
  );
  const rows = matchConnections(ordered, query, view);
  const selected = Math.min(cursor ?? 0, rows.length - 1);
  function reset(next: string, tab: View) {
    setQuery(next);
    setView(tab);
    setCursor(null);
    list.current?.scrollTo(0, 0);
  }
  function clearSearch() {
    reset("", view);
    searchRef.current?.focus();
  }
  return (
    <section className="session-content home-page" aria-label="首页">
      <div className="home-scroll">
        <div className="home-console">
          <div className="home-mast">
            <div className="home-intro">
              <h1 className="home-wordmark">
                <Terminal aria-hidden="true" />
                Pixiu Shell
              </h1>
              <p>
                从本机到远端，命令与数据，尽在一屏。
                <br />
                少一点来回切换，让思路不断线。
              </p>
              <div className="home-prompt">
                <Search aria-hidden="true" />
                <input
                  ref={searchRef}
                  value={query}
                  aria-label="快速连接"
                  placeholder="搜索主机、数据库、终端或 IP 地址"
                  role="combobox"
                  aria-expanded="true"
                  aria-controls={id}
                  aria-autocomplete="list"
                  aria-activedescendant={
                    selected >= 0 ? `${id}-${selected}` : undefined
                  }
                  onChange={(event) => reset(event.target.value, view)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Escape") {
                      clearSearch();
                    } else if (event.key === "Enter") {
                      event.preventDefault();
                      rows[selected]?.open();
                    } else if (
                      rows.length &&
                      (event.key === "ArrowDown" || event.key === "ArrowUp")
                    ) {
                      event.preventDefault();
                      const next =
                        (selected +
                          (event.key === "ArrowDown" ? 1 : -1) +
                          rows.length) %
                        rows.length;
                      setCursor(next);
                      document
                        .getElementById(`${id}-${next}`)
                        ?.scrollIntoView({ block: "nearest" });
                    }
                  }}
                />
                {query && (
                  <button
                    aria-label="清除搜索"
                    title="清除搜索"
                    onClick={clearSearch}
                  >
                    <X />
                  </button>
                )}
                <button
                  className="home-connect"
                  aria-label={
                    rows[selected]?.kind === "session" ? "回到终端" : "快速连接"
                  }
                  title={
                    rows[selected]?.kind === "session" ? "回到终端" : "快速连接"
                  }
                  disabled={selected < 0}
                  onClick={() => rows[selected]?.open()}
                >
                  <CornerDownLeft />
                </button>
              </div>
            </div>
            <HomeSessionPreview />
          </div>
          <div className="home-columns">
            <div className="home-history">
              <div className="home-filters">
                <h2>{query ? "搜索结果" : "最近使用"}</h2>
                <Choice
                  label="连接类型"
                  value={view}
                  triggerClassName="host-pagination__size"
                  contentClassName="host-pagination__size-content home-type-options"
                  contentPosition="popper"
                  options={viewOptions}
                  onChange={(value) => reset(query, value as View)}
                />
                {view === "host" || view === "database" ? (
                  <button
                    className="home-manage"
                    aria-label={view === "host" ? "管理主机" : "管理数据库"}
                    title={view === "host" ? "管理主机" : "管理数据库"}
                    onClick={
                      view === "host" ? props.onAllHosts : props.onAllDatabases
                    }
                  >
                    <Settings2 />
                  </button>
                ) : null}
              </div>
              <div
                className="home-results"
                role="listbox"
                ref={list}
                id={id}
                aria-label="连接列表"
              >
                {rows.map((row, index) => {
                  const Icon = symbols[row.kind];
                  const time = times.get(row.key);
                  return (
                    <button
                      key={row.key}
                      id={`${id}-${index}`}
                      role="option"
                      aria-selected={index === selected}
                      data-kind={row.kind}
                      className="home-entry"
                      onClick={row.open}
                      title={`${row.name} · ${row.address}`}
                    >
                      <span className="home-icon">
                        <Icon />
                      </span>
                      <span className="home-identity">
                        <span className="home-name">{row.name}</span>
                        <span className="home-address">
                          {row.protocol} · {row.address}
                        </span>
                      </span>
                      <span className="home-time">
                        {row.kind === "session"
                          ? "已打开"
                          : time
                            ? visitLabel(time, now)
                            : "已保存"}
                      </span>
                      {cursor !== null && index === selected ? (
                        <CornerDownLeft className="home-key-target" />
                      ) : (
                        <ArrowUpRight />
                      )}
                    </button>
                  );
                })}
              </div>
              {!rows.length && (
                <div className="home-empty">
                  {props.loading ? (
                    "正在加载连接…"
                  ) : query ? (
                    <>
                      没有匹配的连接
                      <button onClick={() => reset("", "all")}>清除筛选</button>
                    </>
                  ) : view === "session" ? (
                    <>
                      还没有打开的终端
                      <button onClick={props.onShell}>打开本机终端</button>
                    </>
                  ) : view === "database" ? (
                    <>
                      暂无数据库连接
                      <button onClick={props.onCreateDatabase}>新建连接</button>
                    </>
                  ) : (
                    <>暂无{view === "host" ? "主机" : "保存的连接"}</>
                  )}
                </div>
              )}
            </div>
            <div className="home-start">
              <h2>快速开始</h2>
              <button className="home-local" onClick={props.onShell}>
                <span className="home-icon">
                  <TerminalSquare />
                </span>
                本机终端
                <small>Shell</small>
                <ChevronRight />
              </button>
              <button className="home-host" onClick={props.onCreateHost}>
                <span className="home-icon">
                  <Server />
                </span>
                新建主机
                <small>SSH</small>
                <ChevronRight />
              </button>
              <button
                className="home-database"
                onClick={props.onCreateDatabase}
              >
                <span className="home-icon">
                  <Database />
                </span>
                新建连接
                <small>MySQL / PostgreSQL</small>
                <ChevronRight />
              </button>
            </div>
          </div>
          <div className="home-tools">
            <button onClick={props.onImport}>
              <FileInput />
              批量导入
            </button>
            <button onClick={props.onKeys}>
              <KeyRound />
              密钥管理
            </button>
            <button onClick={props.onShortcuts}>
              <Keyboard />
              快捷键
            </button>
            <button
              className="home-assistant"
              onClick={props.onAssistant}
              title="写命令、查报错、优化 SQL"
            >
              <AssistantIcon />
              AI 助手
              <ArrowUpRight />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
