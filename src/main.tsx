import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { CuePrompt } from "./components/cue/CuePrompt";
import "./styles/index.css";

const App = lazy(() => import("./App"));

const isCueWindow =
  typeof window !== "undefined" &&
  (window.location.hash === "#cue" || window.location.hash.startsWith("#cue"));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {isCueWindow ? (
      <CuePrompt />
    ) : (
      <Suspense fallback={null}>
        <App />
      </Suspense>
    )}
  </StrictMode>,
);
