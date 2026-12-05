const UI_PATH = /^packages\/gui\/src\/(?:renderer|main|preload)\//u;
const CRUD_WRITE_PATH =
  /^packages\/(?:application|daemon|storage|kernel)\/(?:.*\/)?(?:[^/]*(?:create|update|delete|archive|write|mutation|command|action|transition|crud)[^/]*\.(?:ts|tsx|mjs)|(?:actions?|commands?|mutations?|writes?|stores?|repositories?|crud)\/)/iu;

function textOf(value) {
  return typeof value === "string" ? value : "";
}
function hasMatch(text, patterns) {
  return patterns.some((pattern) => pattern.test(text));
}

function evidenceSources(evidence) {
  const text = textOf(evidence).toLowerCase(),
    ui = hasMatch(text, [
      /test:gui:e2e/u,
      /packages\/gui\/e2e\//u,
      /playwright[\s\S]{0,120}(?:click|fill|locator|tohave|expect)/u,
      /(?:click|fill|locator|tohave|expect)[\s\S]{0,120}playwright/u,
      /electron[\s\S]{0,80}(?:interaction|e2e|end-to-end)/u,
    ]),
    apiE2e = hasMatch(text, [
      /(?:http|https|rest|api)[\s\S]{0,80}(?:e2e|end.to.end|real server|real daemon)/u,
      /(?:e2e|end.to.end)[\s\S]{0,80}(?:http|https|rest|api)/u,
      /(?:cli|command.line)[\s\S]{0,80}(?:e2e|end.to.end|real command)/u,
      /(?:e2e|end.to.end)[\s\S]{0,80}(?:cli|command.line)/u,
    ]),
    apiSmoke = hasMatch(text, [
      /api smoke/u,
      /smoke test.{0,40}api/u,
      /curl\s+https?:\/\//u,
      /(?:fetch|request)\s*\([^\n]*(?:localhost|127\.0\.0\.1)/u,
    ]),
    directStore = hasMatch(text, [
      /(?:insert\s+into|direct(?:ly)?\s+(?:database|db|store)|database\s+(?:insert|seed)|db\.exec|sql\s+insert)/u,
      /(?:assert|verify|check|test)[^\n]{0,80}(?:store|database|sqlite|sql row)/u,
      /(?:store|database|sqlite|sql row)[^\n]{0,80}(?:assert|verify|check|test)/u,
      /(?:mock|stub)[^\n]{0,80}(?:store|repository|database|sql)/u,
      /(?:store|repository|database|sql)[^\n]{0,80}(?:mock|stub)/u,
    ]);
  return { ui, apiE2e, apiSmoke, directStore };
}

/** Classifies the strongest execution route described by closeout evidence. */
export function classifyE2eEvidence({ changedPaths = [], evidence = "" } = {}) {
  const paths = Array.isArray(changedPaths) ? changedPaths.filter((value) => typeof value === "string") : [],
    uiChanged = paths.some((filePath) => UI_PATH.test(filePath)),
    crudWriteChanged = paths.some((filePath) => CRUD_WRITE_PATH.test(filePath)),
    sources = evidenceSources(evidence),
    level = sources.ui ? 3 : sources.apiE2e ? 2 : sources.apiSmoke || sources.directStore ? 1 : 0,
    source =
      level === 3
        ? "real-ui-e2e"
        : level === 2
          ? "api-http-cli-e2e"
          : sources.apiSmoke
            ? "api-smoke"
            : sources.directStore
              ? "direct-db-or-store-only"
              : "none",
    applies = uiChanged || crudWriteChanged,
    warning =
      applies && sources.directStore && !sources.ui && !sources.apiE2e
        ? {
            code: "direct_db_only_e2e_warning",
            severity: "warning",
            message:
              "UI or CRUD write changes cite direct database/store evidence without a real UI or HTTP/CLI end-to-end path.",
          }
        : null;
  return {
    schema: "e2e-evidence-classification/v1",
    level,
    source,
    scope: { uiChanged, crudWriteChanged, applies },
    warning,
  };
}
