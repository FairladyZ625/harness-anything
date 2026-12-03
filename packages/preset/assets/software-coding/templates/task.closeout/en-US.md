# Closeout

This file is the fixed skeleton materialized with the task; rewrite each section in place. Submit
reads the prose and never compares headings or rejects retained prompt sentences. A public PR
delivery (repository-diff on a repository with a hosting origin) must author all required bilingual
sections (`## Summary`, `## What Changed`, `## Verification`, `## 摘要`, and `## 验证`):
`ha task submit` and the PR body renderer call the same judgment, so any missing section is
refused at submit with the closeout path. Closeout
summarizes the verdict, but it does not replace the fact ledger or decision/relation records.

## Summary

Summarize the completed behavior change and why it matters. The submission freezes machine-derived delivery facts in `commitSha`, `changedFiles`, and, for code cuts, `productionDelta.baseSha` / `productionDelta.added` / `productionDelta.deleted`. Refer to those fields instead of hand-copying their values here.

## What Changed

List the behavior changes this delivery makes (not a file inventory); group by concern when it helps. The PR body's What Changed section is taken from here verbatim.

## Verification

List passing applicable checks, the Review result, and any explicitly promoted
`F-...` Facts. CI belongs here only when the resolved completion contract
declares it; Facts remain optional `0..N` promotions (dec_mrg3z1we/CH4;
ADR-0027 D7).

## Residual Risk

Record accepted non-blocking risks; if a risk affects later choices, create or relate a decision.

## Same Mechanism Elsewhere

State what this task found as one sentence about a **mechanism**, with the
caller, the resource type, and the symptom stripped out. Then search the
repository for that sentence and write down what came back.

A defect named after where it surfaced only ever finds itself. "The first paint
is slow" searches the interface code and stops there. The same defect named
after its mechanism — "one read request's downstream call count grows with the
size of its result set" — finds the sibling sitting in the server.

Answer all three parts: the mechanism sentence, how you searched for it, and
what you found. "Nothing else" is a valid answer when it is the honest one, and
it is worth more than silence because it says the search happened. If this task
changed no behavior, say why the question does not apply here instead of
deleting the section.

This is a question, not a checkbox. Answering it with a tick mark defeats the
only thing it is for.

## 摘要

用中文总结完成的行为变化及其意义；仅公开 PR 交付（`repository-diff` 且仓库存在托管 origin）必填。

## 验证

用中文列出通过的检查命令、结果与评审结论；仅公开 PR 交付必填。
