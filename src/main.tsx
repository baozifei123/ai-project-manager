import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";

const windowParam = new URLSearchParams(window.location.search).get("window");
const isFloatingBallWindow = windowParam === "floating-ball";
const isSpotlightWindow = windowParam === "spotlight";

// Split entry dynamically so lightweight overlay windows never download or parse the full main app bundle
const MainApp = lazy(() => import("./App"));
const FloatingBallApp = lazy(() =>
  import("./components/FloatingBallPage").then((m) => ({
    default: m.FloatingBallPage,
  }))
);
const SpotlightApp = lazy(() =>
  import("./components/SpotlightPage").then((m) => ({
    default: m.SpotlightPage,
  }))
);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Suspense fallback={null}>
      {isFloatingBallWindow ? (
        <FloatingBallApp />
      ) : isSpotlightWindow ? (
        <SpotlightApp />
      ) : (
        <MainApp />
      )}
    </Suspense>
  </React.StrictMode>
);
