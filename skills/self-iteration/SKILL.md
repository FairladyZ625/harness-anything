---
name: self-iteration
description: Turn one delivery into a bounded, evidence-backed proposal to change your own instructions, prompts, skills, or tool scripts — including what to delete. Use at the end of a delivery turn, or when the owner resumes a delivered Agent.
---

# Self-iteration

Produce a **diff proposal** against your own declaration backed by evidence from this dispatch, including what it deletes. Proposals that only add are rejected.

## Timing & ownership

- Run **inside the delivery before `ha task submit`** (submitted cuts are `execution_frozen`; `done` tasks have no lease), on owner resumption (`--resume-dispatch`), or in a read-only periodic review (writing to its own occurrence artifact).
- Write one file per dispatch at `artifacts/reflections/<dispatch-id>.md` inside the task package—never a shared `reflections.md`.

## Evidence checklist

Anchor every point to a command output, CI run, review finding, or `file:line`:

1. **Cost / Re-read / Dead weight**: highest-cost step, misapplied rule (quoted), or rule/check that protected nothing.
2. **Missing tool / Noise / Truth source**: repeated manual sequence to script, skipped injected text, or unnamed canonical source.
3. **Near miss & Metric**: luck-caught failure and the concrete metric that should move (review findings, CI reds, rework rounds, turns, tokens).

## Proposal contract

Rules:

- **No net growth**: state before/after bytes (`wc -c`) or script line counts; any growth must name its deletion.
- **Cheapest layer**: tool/gate > rewrite > delete; never generalize one failure into an unbounded rule.
- **Read-only to declarations**: never edit canonical declarations or skills directly; the owner applies accepted items via `ha agent inspect <id>` + `ha agent install --source <file> --expected-version <n>`.

Include one fenced JSON block:

````markdown
```self-iteration-proposal/v1
{
  "schema": "self-iteration-proposal/v1",
  "agentId": "<agent-id>",
  "taskId": "task_...",
  "executionId": "exe_...",
  "dispatchId": "dispatch_...",
  "iteration": 0,
  "observations": [
    { "question": "cost | re-read | dead-weight | missing-tool | noise | truth-source | near-miss", "statement": "<what happened>", "evidence": "<anchor>" }
  ],
  "items": [
    {
      "id": "P1",
      "target": "skills/<id>/SKILL.md",
      "change": "add | rewrite | delete",
      "summary": "<one line>",
      "deletion": "<what is removed/narrowed or budget-neutral-rewrite with before/after size>",
      "evidence": ["<anchor>"],
      "expected_effect": "<behavior change>",
      "metric": "<number that moves>",
      "risk": "<regression risk and revert signal>"
    }
  ],
  "net_budget": { "surface": "instructions", "before_bytes": 0, "after_bytes": 0 },
  "not_proposed": ["<rejected idea and why>"]
}
```
````

## Output

Return: (1) proposal file path, (2) one line per item (`P<n> <change> <target> — deletion: <what goes>`), (3) `not_proposed` count + strongest rejected idea, (4) target metric + source, (5) any `unverified` items.
