import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { beginStartup, failStartup } from "./lib/startup";
import "./index.css";

void Promise.all([beginStartup(), import("./App.tsx")])
  .then(([preferences, { default: App }]) => {
    createRoot(document.getElementById("root")!, {
      onUncaughtError: failStartup,
    }).render(
      <StrictMode>
        <App initialPreferences={preferences} />
      </StrictMode>,
    );
    // 终端面板在 App.tsx 里是懒加载的。首屏起来后空闲时先取一次，省得用户点开主机
    // 之后先对着「正在加载终端…」等模块下载；失败了也不影响正常打开，用到时会重新请求。
    window.setTimeout(() => {
      void import("./components/TerminalPane").catch(() => {});
    }, 2000);
  })
  .catch(failStartup);
