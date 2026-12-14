import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";

const App = lazy(() => import("./App.tsx"));
const Sandbox = lazy(() => import("./Sandbox.tsx"));
const sandbox = import.meta.env.DEV && location.hash === "#city";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Suspense fallback={null}>{sandbox ? <Sandbox /> : <App />}</Suspense>
  </StrictMode>,
);
