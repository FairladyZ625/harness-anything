# Daily commands

A cheat sheet for the commands you'll reach for most. Add `--json` to any command for structured output.

For the executable Fact → Decision → Task → Fact sequence, use the single
[first closed-loop recipe](02-first-loop.md). This page does not duplicate that
stateful workflow.

## The commands you'll use constantly

| Command | What it does |
|---|---|
| `ha init` | Create the `harness/` ledger layout. Standalone SQLite initializes a private nested Git repository; Fleet materializes the ledger without one. |
| `ha task create --title <title>` | Create a new task package. Add `--work <id>` to file it under a work. |
| `ha task list` | List task packages, with status / search / parent filters. |
| `ha task show <id>` | Show one task with projected status, metadata, hierarchy, relation edges, and fact anchors. |
| `ha task start <id>` | Acquire or reuse the current execution lease. |
| `ha status` | Summarize harness state. |
| `ha check` | Run harness health checks. |
| `ha graph` | Render the relation graph as a self-contained HTML panorama. |

**Organize work**

A _work_ is one root task plus the tasks filed under it. It is the only way to
group tasks; without `--work`, a task stands alone.

```bash
ha work create --title "Login hardening" --decision <decision-id> # an accepted Decision anchors the work
ha task create --work <id> --title "Fix redirect loop"
ha work list                                  # open works with progress; --all for every work
ha work show <id>                             # goal, subtree counts, open tasks
ha agenda --work <id>                         # the agenda narrowed to one work
```

**Check & navigate**

```bash
ha status          # what state am I in?
ha check           # is everything healthy?
ha relation list --entity task/<id>
ha graph           # visualize how it all links
ha doctor          # read-only environment diagnostics
```

## Task worktrees

A task whose output is a repository change gets its own Git worktree the first
time it is started (`ha task start`) or dispatched on a node. Harness manages
it; no worktree command is needed.

- **Name:** branch `<task-id>` in `.worktrees/<task-id>`, so the name never
  depends on the title.
- **Base:** the remote default branch that `origin/HEAD` points to; without a
  remote, the main checkout's current branch. The start receipt names the base.
- **Other tasks:** a task that changes no repository files has no worktree;
  `ha task show` and the GUI task detail show its workspace as the task package
  directory.

Declare in Settings what a fresh worktree needs. Each step is the built-in
adapter `node-modules` or `run: <command>`; steps run once, in order, inside the
worktree, with `HARNESS_TASK_ID`, `HARNESS_WORKTREE` and `HARNESS_REPO_ROOT` set.

```bash
ha settings update --worktree-setup node-modules              # npm workspaces: mirror the root node_modules
ha settings update --worktree-setup "run: uv sync"            # Python (or "run: pip install -e .")
ha settings update --worktree-setup "run: make bootstrap"     # any single command
ha settings update --worktree-setup node-modules --worktree-setup "run: npm run build"  # ordered steps
ha settings update --worktree-setup none                      # no setup
ha settings read                                              # shows worktree.setup
```

`ha init` writes `node-modules` when it detects npm workspaces and says so in
its receipt. The same list appears in the GUI repository settings panel.

If a step fails, the worktree is kept and the start or dispatch is refused. The
message names the step and its log (under the worktree's Git directory,
`harness-setup/step-<n>.log`). Fix the cause and run the same `ha task start`
or dispatch again; only the steps that have not succeeded run again.

Worktrees created before this naming (`codex/<slug>-<id8>`) are renamed once by
`ha task contract migrate --apply`. One with uncommitted changes or a live
worker is left in place and listed for you to handle.

## Start with the built-in identities

Harness ships three general-purpose identities: `worker` implements assigned
work, `reviewer` independently checks a delivery, and `commander` coordinates
tasks and dependencies. All three have empty `skills` and `runtimes` lists:
they bind no provider, model, machine instance, or repository-specific files.
Repository rules and task context come from dispatch.

After configuring a provider and its runtime instance, enable it for the
current repository and dispatch an identity directly:

```bash
ha runtime instance list
ha settings update --runtime-allowed-instance <instance-id>
ha task start <ready-task-id>
ha agent run worker --task <ready-task-id> --instance <instance-id>
ha task dispatch-review <submitted-task-id> --agent reviewer --instance <instance-id>
ha agent run commander --task <planning-task-id> --instance <instance-id> --prompt "Plan the next steps for this repository."
```

Repeat `--runtime-allowed-instance` for every instance the repository should
allow. Start the planning task before dispatching its commander, and use a
submitted task for review. With `--instance` omitted, the existing runtime
selection chooses an
enabled allowed instance and its default model; `--model` selects another
model that instance supports. Add `--dry-run` to preview a dispatch.

To use these identities as the repository's preferred roles:

```bash
ha settings update --roles '{"defaultWorker":"worker","defaultReviewer":"reviewer","defaultCommander":"commander"}'
```

No installation is required for the built-ins. `ha agent list` and
`ha agent inspect` show installed declarations. To customize an identity,
write an `agent-declaration/v1` JSON file and install it with
`ha agent install --source <file>`; an installed declaration with the same id
takes precedence over the built-in. Installation belongs to the selected
repository's ledger, with a materialized view at `harness/agents/<id>.json`;
it is separate from machine-level provider configuration. Existing identities
and role preferences remain in place until you change them.

## Which runtime instance a dispatch uses

An Agent declaration names runtime *kinds* and models, not necessarily a machine
instance. When several enabled instances of one kind can serve the declaration,
dispatch picks one by these keys, in order — the first key that separates two
candidates decides:

1. the declaration's `runtimes` row order (kinds the Agent lists first win);
2. the declaration's `preferredInstances` list, when it names the instance;
3. the model spelling: an instance whose catalog lists the declared model
   verbatim beats one that lists only a different letter case;
4. live session load on this node (spreads work between otherwise equal
   candidates);
5. the repository's `runtime.allowedInstances` order.

`instance` is a hard pin: if that instance is not enabled and compatible,
dispatch fails instead of choosing another one. `preferredInstances` is an
ordered soft preference: it wins when the instance is ready on this node and
otherwise falls through to the remaining candidates, so it never blocks a
dispatch:

```json
{
  "runtimes": [{ "type": "deepseek-harness", "model": "deepseek-v4.1-flash" }],
  "preferredInstances": ["ds-bailian", "ds-harness-api"]
}
```

The dispatch receipt repeats the decision as `runtimeSelection` (`instanceId`,
`basis`, `reason`, `model`). When several compatible instances exist and the
declaration names no preference, `ha agent validate`, `ha agent install`, and
the dispatch itself warn with `agent_runtime_instance_ambiguous`; the dispatch
warning names the instance it actually took, so an unstated choice is visible
before and at the moment it is resolved. Model matching is exact first,
case-insensitive second; the launched model is always the spelling the chosen
instance publishes.

## Upgrade an edge node or source checkout

Upgrade a joined edge node to the center's current build or an explicit ref with one command (with automatic rollback on failure; the GUI exposes the same flow under **Settings → Updates**):

```bash
ha edge upgrade
ha edge upgrade --to <commit-or-ref>
ha edge upgrade --rollback
```

The command reuses `scripts/install-source.{sh,ps1}`, waits for `build_superseded` daemon handoff, and confirms first sync; see [upgrading an edge node](02-edge-join.md#upgrading-an-edge-node-including-offline-centers) for offline-center and pinned-commit procedures.

## Dispatch record retention

Every dispatch writes a full record (a JSONL stream of its transcript) on the
daemon; when the dispatch finishes, the record is archived on that machine.
Two Settings limits decide how long archived records are kept — either one
being exceeded prunes the oldest records, and each can be turned off with 0:

```bash
ha settings update --dispatch-archive-retention-days 60        # default: delete after 60 days; 0 keeps them regardless of age
ha settings update --dispatch-archive-retention-bytes 53687091200  # 50 GiB total cap; 0 (default) sets no size limit
ha settings read                                               # shows settings.dispatchArchive
```

A record's age counts from when its dispatch started, not from the archive
compaction rewrite. Pruning runs when the repository opens on the daemon.
Still-running dispatches are never touched, and archived records named by a
Fact's evidence source are kept. A deleted record simply no longer appears in
history views.

## Publish the task branch

A dispatched worker in that worktree publishes through the daemon, not with a
personal Git login:

```bash
ha task complete <task-id>    # prepare the delivery, review, and completion state
ha task push <task-id> --body-file <path> # create/update the PR with repository-authored Markdown
gh pr checks <task-id> --watch  # block until the PR head's checks settle
```

Direct-push protection limits any push from the worktree to the task's own
branch. The credential is an operator-side setting; failures such as
`runtime_credential_unavailable` and `delivery_publish_failed` are recovered by
the tables in [Server Daemon Operations](../../operations-server-daemon.md).

## The full command surface

This page covers the high-frequency subset on purpose. The authoritative, always-current reference is the CLI itself:

```bash
ha --help              # global help, or: ha help <command>
ha capabilities        # entity operations, input schemas, and examples
```

Deprecated aliases are not documented as alternate workflows; use the forms
shown by current help and by the closed-loop recipe.
