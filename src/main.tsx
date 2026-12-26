import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";

const windowParam = new URLSearchParams(window.location.search).get("window");
const isFloatingBallWindow = windowParam === "floating-ball";
const isSpotlightWindow = windowParam === "spotlight";
const isT3DispatchWindow = windowParam === "t3-dispatch";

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
const T3DispatchApp = lazy(() =>
  import("./components/T3DispatchWindowPage").then((m) => ({
    default: m.T3DispatchWindowPage,
  }))
);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Suspense fallback={null}>
      {isFloatingBallWindow ? (
        <FloatingBallApp />
      ) : isSpotlightWindow ? (
        <SpotlightApp />
      ) : isT3DispatchWindow ? (
        <T3DispatchApp />
      ) : (
        <MainApp />
      )}
    </Suspense>
  </React.StrictMode>
);
