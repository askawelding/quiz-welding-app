import { unzipSync, zipSync } from "fflate";

export class ParticipantWorkbookError extends Error {}

function decodeXml(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&#(\d+);/g, (_, code) =>
      String.fromCodePoint(Number.parseInt(code, 10)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function columnIndex(reference) {
  const letters = reference.match(/^[A-Z]+/i)?.[0];
  if (!letters) return -1;
  return [...letters.toUpperCase()].reduce(
    (index, letter) => index * 26 + letter.charCodeAt(0) - 64,
    0,
  ) - 1;
}

function xmlText(xml) {
  return [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
    .map((match) => decodeXml(match[1]))
    .join("");
}

function workbookCell(xml, sharedStrings) {
  const type = xml.match(/\bt="([^"]+)"/)?.[1];
  const value = xml.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)?.[1];
  if (type === "s" && value !== undefined) {
    return sharedStrings[Number(value)] ?? "";
  }
  if (type === "inlineStr") return xmlText(xml);
  return value === undefined ? "" : decodeXml(value);
}

export function parseParticipantWorkbook(bytes) {
  let archive;
  try {
    archive = unzipSync(bytes);
  } catch {
    throw new ParticipantWorkbookError("File bukan Excel .xlsx yang valid.");
  }
  const decoder = new TextDecoder();
  const sheet = archive["xl/worksheets/sheet1.xml"];
  if (!sheet) {
    throw new ParticipantWorkbookError("Sheet pertama pada file Excel tidak ditemukan.");
  }
  const sharedStrings = archive["xl/sharedStrings.xml"]
    ? [
        ...decoder
          .decode(archive["xl/sharedStrings.xml"])
          .matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g),
      ].map((match) => xmlText(match[1]))
    : [];
  const rows = [
    ...decoder
      .decode(sheet)
      .matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g),
  ].map((match) => {
    const values = [];
    for (const cellMatch of match[1].matchAll(
      /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
    )) {
      const reference = cellMatch[1].match(/\br="([^"]+)"/)?.[1];
      const index = columnIndex(reference || "");
      if (index >= 0) {
        values[index] = workbookCell(
          `${cellMatch[1]} ${cellMatch[2] || ""}`,
          sharedStrings,
        );
      }
    }
    return values;
  });
  if (!rows.length) {
    throw new ParticipantWorkbookError("Sheet pertama tidak memiliki data.");
  }

  const header = rows[0].map((value) =>
    String(value).normalize("NFKC").toLowerCase().replace(/[\s_-]/g, ""),
  );
  const nameColumn = header.findIndex((value) =>
    ["nama", "namalengkap", "name", "fullname"].includes(value),
  );
  const departmentColumn = header.findIndex((value) =>
    ["departemen", "department", "dept"].includes(value),
  );
  if (nameColumn < 0 || departmentColumn < 0) {
    throw new ParticipantWorkbookError("Kolom wajib: Nama dan Departemen.");
  }

  return rows
    .slice(1)
    .map((row, index) => ({
      row: index + 2,
      name: String(row[nameColumn] ?? "").trim(),
      department: String(row[departmentColumn] ?? "").trim(),
    }))
    .filter((record) => record.name || record.department);
}

const xml = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

function safeText(value) {
  const text = String(value ?? "");
  return /^[=+\-@]/.test(text) ? `'${text}` : text;
}

function columnName(index) {
  let name = "";
  while (index > 0) {
    const remainder = (index - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    index = Math.floor((index - 1) / 26);
  }
  return name;
}

function cell(reference, value, style = 0) {
  const styleAttr = style ? ` s="${style}"` : "";
  if (typeof value === "number" && Number.isFinite(value)) {
    return `<c r="${reference}"${styleAttr}><v>${value}</v></c>`;
  }
  if (value === null || value === undefined) {
    return `<c r="${reference}"${styleAttr}/>`;
  }
  return `<c r="${reference}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${xml(safeText(value))}</t></is></c>`;
}

function worksheet(rows, widths, fills = {}) {
  const rowXml = rows
    .map((row, rowIndex) => {
      const cells = row
        .map((value, colIndex) => {
          const reference = `${columnName(colIndex + 1)}${rowIndex + 1}`;
          return cell(reference, value, fills[`${rowIndex + 1}:${colIndex + 1}`]);
        })
        .join("");
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join("");
  const columns = widths
    .map(
      (width, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${columns}</cols><sheetData>${rowXml}</sheetData></worksheet>`;
}

function excelDate(timestamp, offsetHours) {
  return (timestamp + offsetHours * 3600000 - Date.UTC(1899, 11, 30)) / 86400000;
}

function columnWidths(rows) {
  return rows[0].map((_, columnIndex) => {
    const width =
      Math.max(...rows.map((row) => String(row[columnIndex] ?? "").length)) + 2;
    return Math.min(Math.max(width, 6), 40);
  });
}

function stylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="0.00"/><numFmt numFmtId="165" formatCode="dd/mm/yyyy hh:mm"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F2937"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFC6EFCE"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFC7CE"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="6">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="0" fillId="3" borderId="0" xfId="0" applyFill="1"/>
<xf numFmtId="0" fontId="0" fillId="4" borderId="0" xfId="0" applyFill="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
}

export function createWorkbook(attempts, answerMap, questions, answerKey, offsetHours) {
  const summary = [
    [
      "No",
      "Nama",
      "Departemen",
      "Percobaan ke",
      "Nilai Akhir",
      "Jawaban Benar",
      "Jawaban Salah",
      "Tanggal Pengerjaan",
      "Status",
    ],
  ];
  const detail = [
    ["No", "Nama", "Departemen", "Percobaan ke", ...questions.map((q) => `S${q.id}`)],
    ["", "", "", "KUNCI", ...questions.map((q) => answerKey[q.id])],
  ];
  const summaryStyles = {};
  const detailStyles = {};

  for (const [index, attempt] of attempts.entries()) {
    const rowNo = index + 2;
    summary.push([
      index + 1,
      safeText(attempt.name_original),
      safeText(attempt.department),
      attempt.attempt_no,
      attempt.score === null ? null : Number(attempt.score),
      attempt.correct_count,
      attempt.wrong_count,
      attempt.started_at === null
        ? null
        : excelDate(attempt.started_at, offsetHours),
      attempt.status,
    ]);
    if (attempt.score !== null) summaryStyles[`${rowNo}:5`] = 2;
    if (attempt.started_at !== null) summaryStyles[`${rowNo}:8`] = 3;

    const detailRow = [
      index + 1,
      safeText(attempt.name_original),
      safeText(attempt.department),
      attempt.attempt_no,
      ...questions.map((question) => answerMap.get(attempt.id)?.[question.id] ?? null),
    ];
    detail.push(detailRow);
    if (attempt.status === "COMPLETED") {
      for (const [questionIndex, question] of questions.entries()) {
        const answer = answerMap.get(attempt.id)?.[question.id];
        detailStyles[`${index + 3}:${questionIndex + 5}`] =
          answer === answerKey[question.id] ? 4 : 5;
      }
    }
  }

  for (let column = 1; column <= summary[0].length; column += 1) {
    summaryStyles[`1:${column}`] = 1;
  }
  for (let column = 1; column <= detail[0].length; column += 1) {
    detailStyles[`1:${column}`] = 1;
  }

  const packageFiles = {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="Rekap" sheetId="1" r:id="rId1"/><sheet name="Detail Jawaban" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    "xl/styles.xml": stylesXml(),
    "xl/worksheets/sheet1.xml": worksheet(
      summary,
      columnWidths(summary),
      summaryStyles,
    ),
    "xl/worksheets/sheet2.xml": worksheet(
      detail,
      columnWidths(detail),
      detailStyles,
    ),
  };
  const encoder = new TextEncoder();
  const archive = Object.fromEntries(
    Object.entries(packageFiles).map(([path, contents]) => [
      path,
      encoder.encode(contents),
    ]),
  );
  return zipSync(archive, { level: 6 });
}
