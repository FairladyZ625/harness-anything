---
name: harness-contributing
description: Contribute a public change to Harness Anything from a GitHub issue through an isolated worktree, scoped tests, manifest-selected gates, a complete PR body, review triage, and maintainer merge. Use when a human or coding agent is preparing or updating a contribution to this repository.
---

# Harness Contributing

This is the executable contribution path for this repository. Start with a
public issue or a maintainer-approved scope, work in one isolated worktree, and
finish with a reviewable pull request. The current
[`tools/gate-manifest.json`](../../tools/gate-manifest.json),
[`package.json`](../../package.json), and
[`pull_request_template.md`](../../.github/pull_request_template.md) remain the
machine-readable authorities they describe; inspect them instead of relying on
remembered job names or template fields.

## Boundary

Use only public repository source, public issue/PR discussion, and evidence a
reviewer may see. Never copy local planning records, generated runtime state,
local agent instructions, credentials, private URLs, or absolute machine paths
into the branch or PR body. Before every commit, inspect the complete staged
diff and confirm every path belongs to the stated public scope.

The contribution scope grants authority to change the stated files and run
local checks. Push the branch or open/update its PR only when the user or
maintainer asked for that external action. No contribution grants authority to
push to `main`, bypass a gate, force-push, or merge. A maintainer owns the final
merge.

> 中文：只使用公开仓库、公开 issue/PR 和 reviewer 可见的证据。不要把本地规划、
> 运行状态、凭证、私有链接或本机绝对路径放进公开 diff 或 PR。贡献者只能提交提案，
> 不能直推或自行合入 `main`。

## Environment and worktree

Node.js 24 or newer and git are required. For a new checkout, run:

```bash
git clone https://github.com/FairladyZ625/harness-anything.git
cd harness-anything
git fetch origin
git status --short --branch
```

Run this version gate as one standalone command before `npm ci`; it exits
nonzero and prints three common activation choices when the active Node is too
old:

```bash
node -e 'const major=Number(process.versions.node.split(".")[0]); if (major < 24) { console.error([`Node.js 24+ required; found ${process.version}.`, "nvm: nvm install 24 && nvm use 24", `Homebrew node@24: brew install node@24 && export PATH="$(brew --prefix node@24)/bin:$PATH"`, "Volta: volta install node@24"].join("\n")); process.exit(1); } console.log(`Node.js ${process.version} satisfies >=24`);'
```

If it fails, use one printed line to activate Node 24, then rerun the same gate
until it exits zero. Stop if the checkout already has changes you do not own.
Do not implement on the primary checkout or shared `main`. From the primary
checkout, create exactly one task worktree from current `origin/main`:

```bash
git worktree add .worktrees/<slug> -b <branch> origin/main
cd .worktrees/<slug>
git merge-base --is-ancestor origin/main HEAD
git rev-list --count origin/main..HEAD
git log --oneline origin/main..HEAD
git status --short --branch
npm ci
```

Replace `<slug>` with a short filesystem-safe scope and `<branch>` with the
public contribution branch, such as `fix/<slug>` or `docs/<slug>`. If either
name already belongs to another worktree, choose a new name; never share that
worktree. `git merge-base --is-ancestor` must exit zero before editing. A newly
created branch should print `0` from `git rev-list` and no commit lines from
`git log`. Any listed commit is already part of the prospective
`origin/main...HEAD` PR delta: continue only when it belongs to the approved
public contribution, and later describe the whole branch delta while clearly
distinguishing those pre-existing commits from the edits made in this run.
Otherwise stop and create a clean worktree or ask the maintainer which branch
scope is intended.

Read the issue and relevant source in this worktree. State, in one sentence,
the problem, allowed change surface, excluded surface, and proof required. Ask
for a maintainer decision rather than guessing when the public issue does not
settle a load-bearing choice.

> 中文：先用单独的一条可执行命令确认 Node 24+，再从最新 `origin/main` 创建独立
> worktree；每个贡献者或 agent 使用自己的 branch/worktree。编辑前列出 ahead
> commit；它们会进入整个 PR diff，不能当作不存在。安装依赖并写清范围后再编辑。

## Make the change and test its surface

Keep the patch to the smallest coherent solution. Inspect nearby code and tests
before adding a new abstraction. Preserve unrelated changes and generated
files.

Every new Node test under `packages/` or `tools/` must:

- have a filename ending in `.test.mjs`, `.test.js`, `.test.ts`, `.spec.mjs`,
  `.spec.js`, or `.spec.ts`; and
- put exactly one of these declarations on line 1:

```js
// harness-test-tier: fast
// harness-test-tier: contract
// harness-test-tier: integration
```

Choose `fast` for pure or near-pure behavior, `contract` for public API/schema
or cross-package contracts, and `integration` for CLI, filesystem, store,
migration, or other slower behavior. The rules are enforced by
[`tools/test-tier-manifest.mjs`](../../tools/test-tier-manifest.mjs); there is no
central file list to edit.

Run changed or newly added fast tests through the repository runner:

```bash
node tools/run-node-tests.mjs --file <repo-relative-test-file>
```

Run the tests affected by the change with the repository runner. Internal remote-pool
dispatch is provided by the private `test-isolation` skill and is not part of this
public contribution skill:

```bash
node tools/run-node-tests.mjs --tier fast
```

`--changed <base>` (default `origin/main`) selects the test files the committed change
itself edits, plus the registered test files whose imports reach a changed source; the
import scan is a heuristic, so use it as the default sweep before handing off. When a
change touches a shared surface — authorization, settings, construction entry points,
protocol, or events — run the owning package's whole tier instead of the scan:

```bash
node tools/run-node-tests.mjs --tier integration --prefix packages/daemon/test
```

Exact files and the other tiers take the same selector:

```bash
node tools/run-node-tests.mjs --file tools/run-node-tests.test.mjs
```

For a docs-only change, run the closest docs checker or checker test if one exists; do
not invent a meaningless test. Always inspect the patch:

```bash
git status --short
git diff --check
git diff --stat
git diff -- <changed-paths>
```

> 中文：测试文件名必须匹配 `.test`/`.spec` 约定，首行必须且只能声明一个
> `fast|contract|integration` tier。内部远端算力池派测由私有 `test-isolation` skill 提供；公开仓本机用
> `node tools/run-node-tests.mjs --tier fast` 运行通用本机测试。改动碰到
> 授权、settings、构造入口、协议、事件这类共享路径时，改用
> `node tools/run-node-tests.mjs --tier integration --prefix packages/<包>/test` 跑所在包整层。docs-only 改动若没有
> 对应行为测试，不要为了凑数新增无意义测试。

## Run local static gates before you push

Do not use `npm run check:local` as the contribution loop, and do not run the
full aggregate merely to approximate GitHub. GitHub CI is authoritative. But a
boundary/vocabulary/dead-export/write-path/complexity red costs an ~11 minute CI
round trip, and those gates read only repository source. Run them locally before
the commit:

```bash
npm run check:static              # the whole static set, ~75s
npm run check:static -- --changed # only gates whose localPathGlobs match the working-tree diff
```

The set is derived from `tools/gate-manifest.json`, not a second checklist: a
gate qualifies when it is `deterministic: true`, PR-visible, `pr-required`, and
neither a test tier, a smoke, nor a release-policy gate. That deliberately leaves
out three things a worker must not run here:

- **Gates that need inputs this machine does not own.** `deterministic: false`
  gates read external APIs, so on a clean worktree they fail with e.g.
  `repository must be provided as owner/name`. Selecting them is what made the
  old local gate command red on unmodified code.
- **Test tiers and smokes.** `test:fast`, `test:contract`, `test:integration`,
  `test:gui` and the package smokes run whole tiers or boot a packaged artifact;
  run only the tests your change affects instead (see above), and let CI own the
  full tiers.
- **Release-policy gates.** `check-package-tarball-exports` alone spends ~99s
  packing tarballs for a verdict a static read cannot give.

`--changed` narrowing is a convenience, not a licence to skip: a gate that
declares no `localPathGlobs` cannot be narrowed and always runs. When the diff
touches a shared surface (protocol, events, authorization, construction
entry points), run the full set and the affected integration files through the
isolated test dispatcher.

To reproduce a specific CI job instead, list its gates and run the job with the
manifest runner. `--workflow-job` runs every selected gate and reports all
failures together; CI omits `--changed` and still runs every command:

```bash
node -e 'const m=require("./tools/gate-manifest.json"); for (const g of m.gates.filter(g=>!g.aggregate)) for (const job of g.executionSurfaces?.rewriteCi?.pullRequestJobs??[]) console.log(`${job}\t${g.id}\t${g.command}\t${(g.consumerScope??[]).join("; ")}`)'
node tools/run-manifest-gates.mjs --workflow-job <job> --changed origin/main
```

`boundaries` is the usual job for public source, tool, and documentation
boundaries. Use the manifest's other current PR jobs when the patch touches
their surface—for example tests, package policy, dependencies/supply chain, or
the GUI. Job-level path selection is conservative: it narrows only when every
changed path matches explicit `localPathGlobs`; an unclassified or mixed surface
runs the complete job. Record every command and result in the PR body, including
a scoped reason for anything not run.

If a `--workflow-job` run reaches `check-github-required-contexts`, the only
failure that may be excluded locally is the exact error
`repository must be provided as owner/name` when no GitHub repository/token
context is available. Preserve that output and rerun with only that gate
excluded:

```bash
node tools/run-manifest-gates.mjs --workflow-job boundaries --changed origin/main --exclude check-github-required-contexts
```

If that exact message is not the sole failure, do not exclude the gate. Never
treat the exclusion as a CI waiver; the required GitHub context must still pass
on the PR. `npm run check:static` needs no such exception because it excludes
every non-deterministic gate by declaration.

> 中文：推送前跑 `npm run check:static`（全套约 75s）或加 `--changed` 只跑与改动
> 相关的门。集合由 `tools/gate-manifest.json` 派生：`deterministic: true`、PR 可见、
> `pr-required`，且不是测试层、smoke 或 release-policy 门。刻意不含三类——需要本机
> 没有的外部输入的 `deterministic: false` 门（它们会在干净 worktree 上报
> `repository must be provided as owner/name`）、整层测试与 smoke、以及打包类
> release-policy 门（仅 `check-package-tarball-exports` 就要约 99s）。`--changed`
> 是便利不是豁免：未声明 `localPathGlobs` 的门无法收窄，永远运行。触碰协议、事件、
> 授权、构造入口这类共享面时跑全套，并按隔离入口点名受影响的 integration 文件。
> 这是 worker 的本地静态门，不是 `check:local`；CI 仍是完整权威。

## Commit with the contributor identity

Confirm the author identity before committing:

```bash
git config --get user.name
git config --get user.email
```

If either is empty or wrong, the contributor must set their own identity before
continuing:

```bash
git config user.name "<your name>"
git config user.email "<your email>"
```

Stage only named contribution paths, recheck the staged patch, and commit:

```bash
git add <changed-paths>
git diff --cached --check
git diff --cached --stat
git diff --cached -- <changed-paths>
git commit -m "<feat|fix|refactor|docs|test|ci>: <concise English summary>"
```

Do not mention an AI author in the commit message. Use the actual human or
agent operator's configured git identity.

## Prepare the PR body

Do this after all contribution commits and after `ha task submit` freezes the
delivery cut. Refresh and synchronize first, then rerun affected tests and
resubmit if a rebase changes the branch:

```bash
git fetch origin
date -u '+%Y-%m-%d %H:%M:%S UTC'
git rebase origin/main
git rev-parse origin/main
git merge-base origin/main HEAD
git status --short --branch
```

If the initial worktree check found approved pre-existing commits, describe the
complete `origin/main...HEAD` delta in the PR body and explicitly separate
those commits from the changes authored in the current run.

The delivery path renders the body; you do not run the renderer yourself. Once
`ha task submit` freezes the cut, `ha task push`, the submit refresh and
terminal settlement all run the same renderer against the live template, the
task closeout and the frozen submission. The generated Delivery Facts block
owns the commit, merge base, changed paths, and production delta. Never
hand-copy those values.

Fill the human-authored closeout sections before submit; the rendered body takes
its Summary, What Changed, Verification and Residual Risk prose from the frozen
closeout. If a later commit changes scope or delta, amend the submission and
push again: the delivery path re-renders the body and replaces the machine block
instead of stacking a second one. To supply repository-authored prose, edit the
rendered body locally and pass it once:

```bash
ha task push <task-id> --body-file /tmp/harness-anything-pr-body.md
```

The daemon re-renders that body too, preserving authored sections while
refreshing the machine facts, governance declaration and Dependency-Change
line.

The renderer owns both language blocks: it appends `# 中文` with `## 摘要` and
`## 验证` (plus optional `## 改动内容` / `## 残余风险`) from the same closeout,
so do not hand-write or paste a Chinese section. The closeout is one document
with both language sections: it must carry `## 摘要` and `## 验证`, because the
renderer rejects an English-only closeout instead of publishing English prose
under Chinese headings. Re-rendering replaces the generated block instead of
stacking a second one.

Governance
Declaration and the Dependency-Change line are required only when their
trigger applies — a manifest-derived protected surface is touched, or a
package manifest or lockfile changes. The renderer also owns both machine
sections: it writes the governance declaration from ledger authorization and
derives `Dependency-Change:` from the frozen cut's package manifests and
lockfile using the same predicate G31 applies; the closeout cannot supply or
override it. When the cut touches no dependency surface the template's `none`
sentinel stays. Do not hand-delete or hand-edit either one. Do not claim CI,
human review, or a test that has not happened.

Reference the public issue number in the Summary section, for example
`#1234`. Never put a private task ID, local planning ID, or private evidence
path in the public PR body.

In Verification, record a command only when its exact command exited zero,
either because you ran it directly or because the manifest runner printed
that command and reported it passed. A passing current `boundaries` job
indirectly runs `npm run harness:check-import-boundaries`,
`npm run harness:scan-forbidden-symbols`,
`npm run harness:check-private-boundary`,
`npm run harness:check-implementation-contracts`,
`npm run harness:check-schema-contracts`, and
`npm run harness:check-legacy-intake-readiness`; list anything else that was
not run with a reason.

Do not calculate or hand-copy production delta into the body. The submission
freezes G33's result for its delivery commit; the PR renderer inserts it, and
the PR workflow independently runs G33 against the current delivery diff.

Preflight the completed body through the same entry CI uses. It derives the
complete gate set from `.github/workflows/pr-body.yml` and
`tools/gate-manifest.json`, runs every gate even after an earlier one fails, and
prints one summary with every failure and its fix hint:

```bash
npm run check:pr-body -- --body-file /tmp/harness-anything-pr-body.md
```

Pass `--base <ref>` when `origin/main` is not the intended comparison; the entry
always inspects the current checkout HEAD and has no `--head` option. Use
`--pr <number>` to read the body and comparison base from a hosted pull request.
The old practice of running `check-pr-body.mjs` and then only the `pr-body-lint`
job is gone: it skipped the governance, production-delta, evidence and dependency
declarations until CI exposed them one at a time.

For a manual merge train, combine the member bodies first and run the same
preflight on the result:

```bash
node tools/gates/combine-pr-bodies.mjs --pr <number> --pr <number> > /tmp/harness-anything-train-body.md
npm run check:pr-body -- --body-file /tmp/harness-anything-train-body.md
```

The combiner aggregates each member's Dependency-Change, Event-Migration,
governance declaration and required prose sections, and preserves evidence
claims. It fails closed when the members disagree on a single-valued declaration
(for example two different event migrations) instead of picking one silently.
Queue-managed merge groups decide their own body after task_f8d4c881 lands; this
generator serves manual trains and single-PR refreshes.

[`references/example-pr-body.md`](references/example-pr-body.md) is a completed
docs-only example that exercises every section. It is a fixture, not a template:
always copy the live repository template for a real PR.

> 中文：task submit 冻结交付 cut 后，PR body 由交付路径自动渲染（`ha task push`、submit 刷新与结算
> 共用同一个 renderer），不需要手工运行；不得手抄或重算 SHA、基线、文件清单和 production delta。
> PR body 按模板填写人写的节；renderer 同时生成 `# 中文` 的 `## 摘要`/`## 验证` 等节；closeout 是
> 同一份文档，必须带 `## 摘要` 与 `## 验证`，只有英文的 closeout 会被拒绝，不会把英文塞进中文标题下。
> 手写或补粘贴的中文段会被下次渲染替换。治理声明按台账授权生成，`Dependency-Change:` 按冻结
> cut 的 package manifest 与 lockfile 派生（与 G31 同一判定），都不要手工删除或改写。预检统一用
> `npm run check:pr-body -- --body-file <path>`：它按 workflow 与 gate-manifest 派生全部正文检查，
> 逐项跑完再汇总，不再分几条命令逐项暴露。手工合体列车先用 `tools/gates/combine-pr-bodies.mjs`
> 汇总各 PR 的声明与必需节，再对生成物跑同一入口。外部贡献者在 Summary 里引用公开 issue 号，不要放私有 ID。Verification
> 只记录直接通过、或由 runner 明确打印并通过的命令，其余写明未运行与原因。不得把未发生
> 的 CI、人工 review 或测试写成已完成。

## Push and open the PR

This section is the external-contributor path: it uses the contributor's own
Git credentials. A different model exists for dispatched, task-bound workers in
a registered Harness workspace — they publish the branch through the daemon with
`ha task push <task-id>`, which renders the PR body from the frozen cut and
creates or updates the PR, with direct-push
protection limiting any push to the task's own branch. Read hosted checks and
failure logs directly with the hosting platform CLI and your own platform
credentials. If your session runs as such a worker, use those publishing
commands instead of this section; see
[Task branch publishing](../../docs-release/operations-server-daemon.md#task-branch-publishing-and-direct-push-protection).

Push only the contribution branch to a remote where the contributor has write
access:

```bash
git push -u <write-remote> HEAD
```

With an authenticated GitHub CLI, open the PR against the canonical `main`:

```bash
gh auth status
gh pr create --repo FairladyZ625/harness-anything --base main --head <github-user>:<branch> --title "<PR title>" --body-file /tmp/harness-anything-pr-body.md
```

If the branch is in the canonical repository rather than a fork, use
`--head <branch>`. Save the PR URL. Update the body rather than replacing it
with a shorter hand-written summary when later commits change scope or delta.

## Review and merge

Watch the protected checks and read the actual failure output:

```bash
gh pr view <pr-number> --repo FairladyZ625/harness-anything --json mergeable,mergeStateStatus
gh pr checks <pr-number> --repo FairladyZ625/harness-anything --watch
gh pr view <pr-number> --repo FairladyZ625/harness-anything --comments
```

Resolve a `DIRTY`/`CONFLICTING` merge state before waiting for checks: GitHub
does not run pull_request workflows for a conflicting PR, so no checks is not
evidence of a pending run.

Triage every concrete reviewer or bot finding. Before merge, each P0/P1/P2
finding must be fixed, explained as a false positive, deferred with an owner and
reason, or left explicitly blocking. For a fix, edit the same worktree, rerun
the smallest proving test and affected manifest jobs, make another prefixed
commit, push normally, and update the PR body. Never
force-push to escape a failed check.

External contributors and their agents stop after the PR is green, current,
conflict-free, and fully reviewed. When the repository is eligible for GitHub's
merge queue, the maintainer enqueues one or more reviewed PRs with:

```bash
node tools/pr-merge.mjs <pr-number> [<another-pr-number> ...]
```

The helper validates each current head, enables merge-commit auto-merge, waits
for GitHub's merge queue, and then runs the existing cleanup and ledger
annotation. The temporary merge-group ref runs the same required checks;
body-only checks reuse each source PR's existing declaration. Do not squash,
rebase-merge, direct-push, or use an admin bypass. The hosted queue must be
enabled by the owner on an eligible organization-owned repository before this
step is used.

> 中文：逐条处理 CI、human review 和 bot comment；P0/P1/P2 必须完成 triage。
> 外部贡献者或 agent 在 PR 全绿、无冲突、review 完成后停下；仓库由 owner 启用
> hosted merge queue 且满足 GitHub 资格后，maintainer 运行
> `node tools/pr-merge.mjs <pr-number> [<another-pr-number> ...]` 入队。该命令启用
> merge-commit auto-merge，等待队列逐个报告合入，再完成分支清理和台账补记。
> hosted queue 尚未启用或仓库不具备资格时，不得把普通 merge commit 当作本流程的替代；交由
> owner/CEO 按上线步骤处理。不得 squash、rebase merge、直推或 admin bypass。

## Agent contributor notes

An agent follows the same path and evidence standard as a human. It must keep
the declared scope visible, preserve unrelated work, show exact commands and
results, and leave external actions such as pushing or opening a PR within the
user's granted authority. It must not report human review, Dashboard
confirmation, release readiness, or merge approval on anyone else's behalf.

Before handoff, report:

- what changed and what stayed out of scope;
- exact tests and manifest jobs run, with pass/fail results;
- commands not run and the scoped reason;
- the frozen submission facts and PR-body preflight result;
- open findings, residual risk, and the files needing human attention; and
- that merge remains maintainer-owned.

> 中文：agent 必须保留无关改动、如实报告命令结果，且不能替人声称人工确认、发布
> 就绪或合入批准。handoff 要写清改动、验证、未跑项、风险和 maintainer 合入边界。
