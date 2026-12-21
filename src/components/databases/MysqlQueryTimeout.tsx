import { useState } from "react";
import { Timer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";

export function MysqlQueryTimeout({
  value,
  onChange,
  disabled,
}: {
  value: number;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(String(value));
  const valid = /^\d+$/.test(draft) && Number(draft) <= 3600;
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="mysql-timeout"
        title="查询超时"
        aria-label="查询超时"
        disabled={disabled}
        onClick={() => {
          setDraft(String(value));
          setOpen(true);
        }}
      >
        <Timer />
        {value ? `${value}s` : "不限"}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>查询超时</DialogTitle>
            <DialogDescription>
              网络读写等待时间，单位秒；0
              表示不限制。超时不代表服务器已取消执行。
            </DialogDescription>
          </DialogHeader>
          <Input
            aria-label="超时秒数"
            type="number"
            min={0}
            max={3600}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button
              disabled={!valid}
              onClick={() => {
                onChange(Number(draft));
                setOpen(false);
              }}
            >
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
