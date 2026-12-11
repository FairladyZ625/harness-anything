import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App.tsx";
import { DesktopFirstRunGuide } from "./components/FirstRunGuide.tsx";
import { AppMotionConfig } from "./motion-config.tsx";
import { I18nProvider } from "./i18n/index.tsx";
import { FactArchiveVisibilityProvider } from "./fact-archive-preferences.tsx";
import { IdleMotionGate } from "./idle-motion-gate.tsx";
import { rendererQueryDefaults } from "./query-pacing.ts";
import { applyWindowChromePlatformMarker } from "./platform.ts";
import "./styles.css";

// macOS 隐藏系统标题栏后,应用顶行的拖拽区/红绿灯留白靠 html[data-platform] 生效:
// 全渲染层只有这一个平台打标点。
applyWindowChromePlatformMarker();

const root = document.getElementById("root");
if (!root) throw new Error("Renderer root was not found.");

if (new URLSearchParams(globalThis.location.search).get("mode") === "fde") {
  void bootFdeStudio(root);
} else {
  bootExpertConsole(root);
}

function bootExpertConsole(rootElement: HTMLElement): void {
  const queryClient = new QueryClient({ defaultOptions: rendererQueryDefaults });
  createRoot(rootElement).render(
    <StrictMode>
      <AppMotionConfig>
        <I18nProvider>
          <DesktopFirstRunGuide />
          <QueryClientProvider client={queryClient}>
            <FactArchiveVisibilityProvider>
              <IdleMotionGate>
                <App />
              </IdleMotionGate>
            </FactArchiveVisibilityProvider>
          </QueryClientProvider>
        </I18nProvider>
      </AppMotionConfig>
    </StrictMode>,
  );
}

async function bootFdeStudio(rootElement: HTMLElement): Promise<void> {
  const { FdeStudioApp } = await import("./fde-studio/FdeStudioApp.tsx");
  createRoot(rootElement).render(
    <StrictMode>
      <FdeStudioApp />
    </StrictMode>,
  );
}
