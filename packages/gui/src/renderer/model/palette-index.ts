import type { TaskRow } from "./types.ts";
import { isWorkContainer } from "./work-collections.ts";

export interface PaletteEntry {
  ref: string;
  label: string;
  sub?: string;
  /** 实体种类:内建 kind 或已注册 kind 读面上声明出来的 kind,没有清单。 */
  entity: string;
  entityLabel?: string;
}

export interface PaletteRow {
  ref: string;
  label: string;
  sub?: string;
  entity: string;
}

export function buildPaletteIndex(
  tasks: ReadonlyArray<Pick<TaskRow, "taskId" | "title" | "taskClass" | "workId"> & { coordinationStatus?: string }>,
  decisions: ReadonlyArray<{ decisionId: string; title: string; state?: string }>,
  facts: ReadonlyArray<{ anchor: string; taskId?: string; text: string; category?: string; archived?: boolean }>,
  extra: ReadonlyArray<PaletteRow> = [],
): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  for (const t of tasks) {
    entries.push({
      ref: `task/${t.taskId}`,
      label: t.title,
      sub: t.coordinationStatus,
      entity: "task",
      ...(isWorkContainer(t) ? { entityLabel: "[work]" } : {}),
    });
  }
  for (const d of decisions) {
    entries.push({ ref: `decision/${d.decisionId}`, label: d.title, sub: d.state, entity: "decision" });
  }
  for (const f of facts) {
    entries.push({
      ref: f.anchor.startsWith("fact/") ? f.anchor : `fact/${f.anchor}`,
      label: f.text,
      sub: f.archived ? `已归档 · ${f.category ?? ""}` : f.category,
      entity: "fact",
    });
  }
  for (const row of extra) entries.push({ ...row });
  return entries;
}
