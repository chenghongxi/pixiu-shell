import {
  Database,
  House,
  LockKeyhole,
  Server,
  TerminalSquare,
  type LucideIcon,
} from "lucide-react";

export type AppView = "home" | "workspace" | "databases" | "settings";

export type AppNavItem = {
  id: string;
  label: string;
  icon: LucideIcon;
  kind: "page" | "action";
  view?: AppView;
};

export const APP_NAV = {
  home: { id: "home", label: "首页", icon: House, kind: "page", view: "home" },
  hosts: {
    id: "hosts",
    label: "主机",
    icon: Server,
    kind: "page",
    view: "workspace",
  },
  shell: {
    id: "local-shell",
    label: "本机终端",
    icon: TerminalSquare,
    kind: "action",
  },
  databases: {
    id: "databases",
    label: "数据库",
    icon: Database,
    kind: "page",
    view: "databases",
  },
  lock: { id: "lock", label: "锁定", icon: LockKeyhole, kind: "action" },
} satisfies Record<string, AppNavItem>;
