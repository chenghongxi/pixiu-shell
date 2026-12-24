import { useEffect, useRef } from "react";
import { ArrowUpCircle, LoaderCircle } from "lucide-react";
import { checkOnStartup, checkUpdate, useUpdateState } from "@/lib/update";
import { Button } from "./ui/button";

export function UpdateButton({
  ready,
  onOpen,
}: {
  ready: boolean;
  onOpen: () => void;
}) {
  const { busy, installing, outcome } = useUpdateState();
  const started = useRef(false);
  useEffect(() => {
    if (!ready || started.current) return;
    started.current = true;
    if (checkOnStartup()) void checkUpdate();
  }, [ready]);

  const version = outcome?.state === "available" ? outcome.latest : null;
  const label = installing
    ? "正在更新，查看进度"
    : busy
      ? "正在检查更新"
      : version
        ? `发现新版本 ${version}，查看更新`
        : "检查更新";

  return (
    <Button
      size="icon-sm"
      variant="ghost"
      className="relative"
      title={label}
      aria-label={label}
      onClick={() => {
        onOpen();
        if (!version) void checkUpdate();
      }}
    >
      {busy || installing ? (
        <LoaderCircle className="about-spinning" />
      ) : (
        <>
          <ArrowUpCircle />
          {version && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary"
            />
          )}
        </>
      )}
    </Button>
  );
}
