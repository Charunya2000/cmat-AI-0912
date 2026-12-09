import React from "react";
import { createRoot } from "react-dom/client";
import AgentDesk from "./AgentDesk.jsx";

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <AgentDesk />
  </React.StrictMode>
);
