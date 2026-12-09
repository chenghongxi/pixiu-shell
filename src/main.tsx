import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { applyStartupTheme, failStartup } from "./lib/startup";
import "./index.css";

applyStartupTheme();

void import("./App.tsx")
  .then(({ default: App }) => {
    createRoot(document.getElementById("root")!, {
      onUncaughtError: failStartup,
    }).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  })
  .catch(failStartup);
