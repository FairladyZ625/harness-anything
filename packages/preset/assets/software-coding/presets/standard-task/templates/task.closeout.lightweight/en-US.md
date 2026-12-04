# Closeout

This file is the fixed skeleton materialized with the task; rewrite each section in place. Submit
reads the prose and never compares headings or rejects retained prompt sentences. A lightweight
closeout answers two things only: what was delivered, and the command that verified it. Fact and
decision bookkeeping is not a completion precondition under this profile; record it as usual when
it happens.

## Summary

Summarize the completed behavior change. The submission freezes machine-derived delivery facts in `commitSha`, `changedFiles`, and, for code cuts, `productionDelta`; refer to those fields instead of hand-copying their values here.

## What Changed

List the concrete changes delivered. Keep this separate from the outcome summary.

## Verification

One test command and its receipt: the command you ran and its result (exit code or pass count). Attach any further applicable checks and accepted residual risks inside this section; this profile carries no separate Residual Risk or Same Mechanism Elsewhere sections.

## 摘要

用中文总结本次交付的行为变化；仅公开 PR 交付（`repository-diff` 且仓库存在托管 origin）必填。

## 验证

用中文列出通过的验证命令与结果；仅公开 PR 交付必填。
