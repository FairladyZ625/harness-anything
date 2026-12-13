// harness-test-tier: fast
// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BrowserView } from "../src/renderer/views/BrowserView.tsx";
import { SessionsView } from "../src/renderer/views/SessionsView.tsx";
import { TerminalView } from "../src/renderer/views/TerminalView.tsx";

const noop = () => {};

describe("tool page visual language", () => {
  it("keeps tool canvases full-width and puts surrounding controls in compact glass panels", () => {
    const queryClient = new QueryClient();
    const sessionsMarkup = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(SessionsView, {
          repoId: "repo-visual",
          relations: [],
          focusedEntityRef: null,
          onSelectEntity: noop,
          onOpenTask: noop,
          onBack: noop,
        }),
      ),
    );
    const terminalMarkup = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TerminalView, {
          repoId: "repo-visual",
          daemonGeneration: 1,
          tasks: [],
          repoRoot: null,
          onNavigateEntity: noop,
          onOpenDocument: noop,
        }),
      ),
    );
    const browserMarkup = renderToStaticMarkup(createElement(BrowserView, { initialUrl: "https://example.com" }));

    expect(sessionsMarkup).toContain('data-testid="sessions-detail"');
    expect(terminalMarkup).toContain('data-testid="terminal-view"');
    expect(terminalMarkup).toContain("glass");
    expect(browserMarkup).toContain("glass");
    expect(browserMarkup).toContain("in-app-browser-host");
  });
});
