---
name: harness-gui
description: Develop or review Harness Anything GUI pages and shared components using its existing design system, entity navigation, motion preferences, and background Electron verification. Use for packages/gui work and GUI-specific agent missions.
---

# Harness GUI development

Start from the existing product: read the target page, `packages/gui/README.md`, `packages/gui/src/renderer/components/primitives`, and `packages/gui/component-catalog.html` (plus any workspace GUI design standard). User-approved interaction changes take precedence over older examples.

## Shared boundaries & density

- **Own behavior in primitives**: Pages compose domain data/actions; shared primitives own sizing, overflow, focus, and motion. Fix repeated issues at the primitive boundary and migrate real consumers in the same change—never keep a second implementation.
- **Entity & record contracts**: Use `EntityRefLink` with the real navigation callback (preserve full canonical ref when shortened; never infer entity kinds). Use shared ID/record layouts, status vocabulary, time formatters, and controls—no page-local colors, raw timestamps, or duplicate buttons.
- **Density & empty states**: Fit layout density to the task (documents get reading width; directories get scanning density; respect user-resized splits; never shrink typography to fake density). Keep explicit monitoring surfaces (e.g. WIP `0 / limit`) visible when empty, and distinguish loading, stale, empty, and error states.

## Bounded content & page regions

- **Long surfaces**: Wrap documents, logs, review prose, timelines, and file previews in `BoundedContent` using `--long-content-cap` (`55cqb` of `content-viewport`)—no page-local px/rem height caps and no forced empty panels for short content. Keep headers/toolbars outside the vertical scroll area; scroll wide tables/code horizontally inside their column.
- **Document viewers**: Reuse `DocReader`, `MarkdownDocument`, `BinaryDocumentPreview`, and `DocumentFrame` (exercised in `ComponentCatalog.tsx`); never mount independent Markdown renderers.
- **Route regions**: Implement layout directly in the route body via `PageRegions`, `Region` / `RegionDragHandle`, and `SplitDivider` / `ColumnResizeHandle` (the standalone workbench is removed). Persist region order/orientation/ratios by connection + repository + page slot, keep 2–4px seams with 12px divider hit targets, and verify `1440` and `1120` viewports.

## Interaction & compositor hygiene

- **Navigation & controls**: Use preview drawers when surrounding context matters and full detail when processing one entity; keep inline relationship graph exploration and viewport state intact. Follow existing motion/reduced-motion preferences, manage modal focus cleanly, name icon-only buttons, and use shared compact desktop sizing (24px small / 28px standard; `>= 40px` real boxes only for coarse pointers).
- **Compositor-only animations**: Infinite `@keyframes` must animate only `transform`, `opacity`, or SVG `stroke-dashoffset`—never `box-shadow`, `filter`, or layout dimensions (invalidates `backdrop-filter` caches and spikes Chromium GPU). Use static `box-shadow`/border with animated `transform`/`opacity` for glow; use analytical `radial-gradient` + `contain: strict; transform: translate3d(0, 0, 0); pointer-events: none` for `.aurora`; set `backdrop-filter: none` on sub-controls inside `.glass`.

## Verification

- Verify changed contracts with focused behavior tests and applicable GUI checks; prove layout with measured container/window geometry (not class names alone), covering light/dark, narrow viewports, and keyboard paths when touched.
- Run Electron verification headless/hidden with an ephemeral Chromium profile outside task artifacts and Playwright/CDP input—never call `show`/`focus`/`bringToFront`, hijack user input, or mutate the system clipboard.
- Report changed shared contracts, migrated consumers, removed old code, commands/results, and any unverified behavior.
