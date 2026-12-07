import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./app";
import "./i18n";
import { installPwaLinks } from "./pwa";
import "./styles/app.css";

installPwaLinks();

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("root element not found");

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
