import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { App } from "./App";
import { isTauriEnv } from "./api";
import { CallPopup } from "./components/CallPopup";
import { Gate } from "./components/Gate";
import { applySavedLook } from "./utils/look";
import "@fontsource-variable/hanken-grotesk";
import "./index.css";
import "./media.css";
import "./cristal.css";

const label = isTauriEnv()
  ? getCurrentWindow().label
  : location.hash.startsWith("#llamada") ? "call" : "main";
if (label !== "main") applySavedLook();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {label === "call" ? <CallPopup /> : <Gate><App /></Gate>}
  </StrictMode>
);
