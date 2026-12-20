import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { DawnI18nProvider, DawnThemeProvider } from "./components/dawn";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DawnI18nProvider>
      <DawnThemeProvider>
        <App />
      </DawnThemeProvider>
    </DawnI18nProvider>
  </StrictMode>
);
