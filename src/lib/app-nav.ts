import {
  Database,
  LockKeyhole,
  Server,
  Settings2,
  TerminalSquare,
  type LucideIcon,
} from "lucide-react";

export type AppView = "workspace" | "databases" | "settings";

export type AppNavItem = {
  id: string;
  label: string;
  icon: LucideIcon;
  kind: "page" | "action";
  view?: AppView;
};

export const APP_NAV_PLACES: AppNavItem[] = [
  { id: "hosts", label: "主机", icon: Server, kind: "page", view: "workspace" },
  {
    id: "local-shell",
    label: "本机终端",
    icon: TerminalSquare,
    kind: "action",
  },
  {
    id: "databases",
    label: "数据库",
    icon: Database,
    kind: "page",
    view: "databases",
  },
];

export const APP_NAV_ACTIONS: AppNavItem[] = [
  { id: "lock", label: "锁定", icon: LockKeyhole, kind: "action" },
  {
    id: "settings",
    label: "设置",
    icon: Settings2,
    kind: "page",
    view: "settings",
  },
];
