const UI_PATH = /^packages\/gui\/src\/(?:renderer|main|preload)\//u;
const BACKEND_PATH = /^packages\/(?:application|daemon|storage|kernel)\/src\/.*\.(?:ts|tsx|mjs)$/u;
const TEST_PATH = /\/(?:__tests__|tests?|testing|fixtures|__mocks__)\/|\.(?:test|spec|fixture|mock|d)\.[^/]+$/u;
const READ_PATH = /\/(?:queries|read-models?)\/|-(?:read|reader|query|selection|types)\.[^/]+$/u;
const WRITE_PATH =
  /\/commands\/|(?:\/|-)(?:create|update|delete|archive|restore|mutation|action|actions|transition|transitions|write|append|publish|crud|store|repository)(?:-|\.)/u;

const OUTCOME = /\b(?:passed|passing|asserted|verified|confirmed|exit(?: code)?\s*[:=]?\s*0)\b|通过|断言|核验/iu;
const UNEXECUTED =
  /\b(?:not (?:run|executed|tested|passing|verified)|did not (?:run|pass)|pending|planned|cancelled)\b|(?<!\b0 )\b(?:skipped|failed|fail)\b(?!\s*[:=]?\s*0\b)|未(?:跑|运行|执行|通过)|跳过|待(?:测|验证)|失败/iu;
const MOCK = /\b(?:mocks?|mocked|mocking|stubs?|stubbed)\b|模拟|替身/iu;
const MOCK_TARGET = /\b(?:api|ui|http|cli|ipc|gateway|server|route|store|repository|database|sql|unit)\b|数据库/iu;
const GUI_SUITE = /\btest:gui:e2e\b/iu;
const GUI_DRIVER = /\b(?:playwright|cdp|electron)\b|真实\s*UI/iu;
const GUI_ACTION = /\b(?:click(?:ed|s)?|fill(?:ed|s)?|typed|submitted|navigated)\b|点击|填写|提交|打开/iu;
const HTTP_OR_CLI = /\b(?:https?|rest|cli|command[ -]line|curl)\b|命令行/iu;
const END_TO_END = /\b(?:e2e|end[ -]to[ -]end)\b|端到端/iu;
const SMOKE = /\bsmoke\b|冒烟/iu;
const CURL = /\bcurl\s+https?:\/\//iu;
const DIRECT_STORE =
  /\binsert\s+into\b|\bdirect(?:ly)?\b.{0,45}\b(?:database|db|store|sqlite|postgres(?:ql)?)\b|\b(?:database|sql)\s+(?:insert|seed)\b|\b(?:db|store|repository)\.(?:exec|insert|upsert|update|delete|save)\b|\b(?:in[ -]memory store|unit test.{0,70}\b(?:store|repository|sqlite|database))\b|直(?:接|连).{0,24}(?:数据库|插库)|纯插库|内存\s*store/iu;

/** Reads the authored Verification records from rendered PR bodies. */
export function readVerificationEvidence(body) {
  const lines = [];
  let verification = false;
  let fence = null;
  for (const line of body.replace(/<!--[\s\S]*?(?:-->|$)/gu, "").split(/\r?\n/u)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence !== null) {
      if (delimiter?.[1].startsWith(fence) && !delimiter[2].trim()) fence = null;
      continue;
    }
    if (delimiter !== null) {
      fence = delimiter[1];
      continue;
    }
    const heading = /^ {0,3}(#{1,2})[ \t]+(.+?)[ \t]*#*[ \t]*$/u.exec(line);
    if (heading !== null) verification = heading[1] === "##" && /^(?:verification|验证)$/iu.test(heading[2].trim());
    else if (verification) lines.push(line);
  }
  return lines.join("\n");
}

function evidenceSources(evidence) {
  const records = typeof evidence === "string" ? evidence.split(/\r?\n/u) : [];
  const executed = records.filter((line) => OUTCOME.test(line) && !UNEXECUTED.test(line) && !MOCK.test(line));
  return {
    ui: executed.some((line) => GUI_SUITE.test(line) || (GUI_DRIVER.test(line) && GUI_ACTION.test(line))),
    apiE2e: executed.some((line) => HTTP_OR_CLI.test(line) && END_TO_END.test(line) && !SMOKE.test(line)),
    apiSmoke: executed.some((line) => SMOKE.test(line) || CURL.test(line)),
    directStore: records.some((line) => DIRECT_STORE.test(line) || (MOCK.test(line) && MOCK_TARGET.test(line))),
  };
}

/** Classifies the strongest execution route reported in Verification for the selected diff. */
export function classifyE2eEvidence({ changedPaths = [], evidence = "" } = {}) {
  const paths = Array.isArray(changedPaths)
    ? changedPaths.filter((file) => typeof file === "string" && !TEST_PATH.test(file))
    : [];
  const uiChanged = paths.some((file) => UI_PATH.test(file));
  const crudWriteChanged = paths.some(
    (file) => BACKEND_PATH.test(file) && !READ_PATH.test(file) && WRITE_PATH.test(file),
  );
  const applies = uiChanged || crudWriteChanged;
  const { ui, apiE2e, apiSmoke, directStore } = evidenceSources(evidence);
  const [level, source] = ui
    ? [3, "real-ui-e2e"]
    : apiE2e
      ? [2, "api-http-cli-e2e"]
      : apiSmoke
        ? [1, "api-smoke"]
        : directStore
          ? [1, "direct-db-or-store-only"]
          : [0, "none"];
  const warning =
    applies && directStore && level < 2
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
