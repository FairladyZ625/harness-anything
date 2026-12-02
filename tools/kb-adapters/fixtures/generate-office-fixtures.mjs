/**
 * Deterministic synthetic Office fixture generator (`.docx`, `.pdf`, `.pptx`, `.xlsx`, `.csv`).
 *
 * Produces real, spec-compliant binary files using pure Node.js (`node:zlib`) with zero
 * external binary or npm dependencies:
 * - `.docx`: multi-level headings (`#`, `##`, `###`), regular table, embedded valid 1x1 PNG, and Word comments.
 * - `.pdf`: 3-page PDF 1.4 with FlateDecode compressed streams, `/Info` title, and valid xref table.
 * - `.pptx`: 3-slide presentation with titles, bullet points, embedded PNG, and Speaker Notes.
 * - `.xlsx`: 5,000-row multi-sheet workbook with real Excel formulas (`=C2*D2`, `=SUM(...)`, `=AVERAGE(...)`).
 * - `.csv`: 5,000-row tabular CSV matching the Excel schema test case.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { createZipBuffer } from "../lib/zip.mjs";
import { encodeXmlEntities } from "../lib/xml.mjs";

// Valid 1x1 blue PNG (68 bytes).
export const SAMPLE_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

/** Build a real `.docx` binary Buffer with headings, table, embedded PNG image, and comments. */
export function buildSampleDocxBuffer() {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Constitutional Library Architecture Spec</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>This specification defines Document Bundle invariants for dual-scope knowledge storage.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>Format Routing Matrix</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Format</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Derived View</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Original Retained</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Word (.docx)</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Headings + Tables + Comments Appendix</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>source.docx</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Excel (.xlsx)</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Schema Card Only (&lt;8 KiB)</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>source.xlsx</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading3"/></w:pPr>
      <w:r><w:t>Embedded Topology Diagram</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Figure 1 illustrates shell-core separation across ingest adapters.</w:t></w:r>
      <w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/topology.png"/>
</Relationships>`;

  const commentsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:comment w:id="1" w:author="Reviewer A" w:date="2026-11-26T10:00:00Z">
    <w:p><w:r><w:t>Confirm Excel never dumps full tables into view.md.</w:t></w:r></w:p>
  </w:comment>
  <w:comment w:id="2" w:author="Reviewer B" w:date="2026-11-26T11:30:00Z">
    <w:p><w:r><w:t>Verify embedded PNG assets land under assets/ with SHA-256 verification.</w:t></w:r></w:p>
  </w:comment>
</w:comments>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>
</Types>`;

  return createZipBuffer([
    { name: "[Content_Types].xml", data: contentTypes },
    { name: "word/document.xml", data: documentXml },
    { name: "word/_rels/document.xml.rels", data: relsXml },
    { name: "word/comments.xml", data: commentsXml },
    { name: "word/media/topology.png", data: SAMPLE_PNG_BYTES },
  ]);
}

function escapePdfString(text) {
  return String(text).replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
}

/** Build a real multi-page PDF 1.4 binary Buffer with FlateDecode compressed content streams. */
export function buildSamplePdfBuffer(
  options = {
    title: "Production Incident Runbook",
    pages: [
      ["Production Incident Runbook", "Page 1: Triage Checklist and Escalation Matrix for Writer Epoch Locks."],
      [
        "Page 2: Failover Recovery Procedure",
        "Verify replica watermark parity before promoting standby PostgreSQL primary.",
      ],
      ["Page 3: Postmortem Audit Trail", "Record readRefs evidence digests and archive immutable diagnostic bundles."],
    ],
  },
) {
  const objects = [];
  const addObj = (bodyBuf) => {
    objects.push(bodyBuf);
    return objects.length;
  };

  // Reserve slots 1 (Catalog) and 2 (Pages)
  addObj(Buffer.alloc(0));
  addObj(Buffer.alloc(0));
  const fontId = addObj(Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", "latin1"));
  const infoId = addObj(Buffer.from(`<< /Title (${escapePdfString(options.title)}) >>`, "latin1"));

  const pageIds = [];
  for (const pageLines of options.pages) {
    const ops = ["BT", "/F1 12 Tf", "72 720 Td", "16 TL"];
    for (let i = 0; i < pageLines.length; i += 1) {
      ops.push(i === 0 ? `(${escapePdfString(pageLines[i])}) Tj` : `T* (${escapePdfString(pageLines[i])}) Tj`);
    }
    ops.push("ET");
    const compressed = deflateSync(Buffer.from(ops.join("\n"), "utf8"));
    const contentId = addObj(
      Buffer.concat([
        Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, "latin1"),
        compressed,
        Buffer.from("\nendstream", "latin1"),
      ]),
    );
    const pageId = addObj(
      Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
        "latin1",
      ),
    );
    pageIds.push(pageId);
  }

  objects[0] = Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1");
  objects[1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`,
    "latin1",
  );

  const chunks = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  const offsets = [0];
  let cursor = chunks[0].length;

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(cursor);
    const head = Buffer.from(`${i + 1} 0 obj\n`, "latin1");
    const tail = Buffer.from("\nendobj\n", "latin1");
    const part = Buffer.concat([head, objects[i], tail]);
    chunks.push(part);
    cursor += part.length;
  }

  const xrefOffset = cursor;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefLines.join("") + trailer, "latin1"));

  return Buffer.concat(chunks);
}

/** Build a real 3-slide `.pptx` binary Buffer with text frames, Speaker Notes, and embedded PNG. */
export function buildSamplePptxBuffer() {
  const slides = [
    {
      title: "HA Knowledge Base Architecture",
      bullets: ["Dual-scope physical isolation: local-private vs center-shared", "Zero 500-token mechanical chunking"],
      notes: "Emphasize that local-private never enters Fleet replication streams.",
      hasImage: true,
    },
    {
      title: "Document Bundle Design",
      bullets: [
        "Immutable source.<ext> blob retained with SHA-256",
        "Derived view.md optimized for strong-model reading",
      ],
      notes: "Mention on-demand single-page PNG inspection via --page N --mode image.",
      hasImage: false,
    },
    {
      title: "Offline Retrieval Evaluation",
      bullets: [
        "Fixed-denominator 60-query sanitized benchmark",
        "Semantic slot activates only if synonym miss rate > 10%",
      ],
      notes: "Walk through stale poisoning guard = 0% false recall requirement.",
      hasImage: false,
    },
  ];

  const entries = [
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
</Types>`,
    },
    {
      name: "ppt/presentation.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    ${slides.map((_, idx) => `<p:sldId id="${256 + idx}" r:id="rIdSld${idx + 1}"/>`).join("\n    ")}
  </p:sldIdLst>
</p:presentation>`,
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${slides.map((_, idx) => `<Relationship Id="rIdSld${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`).join("\n  ")}
</Relationships>`,
    },
    { name: "ppt/media/arch-diagram.png", data: SAMPLE_PNG_BYTES },
  ];

  slides.forEach((slide, idx) => {
    const num = idx + 1;
    const blipXml = slide.hasImage ? `<p:pic><p:blipFill><a:blip r:embed="rIdImg1"/></p:blipFill></p:pic>` : "";
    entries.push({
      name: `ppt/slides/slide${num}.xml`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>${encodeXmlEntities(slide.title)}</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody>${slide.bullets.map((b) => `<a:p><a:r><a:t>${encodeXmlEntities(b)}</a:t></a:r></a:p>`).join("")}</p:txBody>
    </p:sp>
    ${blipXml}
  </p:spTree></p:cSld>
</p:sld>`,
    });
    entries.push({
      name: `ppt/slides/_rels/slide${num}.xml.rels`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${num}.xml"/>
  ${slide.hasImage ? `<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/arch-diagram.png"/>` : ""}
</Relationships>`,
    });
    entries.push({
      name: `ppt/notesSlides/notesSlide${num}.xml`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>${encodeXmlEntities(slide.notes)}</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:notes>`,
    });
  });

  return createZipBuffer(entries);
}

/**
 * Build a real 5,000-row multi-sheet `.xlsx` binary Buffer with Excel formulas (`=C2*D2`, `=SUM(...)`, `=AVERAGE(...)`).
 */
export function buildLargeFormulaXlsxBuffer(rowCount = 5000) {
  const sharedStrings = [
    "SKU",
    "Region",
    "Quantity",
    "UnitPrice",
    "TotalAmount",
    "Metric",
    "Value",
    "North",
    "South",
    "East",
    "West",
    "GrandTotalRevenue",
    "AverageUnitPrice",
    "TotalUnitsSold",
  ];
  const regions = [7, 8, 9, 10]; // indices into sharedStrings

  const ledgerRows = [
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c></row>`,
  ];
  let grandTotal = 0;
  let totalUnits = 0;
  let sumUnitPrice = 0;

  for (let i = 1; i <= rowCount; i += 1) {
    const r = i + 1;
    const qty = (i % 25) + 1;
    const price = 10 + (i % 90);
    const total = qty * price;
    grandTotal += total;
    totalUnits += qty;
    sumUnitPrice += price;
    const regionIdx = regions[i % regions.length];
    ledgerRows.push(
      `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>SKU-${String(i).padStart(5, "0")}</t></is></c><c r="B${r}" t="s"><v>${regionIdx}</v></c><c r="C${r}"><v>${qty}</v></c><c r="D${r}"><v>${price}</v></c><c r="E${r}"><f>C${r}*D${r}</f><v>${total}</v></c></row>`,
    );
  }

  const lastRow = rowCount + 1;
  const avgPrice = (sumUnitPrice / rowCount).toFixed(4);
  const summarySheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>5</v></c><c r="B1" t="s"><v>6</v></c></row>
    <row r="2"><c r="A2" t="s"><v>11</v></c><c r="B2"><f>SUM(Ledger!E2:E${lastRow})</f><v>${grandTotal}</v></c></row>
    <row r="3"><c r="A3" t="s"><v>12</v></c><c r="B3"><f>AVERAGE(Ledger!D2:D${lastRow})</f><v>${avgPrice}</v></c></row>
    <row r="4"><c r="A4" t="s"><v>13</v></c><c r="B4"><f>SUM(Ledger!C2:C${lastRow})</f><v>${totalUnits}</v></c></row>
  </sheetData>
</worksheet>`;

  const ledgerSheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
${ledgerRows.join("\n")}
  </sheetData>
</worksheet>`;

  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">
${sharedStrings.map((s) => `  <si><t>${encodeXmlEntities(s)}</t></si>`).join("\n")}
</sst>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Ledger" sheetId="1" r:id="rId1"/>
    <sheet name="Summary" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`;

  return {
    buffer: createZipBuffer([
      { name: "[Content_Types].xml", data: contentTypes },
      { name: "xl/workbook.xml", data: workbookXml },
      { name: "xl/_rels/workbook.xml.rels", data: relsXml },
      { name: "xl/sharedStrings.xml", data: sharedStringsXml },
      { name: "xl/worksheets/sheet1.xml", data: ledgerSheetXml },
      { name: "xl/worksheets/sheet2.xml", data: summarySheetXml },
    ]),
    expected: {
      rowCount,
      grandTotal,
      totalUnits,
      formulaCount: rowCount + 3,
    },
  };
}

/** Build a large deterministic CSV Buffer (`rowCount` data rows). */
export function buildSampleCsvBuffer(rowCount = 5000) {
  const regions = ["North", "South", "East", "West"];
  const lines = ["SKU,Region,Quantity,UnitPrice,TotalAmount"];
  for (let i = 1; i <= rowCount; i += 1) {
    const qty = (i % 25) + 1;
    const price = 10 + (i % 90);
    lines.push(`SKU-${String(i).padStart(5, "0")},${regions[i % regions.length]},${qty},${price},${qty * price}`);
  }
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

/** Write all 5 deterministic synthetic office fixtures into `outputDir`. */
export function writeAllOfficeFixtures(outputDir, options = {}) {
  mkdirSync(outputDir, { recursive: true });
  const rowCount = options.xlsxRowCount ?? 5000;
  const docxPath = path.join(outputDir, "architecture-spec.docx");
  const pdfPath = path.join(outputDir, "incident-runbook.pdf");
  const pptxPath = path.join(outputDir, "kb-overview.pptx");
  const xlsxPath = path.join(outputDir, "quarterly-ledger.xlsx");
  const csvPath = path.join(outputDir, "quarterly-ledger.csv");

  const docxBuf = buildSampleDocxBuffer();
  const pdfBuf = buildSamplePdfBuffer();
  const pptxBuf = buildSamplePptxBuffer();
  const xlsx = buildLargeFormulaXlsxBuffer(rowCount);
  const csvBuf = buildSampleCsvBuffer(rowCount);

  writeFileSync(docxPath, docxBuf);
  writeFileSync(pdfPath, pdfBuf);
  writeFileSync(pptxPath, pptxBuf);
  writeFileSync(xlsxPath, xlsx.buffer);
  writeFileSync(csvPath, csvBuf);

  return {
    docxPath,
    pdfPath,
    pptxPath,
    xlsxPath,
    csvPath,
    xlsxExpected: xlsx.expected,
  };
}
