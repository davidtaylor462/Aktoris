import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ApiProvider, defaultClient } from "./lib/api";
import "./styles.css";

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ApiProvider client={defaultClient()}>
      <App />
    </ApiProvider>
  </StrictMode>,
);
