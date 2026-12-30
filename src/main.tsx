import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
import { startDataSafety } from "./lib/bootstrap";
import { ErrorBoundary } from "./components/ErrorBoundary";

startDataSafety();

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
