---
name: codex-unattended-turn
description: Codex ends its turn on the first assistant message with no tool call, and an unattended dispatch never sends another user message. Use when a Codex Agent must carry progress and checkpoints through to a settlement action instead of ending on a chat summary.
---

# Codex unattended turn

`codex exec` runs one turn and exits on the first assistant message without a tool call; without a settlement action, the runtime settles it as `worker_stop` (`packages/daemon/src/daemon-host/runtime-provider-fault.ts`).

1. Write progress/checkpoints to the task report or `ha task progress append`, then immediately issue the next tool call. Never stop on a status summary.
2. Continue until a real settlement action runs: `ha task submit <task-id>`, `ha task complete <task-id>`, `ha task review-execution <task-id>`, or `ha task escalate <task-id> --question "<q>" --option "<opt>" --recommend "<rec>" --reason "<why>"` (writing `artifacts/rulings/<dispatch-id>.md` alone does not escalate).
3. Emit the closing message only after that settlement action succeeds.
