import { useEffect, useRef, useState } from "react";
import { ArrowUpCircle, LoaderCircle } from "lucide-react";
import { appInfo, checkOnStartup, checkUpdate, useUpdateState } from "@/lib/update";
import { Button } from "./ui/button";

export function UpdateButton({
  ready,
  onOpen,
}: {
  ready: boolean;
  onOpen: () => void;
}) {
  const { busy, installing, outcome } = useUpdateState();
  const [installedVersion, setInstalledVersion] = useState("");
  const started = useRef(false);
  useEffect(() => {
    if (!ready || started.current) return;
    started.current = true;
    void appInfo()
      .then((info) => setInstalledVersion(info.version))
      .catch(() => undefined);
    if (checkOnStartup()) void checkUpdate();
  }, [ready]);

  const version = outcome?.state === "available" ? outcome.latest : null;
  const current = installedVersion || outcome?.current;
  const action = installing
    ? "正在更新，查看进度"
    : busy
      ? "正在检查更新"
      : version
        ? `发现新版本 ${version}，点击查看`
        : "检查更新";
  const label = current ? `${action}（当前版本：${current}）` : action;

  return (
    <Button
      size="icon-sm"
      variant="ghost"
      title={label}
      aria-label={label}
      onClick={() => {
        onOpen();
        if (!version) void checkUpdate();
      }}
    >
      {busy || installing ? (
        <LoaderCircle viewBox="1 1 22 22" className="about-spinning" />
      ) : (
        <ArrowUpCircle
          viewBox="1 1 22 22"
          className={version ? "stroke-primary" : undefined}
        />
      )}
    </Button>
  );
}
