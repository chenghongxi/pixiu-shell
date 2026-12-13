import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Info,
  LoaderCircle,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import {
  appInfo,
  cachedProgress,
  cachedUpdate,
  checkUpdate,
  installUpdate,
  onUpdateProgress,
  openExternal,
  pendingInstall,
  pendingUpdate,
  type AppInfo,
  type UpdateOutcome,
  type UpdateProgress,
} from "@/lib/update";
import { Button } from "./ui/button";
import { Alert, AlertDescription } from "./ui/alert";

const markdownPlugins = [remarkGfm];

function formatDate(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function formatSize(bytes: number) {
  if (!bytes) return "";
  const megabytes = bytes / 1024 / 1024;
  return megabytes >= 1
    ? `${megabytes.toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function nowStamp() {
  return new Date().toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** 安装阶段没有字节进度可推，用它把进度条切成不确定态。 */
const INDETERMINATE = -1;

function progressPercent(progress: UpdateProgress | null) {
  if (!progress || progress.phase === "installing") return INDETERMINATE;
  if (!progress.total || progress.total <= 0) return INDETERMINATE;
  const ratio = Math.min(1, progress.downloaded / progress.total);
  return Math.round(ratio * 100);
}

export function AboutSettings() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [infoError, setInfoError] = useState("");
  const [outcome, setOutcome] = useState<UpdateOutcome | null>(cachedUpdate());
  const [checkedAt, setCheckedAt] = useState("");
  /** 切走标签页时请求可能还在跑，回来时保持“正在检查”而不是假装没查过。 */
  const [busy, setBusy] = useState(() => pendingUpdate() !== null);
  const [failure, setFailure] = useState("");
  const [installing, setInstalling] = useState(() => pendingInstall());
  const [progress, setProgress] = useState<UpdateProgress | null>(() => cachedProgress());
  const [installError, setInstallError] = useState("");
  /** 页面卸载后迟到的结果不再写状态，避免关掉设置页还在更新界面。 */
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void appInfo()
      .then((value) => {
        if (alive.current) setInfo(value);
      })
      .catch((error: unknown) => {
        if (alive.current) setInfoError(errorMessage(error));
      });
    const pending = pendingUpdate();
    if (pending) {
      void pending
        .then((value) => {
          if (!alive.current) return;
          setOutcome(value);
          setCheckedAt(nowStamp());
        })
        .catch((error: unknown) => {
          if (!alive.current) return;
          setOutcome(null);
          setFailure(errorMessage(error));
        })
        .finally(() => {
          if (alive.current) setBusy(false);
        });
    }
    return () => {
      alive.current = false;
    };
  }, []);

  // 订阅放在挂载时：切走标签页再回来，安装仍在后台推进，进度条能接着显示。
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void onUpdateProgress((value) => {
      if (alive.current) setProgress(value);
    })
      .then((stop) => {
        unlisten = stop;
      })
      .catch(() => {
        // 事件通道不可用时退化为“没有进度”，不影响安装本身。
      });
    return () => {
      unlisten?.();
    };
  }, []);

  async function check() {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      const value = await checkUpdate();
      if (!alive.current) return;
      setOutcome(value);
      setCheckedAt(nowStamp());
    } catch (error) {
      if (!alive.current) return;
      // 失败必须单独呈现，绝不能被当成“已是最新”。
      setOutcome(null);
      setFailure(errorMessage(error));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  function open(url: string) {
    void openExternal(url).catch((error: unknown) => {
      toast.error(`打开浏览器失败：${errorMessage(error)}`);
    });
  }

  async function install() {
    if (installing || busy) return;
    setInstalling(true);
    setInstallError("");
    setProgress({ phase: "downloading", downloaded: 0, total: null });
    try {
      await installUpdate();
      // 正常情况下走不到这里：安装完成后后端会重启应用。
    } catch (error) {
      if (!alive.current) return;
      setInstallError(errorMessage(error));
      setProgress(null);
      setInstalling(false);
    }
  }

  const version = info?.version ?? "";

  return (
    <div className="settings-section identity-manager about-settings">
      <div className="identity-manager__heading">
        <div>
          <h2>
            <Info />
            关于 Pixiu Shell
          </h2>
          <p>
            查询官方发布的最新正式版本；发现新版本时可以一键下载并安装，安装完成后应用会自动重启。
            只在点击时联网，不做后台轮询。
          </p>
        </div>
        <div className="identity-manager__actions">
          <Button
            className="host-primary-action"
            variant="outline"
            size="sm"
            disabled={busy || installing}
            onClick={() => void check()}
          >
            {busy ? (
              <LoaderCircle className="about-spinning" />
            ) : (
              <RefreshCw />
            )}
            {busy ? "正在检查…" : outcome || failure ? "重新检查" : "检查更新"}
          </Button>
        </div>
      </div>

      <div className="about-version">
        <span className="about-version__label">当前版本</span>
        <strong className="about-version__value">
          {version || (infoError ? "未知" : "读取中…")}
        </strong>
        {info ? (
          <span className="about-version__platform">
            {info.platform} · {info.arch}
          </span>
        ) : null}
      </div>
      {infoError ? (
        <p className="about-hint">无法读取安装包版本：{infoError}</p>
      ) : null}

      <div className="about-status" aria-live="polite">
        {busy ? (
          <p className="about-status__line">
            <LoaderCircle className="about-spinning" />
            正在向官方发布源查询最新版本…
          </p>
        ) : null}

        {failure ? (
          <Alert variant="destructive" className="about-failure">
            <TriangleAlert />
            <AlertDescription>
              <strong>检查失败</strong>
              <span>{failure}</span>
            </AlertDescription>
          </Alert>
        ) : null}

        {!busy && outcome ? (
          <OutcomeView
            outcome={outcome}
            checkedAt={checkedAt}
            onOpen={open}
            installing={installing}
            progress={progress}
            installError={installError}
            onInstall={() => void install()}
          />
        ) : null}
      </div>
    </div>
  );
}

function OutcomeView({
  outcome,
  checkedAt,
  onOpen,
  installing,
  progress,
  installError,
  onInstall,
}: {
  outcome: UpdateOutcome;
  checkedAt: string;
  onOpen: (url: string) => void;
  installing: boolean;
  progress: UpdateProgress | null;
  installError: string;
  onInstall: () => void;
}) {
  if (outcome.state === "available") {
    const published = formatDate(outcome.publishedAt);
    const size = outcome.download ? formatSize(outcome.download.size) : "";
    return (
      <section className="about-result" data-state="available">
        <div className="about-result__head">
          <span className="about-result__icon">
            <ArrowUpCircle />
          </span>
          <p className="about-result__title">发现新版本 {outcome.latest}</p>
        </div>
        <p className="about-result__meta">
          当前 {outcome.current}
          {published ? ` · 发布于 ${published}` : ""}
        </p>
        {outcome.notes ? (
          // 说明来自发布页的 Markdown：只渲染文本结构，图片受 CSP 限制不加载。
          <div className="about-notes ai-markdown">
            <Markdown skipHtml remarkPlugins={markdownPlugins}>
              {outcome.notes}
            </Markdown>
          </div>
        ) : (
          <p className="about-result__hint">该版本没有填写更新说明，可直接前往发布页面查看。</p>
        )}
        <div className="about-result__actions">
          {outcome.download ? (
            <Button size="sm" disabled={installing} onClick={onInstall}>
              {installing ? (
                <LoaderCircle className="about-spinning" />
              ) : (
                <Download />
              )}
              {installing ? "正在更新…" : "立即更新"}
            </Button>
          ) : null}
          <button
            type="button"
            className="about-link"
            onClick={() => onOpen(outcome.releasePage)}
          >
            <ExternalLink />
            打开发布页面
          </button>
          {outcome.download ? (
            <span className="about-result__file">
              {outcome.download.name}
              {size ? ` · ${size}` : ""}
            </span>
          ) : null}
        </div>
        {outcome.download ? null : (
          <p className="about-result__hint">
            未找到与当前系统匹配的安装包，请在发布页面按平台与架构自行选择。
          </p>
        )}
        <InstallProgress progress={progress} error={installError} />
      </section>
    );
  }
  if (outcome.state === "current") {
    return (
      <section className="about-result" data-state="current">
        <div className="about-result__head">
          <span className="about-result__icon">
            <CheckCircle2 />
          </span>
          <p className="about-result__title">已是最新版本</p>
          {checkedAt ? <span className="about-result__stamp">{checkedAt} 检查</span> : null}
        </div>
        <p className="about-result__meta">
          与官方正式版 {outcome.latest} 一致，无需更新。
        </p>
      </section>
    );
  }
  if (outcome.state === "ahead") {
    return (
      <section className="about-result" data-state="ahead">
        <div className="about-result__head">
          <span className="about-result__icon">
            <Info />
          </span>
          <p className="about-result__title">当前版本高于官方正式版</p>
        </div>
        <p className="about-result__meta">
          官方正式版为 {outcome.latest}；无需降级，保持现状即可。
        </p>
      </section>
    );
  }
  if (outcome.state === "unstable") {
    return (
      <section className="about-result" data-state="unstable">
        <div className="about-result__head">
          <span className="about-result__icon">
            <Info />
          </span>
          <p className="about-result__title">官方最新发布是预发布版本</p>
        </div>
        <p className="about-result__meta">
          {outcome.latest} 还没有转为正式版，暂不提供自动更新；如需试用可前往发布页面自行下载。
        </p>
        <div className="about-result__actions">
          <button
            type="button"
            className="about-link"
            onClick={() => onOpen(outcome.releasePage)}
          >
            <ExternalLink />
            打开发布页面
          </button>
        </div>
      </section>
    );
  }
  return (
    <section className="about-result" data-state="empty">
      <div className="about-result__head">
        <span className="about-result__icon">
          <Info />
        </span>
        <p className="about-result__title">官方还没有发布正式版本</p>
      </div>
      <p className="about-result__meta">
        仓库目前没有任何正式 Release，等官方发版后这里就能检查到新版本。
      </p>
      <div className="about-result__actions">
        <button
          type="button"
          className="about-link"
          onClick={() => onOpen(outcome.releasePage)}
        >
          <ExternalLink />
          打开发布页面
        </button>
      </div>
    </section>
  );
}

/** 自动更新的进度与失败原因。安装阶段没有字节进度，进度条切成不确定态。 */
function InstallProgress({
  progress,
  error,
}: {
  progress: UpdateProgress | null;
  error: string;
}) {
  if (error) {
    return (
      <Alert variant="destructive" className="about-failure about-install-failure">
        <TriangleAlert />
        <AlertDescription>
          <strong>自动更新没有完成</strong>
          <span>{error}</span>
          <span>可以改用「打开发布页面」，手动下载当前平台的安装包。</span>
        </AlertDescription>
      </Alert>
    );
  }
  if (!progress) return null;
  const percent = progressPercent(progress);
  const phase = progress.phase;
  const details =
    phase === "installing"
      ? "正在安装，完成后应用会自动重启"
      : progress.total
        ? `正在下载 ${formatSize(progress.downloaded) || "0 KB"} / ${formatSize(progress.total)}`
        : `正在下载 ${formatSize(progress.downloaded) || "0 KB"}`;
  return (
    <div className="about-progress" data-phase={phase}>
      <div
        className="about-progress__track"
        role="progressbar"
        aria-label="更新进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent === INDETERMINATE ? undefined : percent}
        data-indeterminate={percent === INDETERMINATE ? "true" : undefined}
      >
        <span
          className="about-progress__fill"
          style={percent === INDETERMINATE ? undefined : { width: `${percent}%` }}
        />
      </div>
      <p className="about-progress__meta">
        {details}
        {percent === INDETERMINATE ? "" : `（${percent}%）`}
      </p>
    </div>
  );
}
