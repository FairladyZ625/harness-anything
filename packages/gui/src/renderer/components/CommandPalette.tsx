import { useEffect, useMemo, useRef, useState } from "react";
import { MagnifyingGlass, ArrowRight } from "@phosphor-icons/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { entityKindAxisVar } from "../graph/kindVisuals.ts";
import { useImeKeyDown } from "./primitives/ime-composition.ts";
import type { PaletteEntry } from "../model/palette-index.ts";

export { buildPaletteIndex } from "../model/palette-index.ts";
export type { PaletteEntry, PaletteRow } from "../model/palette-index.ts";

/**
 * ⌘K 命令面板(REQ-GUI-01):跨实体搜索 + 快速跳转。
 *
 * 纯前端派生:从 tasks/decisions/facts 建索引,typeahead 过滤,Enter 跳转。
 * 不消费任何写 IPC;只触发导航(onSelect ref)。
 * 渲染已加载页的匹配结果;事实仍有后续页时显示搜索范围与续页入口。
 */
export function CommandPalette({
  open,
  entries,
  onSelect,
  onClose,
  factsIncomplete,
  factsLoading,
  factsError,
  onLoadFacts,
}: {
  factsIncomplete?: boolean;
  factsLoading?: boolean;
  factsError?: boolean;
  onLoadFacts?: () => void;
  open: boolean;
  entries: ReadonlyArray<PaletteEntry>;
  onSelect: (ref: string) => void;
  onClose: () => void;
}) {
  // 搜索范围写在提示语里,取自索引里真实存在的种类——不写死「task / decision / fact」。
  const placeholder = `搜索 ${[...new Set(entries.map((entry) => entry.entity))].join(" / ") || "实体"},回车跳转…`;
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
      const frame = requestAnimationFrame(() => inputRef.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [open]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter((e) => e.label.toLowerCase().includes(needle) || e.ref.toLowerCase().includes(needle));
  }, [query, entries]);
  const filtered = useMemo(() => matches, [matches]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 36,
    initialRect: { width: 560, height: 480 },
    overscan: 8,
  });

  useEffect(() => {
    setActiveIdx(0);
  }, [query, entries.length]);

  useEffect(() => {
    if (filtered.length > 0) virtualizer.scrollToIndex(activeIdx, { align: "auto" });
  }, [activeIdx, filtered.length, virtualizer]);

  // 组字守卫:IME 选词期间的 Enter/方向键归输入法,不跳转、不动高亮。
  // 挂在 if (!open) return null 之前:open 切换时 hook 数量恒定(React hooks 规则)。
  const ime = useImeKeyDown((e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => Math.min(i + 1, filtered.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = filtered[activeIdx];
      if (entry) {
        onSelect(entry.ref);
        onClose();
      }
    }
  });

  if (!open) return null;

  return (
    <div
      data-testid="command-palette"
      className="glass-scrim fixed inset-0 z-50 flex items-start justify-center pt-[12vh]"
      onClick={onClose}
    >
      <div
        className="glass glass-overlay w-[560px] max-w-[90vw] overflow-hidden rounded-xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <MagnifyingGlass weight="bold" className="shrink-0 text-text-muted" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={ime.onKeyDown}
            {...ime.compositionProps}
            placeholder={placeholder}
            className="flex-1 bg-transparent text-sm text-text outline-none placeholder:text-text-faint"
          />
          <kbd className="rounded border border-border px-1.5 py-0.5 font-mono ui-micro text-text-faint">ESC</kbd>
        </div>
        <div ref={listRef} className="bounded-content max-h-[60vh] overflow-y-auto py-1">
          {filtered.length === 0 ? (
            <div className="px-3 py-6 text-center ui-meta text-text-faint">无匹配实体</div>
          ) : (
            <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((item) => {
                const entry = filtered[item.index]!;
                return (
                  <button
                    key={entry.ref}
                    onMouseEnter={() => setActiveIdx(item.index)}
                    onClick={() => {
                      onSelect(entry.ref);
                      onClose();
                    }}
                    className={`absolute left-0 top-0 flex w-full items-center gap-2 px-3 py-1.5 text-left cv-auto-2r ${
                      item.index === activeIdx ? "bg-white/10" : ""
                    }`}
                    style={{ height: item.size, transform: `translateY(${item.start}px)` }}
                  >
                    <span
                      className="rounded px-1.5 py-0.5 font-mono ui-micro font-semibold uppercase"
                      style={{
                        color: entityKindAxisVar(entry.entity),
                        background: `color-mix(in oklch, ${entityKindAxisVar(entry.entity)} 12%, transparent)`,
                      }}
                    >
                      {entry.entityLabel ?? entry.entity}
                    </span>
                    <span className="min-w-0 flex-1 truncate ui-meta text-text">{entry.label}</span>
                    {entry.sub && <span className="shrink-0 font-mono ui-micro text-text-faint">{entry.sub}</span>}
                    {item.index === activeIdx && (
                      <ArrowRight weight="bold" className="shrink-0 ui-micro text-text-faint" />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        <div role="status">
          {factsError ? "事实读取失败。" : factsLoading ? "正在加载事实…" : null}
          {factsIncomplete ? (
            <button disabled={factsLoading} onClick={onLoadFacts}>
              搜索仅含已加载事实，加载更多事实
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
