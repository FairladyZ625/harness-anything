---
name: task-explainer-html
description: 产出与增量维护任务包中的活解释页 artifacts/explainer.html；按物化模板中的唯一权威注释编写，并消费派工注入的 task-context 因果上下文。Use when a task-bound dispatch requires creating, updating, or freezing the task's living explainer page, or when parsing the injected task-context XML.
---

# 任务活解释页（task-explainer-html）

非 lightweight 在账任务在 `ha task create` 时物化单文件活解释页 `artifacts/explainer.html`；其顶部 HTML 注释是章节、布局与质量要求的唯一权威源，不在本技能另维护副本。

## 编写与生命周期

- 正文保留 `#now`（每轮覆盖当前状态）与 `#timeline`（只追加、最新在上）；按需补充带真实数字与名字的结构/流程/对比图，不画空图。
- 开工读完材料即写初版，有实质进展或转折就增量更新，终态与 `closeout.md` 对齐冻结（不减免 `closeout.md`、`progress`、`fact` 义务）。
- 唯一落点：`artifacts/explainer.html`（单文件内联、浅色、全宽、无 JS 可读）；交付前自检泄漏 grep、数字一致性与无 JS 渲染。

## `<task-context>` 注入规约

派工 mission 注入因果上下文 XML（`8192` 字节预算，权威源码 `packages/daemon/src/daemon-host/dispatch-causal-context.ts`），行导向、标准 XML 实体转义：

- 元素：`work` / `parent` / `decision` / `chosen` / `claims` / `fact` / `goal` / `question` / `redline` / `governs` / `anchored` / `refs` / `omitted`（各行可独立缺失，用 `ref` 属性归属实体）。
- `truncated="yes"` 表示有整行被预算裁掉；`<refs>` 与 `<omitted>` 保留可回查 canonical id，仅在派工授权范围内经 `ha task read-set` / `ha task show` / `ha fact show` / `ha trace` 补读，资料不足时明确上报缺项。
