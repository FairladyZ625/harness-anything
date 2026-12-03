# Closeout

这个文件是 issue 时物化的固定骨架，直接改写每一节的内容即可；提交只读取正文，不比较章节标题，也不检查是否还留着提示句。以公开 PR 交付的任务（repository-diff，且仓库有托管 origin）必须填写全部中英双语必填节（`## Summary`、`## What Changed`、`## Verification`、`## 摘要`、`## 验证`）：`ha task submit` 与 PR 正文生成器调用同一个判定，缺任一节即拒绝并给出 closeout 路径。closeout 总结 verdict，但不能替代 fact 账本或 decision/relation。

## Summary

总结完成的行为变化及其意义。submission 会冻结机器派生的交付事实：`commitSha`、`changedFiles`，以及代码 cut 的 `productionDelta.baseSha` / `productionDelta.added` / `productionDelta.deleted`。直接引用这些字段，不要在这里手抄数值。

## What Changed

逐条写这次交付带来的行为变化（不是文件名清单）；按错误语义、唯一路径、删除的旧路径分组更易读。PR 正文的 What Changed 节直接取这里。

## Verification

列出通过的适用检查、Review 结果，以及任何显式晋升的 `F-...` Fact。只有解析出的 completion
契约声明 CI 时才在这里列 CI；Fact 保持可选的 `0..N` 晋升（依据 `dec_mrg3z1we/CH4`、
ADR-0027 D7）。

## Residual Risk

记录已接受的非阻塞风险；若风险会影响后续选择，创建或关联 decision。

## Same Mechanism Elsewhere

把本任务的发现重写成一句关于**机制**的话，去掉调用方、去掉资源类型、去掉症状。
然后拿这句话搜索整个仓库，写下你搜到了什么。

按症状命名的缺陷，永远只能搜到它自己。「首屏慢」会把你带到界面代码然后停在那里；
同一个缺陷按机制命名——「一次读请求的下游调用次数随结果集行数增长」——会把蹲在
服务端的那个兄弟一起捞出来。

三部分都要答：机制句、你怎么搜的、搜到了什么。**「没有别处」是有效答案**，只要它是
诚实的；它比留白有价值，因为它说明这次搜索真的发生过。如果本任务没有改变任何行为，
写清楚这个问题为什么在这里不适用，而不是把这一节删掉。

这是一个问题，不是一个勾选框。用打钩的方式回答它，就把它唯一的作用消掉了。

## 摘要

用中文总结完成的行为变化及其意义；仅公开 PR 交付（`repository-diff` 且仓库存在托管 origin）必填。

## 验证

用中文列出通过的检查命令、结果与评审结论；仅公开 PR 交付必填。
