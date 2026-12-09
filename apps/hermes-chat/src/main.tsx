import "streamdown/styles.css";
import "katex/dist/katex.min.css";
import "./app.css";

import React from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { followComputerTheme } from "./theme";

followComputerTheme();

createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
