import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";

const isFloatingBallWindow =
  new URLSearchParams(window.location.search).get("window") === "floating-ball";

// Split entry dynamically so the 44x44 Floating Ball WebView2 never downloads or parses the main app bundle
const MainApp = lazy(() => import("./App"));
const FloatingBallApp = lazy(() =>
  import("./components/FloatingBallPage").then((m) => ({
    default: m.FloatingBallPage,
  }))
);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Suspense fallback={null}>
      {isFloatingBallWindow ? <FloatingBallApp /> : <MainApp />}
    </Suspense>
  </React.StrictMode>
);
