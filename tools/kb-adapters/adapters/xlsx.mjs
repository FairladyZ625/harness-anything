/**
 * Pluggable Excel (`.xlsx`) & CSV (`.csv`) Schema-card-only ingest adapter (`kb-ingest-adapter/v1`).
 *
 * Implements dec_D75C5F36D3E0C4D2346D4B3961 CH4 / RJ4 HARD INVARIANT:
 * - NEVER converts full spreadsheets into giant Markdown tables!
 * - Preserves immutable `source.xlsx` / `source.csv` bytes intact.
 * - Generates ONLY a thin Schema summary card (`< 8 KiB`):
 *   Sheet names, column names & inferred types, exact row counts, strictly <= 5 sample rows,
 *   core formula descriptions, and explicit readonly source handle directive for deterministic script calculation.
 */
import path from "node:path";
import { readZipEntries } from "../lib/zip.mjs";
import {
  decodeXmlEntities,
  escapeMarkdownCell,
  extractTagText,
  findBalancedElements,
  parseRelationshipsXml,
  parseXmlAttributes,
} from "../lib/xml.mjs";

const XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const CSV_MEDIA_TYPE = "text/csv";
export const EXCEL_DEFAULT_MAX_SAMPLE_ROWS = 5;
export const EXCEL_DEFAULT_MAX_VIEW_BYTES = 8 * 1024;
const MAX_FORMULA_SAMPLES_PER_SHEET = 5;

function colLettersToIndex(ref) {
  const letters = /^([A-Za-z]+)/u.exec(ref)?.[1]?.toUpperCase() ?? "";
  let index = 0;
  for (let i = 0; i < letters.length; i += 1) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, index - 1);
}

function indexToColLetters(index) {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || "A";
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  return findBalancedElements(xml, "si").map((si) => extractTagText(si.innerXml, "t"));
}

function inferCellKind(cell) {
  if (cell.formula) return "formula";
  if (cell.value === "" || cell.value === null || cell.value === undefined) return "empty";
  if (cell.rawType === "b") return "boolean";
  if (cell.rawType === "n" || (cell.rawType === "" && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(cell.value))) {
    return "number";
  }
  if (/^\d{4}-\d{2}-\d{2}/u.test(cell.value)) return "date";
  return "string";
}

function summarizeColumnType(typesSet) {
  const nonEmpty = [...typesSet].filter((t) => t !== "empty");
  if (nonEmpty.length === 0) return "empty";
  if (nonEmpty.length === 1) return nonEmpty[0];
  if (nonEmpty.includes("formula")) return `formula(${nonEmpty.filter((t) => t !== "formula").join("/") || "calc"})`;
  return "mixed";
}

function parseWorksheetXml(sheetName, sheetXml, sharedStrings, maxSampleRows) {
  const sheetDataEl = findBalancedElements(sheetXml, "sheetData")[0];
  const dataXml = sheetDataEl ? sheetDataEl.innerXml : sheetXml;

  let headerRow = null;
  const sampleRows = [];
  let totalDataRows = 0;
  let maxColCount = 0;
  let formulaCount = 0;
  const formulaSamples = [];
  const colTypes = [];

  // Stream through <row ...>...</row> without retaining all 5,000+ rows in memory.
  const rowRegex = /<row\b([^>]*)>([\s\S]*?)<\/row>/gu;
  const cellRegex = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gu;

  for (const rowMatch of dataXml.matchAll(rowRegex)) {
    const rowAttrs = parseXmlAttributes(rowMatch[1]);
    const rowNum = Number(rowAttrs.r ?? "0");
    const rowInner = rowMatch[2];

    const cells = [];
    let implicitCol = 0;
    for (const cellMatch of rowInner.matchAll(cellRegex)) {
      const attrs = parseXmlAttributes(cellMatch[1]);
      const inner = cellMatch[2] ?? "";
      const ref = attrs.r ?? `${indexToColLetters(implicitCol)}${rowNum || 1}`;
      const colIdx = attrs.r ? colLettersToIndex(attrs.r) : implicitCol;
      implicitCol = colIdx + 1;

      const rawType = attrs.t ?? "";
      const fMatch = /<f\b[^>]*>([\s\S]*?)<\/f>/u.exec(inner);
      const formula = fMatch ? decodeXmlEntities(fMatch[1]).trim() : "";

      let value;
      if (rawType === "inlineStr") {
        value = extractTagText(inner, "t");
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/u.exec(inner);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1]) : "";
        if (rawType === "s") {
          value = sharedStrings[Number(rawVal)] ?? rawVal;
        } else if (rawType === "b") {
          value = rawVal === "1" ? "TRUE" : "FALSE";
        } else {
          value = rawVal;
        }
      }

      if (formula) {
        formulaCount += 1;
        if (formulaSamples.length < MAX_FORMULA_SAMPLES_PER_SHEET) {
          formulaSamples.push({ ref, formula: formula.startsWith("=") ? formula : `=${formula}` });
        }
      }

      cells.push({ colIdx, ref, rawType, value, formula });
      if (colIdx + 1 > maxColCount) maxColCount = colIdx + 1;
    }

    if (cells.length === 0) continue;

    if (headerRow === null) {
      headerRow = Array.from({ length: maxColCount }, (_, idx) => `Col_${indexToColLetters(idx)}`);
      for (const cell of cells) {
        if (cell.value.trim()) headerRow[cell.colIdx] = cell.value.trim();
      }
      continue;
    }

    totalDataRows += 1;
    for (const cell of cells) {
      while (colTypes.length <= cell.colIdx) colTypes.push(new Set());
      colTypes[cell.colIdx].add(inferCellKind(cell));
    }

    if (sampleRows.length < maxSampleRows) {
      const rowValues = Array.from({ length: maxColCount }, () => "");
      for (const cell of cells) {
        rowValues[cell.colIdx] = cell.value || (cell.formula ? `=${cell.formula}` : "");
      }
      sampleRows.push(rowValues);
    }
  }

  const columns = Array.from({ length: maxColCount }, (_, idx) => ({
    name: headerRow?.[idx] || `Col_${indexToColLetters(idx)}`,
    type: summarizeColumnType(colTypes[idx] ?? new Set()),
  }));

  return {
    name: sheetName,
    columns,
    totalRows: totalDataRows,
    sampleRows,
    formulaCount,
    formulaSamples,
  };
}

function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && csvText[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim().length > 0)) rows.push(row);
  }
  return rows;
}

function truncateCell(text, maxChars) {
  const clean = escapeMarkdownCell(text);
  return clean.length > maxChars ? `${clean.slice(0, Math.max(1, maxChars - 1))}…` : clean;
}

function renderSchemaCardMarkdown({ title, sourceFilename, sheets, maxCellChars, maxSampleRowsToRender }) {
  const totalRows = sheets.reduce((sum, s) => sum + s.totalRows, 0);
  const totalFormulas = sheets.reduce((sum, s) => sum + s.formulaCount, 0);

  const lines = [
    `# ${title}`,
    "",
    "## Workbook Schema Summary",
    "",
    `- **Readonly Source Handle**: \`${sourceFilename}\` (immutable original preserved; **do NOT estimate from samples — run a deterministic script against \`${sourceFilename}\` for exact calculations**)`,
    `- **Sheets**: ${sheets.length} (${sheets.map((s) => `\`${s.name}\``).join(", ")})`,
    `- **Total Data Rows**: ${totalRows}`,
    `- **Total Formula Cells**: ${totalFormulas}`,
    `- **Sample Cap**: at most ${maxSampleRowsToRender} rows per sheet (full-table Markdown conversion prohibited)`,
  ];

  for (const sheet of sheets) {
    lines.push("", `## Sheet: ${sheet.name}`, "");
    const colSummary = sheet.columns.map((c) => `\`${truncateCell(c.name, 28)}\` (${c.type})`).join(", ");
    lines.push(
      `- **Rows**: ${sheet.totalRows} data rows | **Columns (${sheet.columns.length})**: ${colSummary || "(none)"}`,
    );
    if (sheet.formulaCount > 0) {
      const sampleText = sheet.formulaSamples.map((f) => `\`${f.ref}: ${truncateCell(f.formula, 48)}\``).join("; ");
      lines.push(`- **Formulas (${sheet.formulaCount})**: ${sampleText}`);
    } else {
      lines.push("- **Formulas**: 0");
    }

    const previewRows = sheet.sampleRows.slice(0, maxSampleRowsToRender);
    if (sheet.columns.length > 0 && previewRows.length > 0) {
      lines.push("", `### Sample Rows (first ${previewRows.length} of ${sheet.totalRows})`, "");
      const header = sheet.columns.map((c) => truncateCell(c.name, maxCellChars));
      const sep = sheet.columns.map(() => "---");
      lines.push(`| ${header.join(" | ")} |`);
      lines.push(`| ${sep.join(" | ")} |`);
      for (const row of previewRows) {
        const padded = sheet.columns.map((_, idx) => truncateCell(row[idx] ?? "", maxCellChars));
        lines.push(`| ${padded.join(" | ")} |`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

function buildBoundedSpreadsheetMarkdown(title, sourceFilename, sheets, maxSampleRows, maxBytes) {
  const attempts = [
    { maxCellChars: 36, maxSampleRowsToRender: Math.min(maxSampleRows, EXCEL_DEFAULT_MAX_SAMPLE_ROWS) },
    { maxCellChars: 20, maxSampleRowsToRender: Math.min(maxSampleRows, 3) },
    { maxCellChars: 12, maxSampleRowsToRender: Math.min(maxSampleRows, 2) },
    { maxCellChars: 10, maxSampleRowsToRender: 0 },
  ];
  for (const cfg of attempts) {
    const md = renderSchemaCardMarkdown({
      title,
      sourceFilename,
      sheets,
      maxCellChars: cfg.maxCellChars,
      maxSampleRowsToRender: cfg.maxSampleRowsToRender,
    });
    if (Buffer.byteLength(md, "utf8") <= maxBytes) {
      return md;
    }
  }
  // Ultra-compact fallback for extreme sheet counts: strictly guaranteed <= maxBytes.
  const compactHeader = [
    `# ${title}`,
    "",
    "## Workbook Schema Summary",
    "",
    `- **Readonly Source Handle**: \`${sourceFilename}\``,
    `- **Sheets**: ${sheets.length}`,
    `- **Total Data Rows**: ${sheets.reduce((sum, s) => sum + s.totalRows, 0)}`,
    "",
  ].join("\n");
  let out = compactHeader;
  for (const sheet of sheets) {
    const line = `- **${sheet.name}**: ${sheet.totalRows} rows, ${sheet.columns.length} cols, ${sheet.formulaCount} formulas\n`;
    if (Buffer.byteLength(out + line, "utf8") + 64 > maxBytes) {
      out += "- *(remaining sheets omitted to stay within 8 KiB Schema card budget)*\n";
      break;
    }
    out += line;
  }
  return out;
}

/**
 * Ingest an `.xlsx` buffer into a bounded Schema summary card (`< 8 KiB`, `<= 5` sample rows/sheet).
 */
export function ingestXlsxBuffer(buffer, filename = "workbook.xlsx", options = {}) {
  const maxSampleRows = Math.min(
    EXCEL_DEFAULT_MAX_SAMPLE_ROWS,
    Math.max(1, Number(options.maxSampleRows ?? EXCEL_DEFAULT_MAX_SAMPLE_ROWS)),
  );
  const maxBytes = Math.min(
    EXCEL_DEFAULT_MAX_VIEW_BYTES,
    Math.max(512, Number(options.maxSpreadsheetViewBytes ?? EXCEL_DEFAULT_MAX_VIEW_BYTES)),
  );

  let entries;
  try {
    entries = readZipEntries(buffer);
  } catch (error) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-xlsx/v1",
      code: "kb_ingest_failed",
      message: `Invalid .xlsx archive "${filename}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const workbookXml = entries.get("xl/workbook.xml")?.toString("utf8") ?? "";
  const relsXml = entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8") ?? "";
  const sharedStringsXml = entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const sharedStrings = parseSharedStrings(sharedStringsXml);
  const rels = parseRelationshipsXml(relsXml);

  const sheetSpecs = [];
  if (workbookXml) {
    for (const el of findBalancedElements(workbookXml, "sheet")) {
      const name = el.attrs.name || `Sheet${sheetSpecs.length + 1}`;
      const relId = el.attrs["r:id"] ?? el.attrs.id;
      const rel = relId ? rels.get(relId) : null;
      const target = rel
        ? rel.target.startsWith("xl/")
          ? rel.target
          : path.posix.normalize(path.posix.join("xl", rel.target))
        : `xl/worksheets/sheet${sheetSpecs.length + 1}.xml`;
      if (entries.has(target)) {
        sheetSpecs.push({ name, target });
      }
    }
  }

  if (sheetSpecs.length === 0) {
    const fallbackTargets = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/iu.test(k))
      .sort(
        (a, b) => Number(/sheet(\d+)\.xml$/iu.exec(a)?.[1] ?? "0") - Number(/sheet(\d+)\.xml$/iu.exec(b)?.[1] ?? "0"),
      );
    for (let i = 0; i < fallbackTargets.length; i += 1) {
      sheetSpecs.push({ name: `Sheet${i + 1}`, target: fallbackTargets[i] });
    }
  }

  if (sheetSpecs.length === 0) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-xlsx/v1",
      code: "kb_ingest_failed",
      message: `Invalid .xlsx archive "${filename}": no worksheets found under xl/worksheets/.`,
    };
  }

  const sheets = sheetSpecs.map((spec) =>
    parseWorksheetXml(spec.name, entries.get(spec.target).toString("utf8"), sharedStrings, maxSampleRows),
  );

  const title = path.basename(filename, path.extname(filename)) || "Spreadsheet Workbook";
  const viewMarkdown = buildBoundedSpreadsheetMarkdown(title, "source.xlsx", sheets, maxSampleRows, maxBytes);
  const totalRows = sheets.reduce((sum, s) => sum + s.totalRows, 0);
  const formulaCount = sheets.reduce((sum, s) => sum + s.formulaCount, 0);
  const summary =
    `Excel Schema card for ${filename}: ${sheets.length} sheet(s) (${sheets.map((s) => s.name).join(", ")}), ${totalRows} data rows, ${formulaCount} formulas. Read source.xlsx for exact calculations.`.slice(
      0,
      240,
    );

  return {
    schema: "kb-ingest-adapter/v1",
    ok: true,
    adapterId: "ha-office-xlsx/v1",
    adapterVersion: "1.0.0",
    format: "xlsx",
    title,
    summary,
    sourceFilename: "source.xlsx",
    sourceMediaType: XLSX_MEDIA_TYPE,
    viewMarkdown,
    spreadsheetMeta: {
      sheetCount: sheets.length,
      totalRows,
      maxSampleRows,
      formulaCount,
      fullTableMarkdownProhibited: true,
      sheets: sheets.map((s) => ({
        name: s.name,
        columns: s.columns.map((c) => c.name),
        totalRows: s.totalRows,
        sampleRowCount: s.sampleRows.length,
        formulaCount: s.formulaCount,
      })),
    },
  };
}

/**
 * Ingest a `.csv` buffer into a bounded Schema summary card (`< 8 KiB`, `<= 5` sample rows).
 */
export function ingestCsvBuffer(buffer, filename = "table.csv", options = {}) {
  const maxSampleRows = Math.min(
    EXCEL_DEFAULT_MAX_SAMPLE_ROWS,
    Math.max(1, Number(options.maxSampleRows ?? EXCEL_DEFAULT_MAX_SAMPLE_ROWS)),
  );
  const maxBytes = Math.min(
    EXCEL_DEFAULT_MAX_VIEW_BYTES,
    Math.max(512, Number(options.maxSpreadsheetViewBytes ?? EXCEL_DEFAULT_MAX_VIEW_BYTES)),
  );

  const text = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : Buffer.from(buffer).toString("utf8");
  const rows = parseCsvRows(text);
  const header = rows[0] ?? [];
  const dataRows = rows.slice(1);
  const colTypes = header.map(() => new Set());
  let formulaCount = 0;
  const formulaSamples = [];

  for (let r = 0; r < dataRows.length; r += 1) {
    const row = dataRows[r];
    for (let c = 0; c < header.length; c += 1) {
      const val = (row[c] ?? "").trim();
      const isFormula = val.startsWith("=");
      if (isFormula) {
        formulaCount += 1;
        if (formulaSamples.length < MAX_FORMULA_SAMPLES_PER_SHEET) {
          formulaSamples.push({ ref: `${indexToColLetters(c)}${r + 2}`, formula: val });
        }
      }
      colTypes[c].add(
        inferCellKind({
          rawType: "",
          value: val,
          formula: isFormula ? val : "",
        }),
      );
    }
  }

  const sheet = {
    name: path.basename(filename, path.extname(filename)) || "CSV",
    columns: header.map((name, idx) => ({
      name: name.trim() || `Col_${indexToColLetters(idx)}`,
      type: summarizeColumnType(colTypes[idx] ?? new Set()),
    })),
    totalRows: dataRows.length,
    sampleRows: dataRows.slice(0, maxSampleRows),
    formulaCount,
    formulaSamples,
  };

  const title = path.basename(filename, path.extname(filename)) || "CSV Table";
  const viewMarkdown = buildBoundedSpreadsheetMarkdown(title, "source.csv", [sheet], maxSampleRows, maxBytes);
  const summary =
    `CSV Schema card for ${filename}: ${sheet.columns.length} columns, ${sheet.totalRows} data rows. Read source.csv for exact calculations.`.slice(
      0,
      240,
    );

  return {
    schema: "kb-ingest-adapter/v1",
    ok: true,
    adapterId: "ha-office-xlsx/v1",
    adapterVersion: "1.0.0",
    format: "csv",
    title,
    summary,
    sourceFilename: "source.csv",
    sourceMediaType: CSV_MEDIA_TYPE,
    viewMarkdown,
    spreadsheetMeta: {
      sheetCount: 1,
      totalRows: sheet.totalRows,
      maxSampleRows,
      formulaCount,
      fullTableMarkdownProhibited: true,
      sheets: [
        {
          name: sheet.name,
          columns: sheet.columns.map((c) => c.name),
          totalRows: sheet.totalRows,
          sampleRowCount: sheet.sampleRows.length,
          formulaCount,
        },
      ],
    },
  };
}
