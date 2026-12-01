import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { FloatingBallPage } from "./components/FloatingBallPage";
import "./styles.css";

const isFloatingBallWindow =
  new URLSearchParams(window.location.search).get("window") === "floating-ball";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {isFloatingBallWindow ? <FloatingBallPage /> : <App />}
  </React.StrictMode>
);
