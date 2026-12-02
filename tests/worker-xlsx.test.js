import assert from "node:assert/strict";
import test from "node:test";
import { unzipSync, zipSync } from "fflate";
import { createWorkbook, parseParticipantWorkbook } from "../worker/xlsx.js";

const decode = (bytes) => new TextDecoder().decode(bytes);

test("XLSX export keeps the two sheets and formula-safe participant text", () => {
  const questions = [{ id: 1 }, { id: 2 }];
  const key = { 1: "A", 2: "B" };
  const attempts = [
    {
      id: 7,
      name_original: '=HYPERLINK("bad")',
      department: "Welding",
      attempt_no: 1,
      status: "COMPLETED",
      score: 50,
      correct_count: 1,
      wrong_count: 1,
      started_at: Date.UTC(2026, 0, 1),
    },
  ];
  const bytes = createWorkbook(
    attempts,
    new Map([[7, { 1: "A", 2: "A" }]]),
    questions,
    key,
    7,
  );
  const archive = unzipSync(bytes);
  const workbook = decode(archive["xl/workbook.xml"]);
  const summary = decode(archive["xl/worksheets/sheet1.xml"]);
  const detail = decode(archive["xl/worksheets/sheet2.xml"]);

  assert.match(workbook, /name="Rekap"/);
  assert.match(workbook, /name="Detail Jawaban"/);
  assert.match(summary, /&apos;=HYPERLINK\(&quot;bad&quot;\)/);
  assert.match(detail, /r="E3"[^>]*s="4"/);
  assert.match(detail, /r="F3"[^>]*s="5"/);
});

test("participant import reads shared and inline strings from the first sheet", () => {
  const encoder = new TextEncoder();
  const bytes = zipSync({
    "xl/sharedStrings.xml": encoder.encode(
      "<sst><si><t>Nama</t></si><si><t>Departemen</t></si><si><t>Puji Utomo</t></si></sst>",
    ),
    "xl/worksheets/sheet1.xml": encoder.encode(
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="inlineStr"><is><t>Welding</t></is></c></row><row r="70"><c r="A70" s="1"/></row></sheetData></worksheet>',
    ),
  });

  assert.deepEqual(parseParticipantWorkbook(bytes), [
    { row: 2, name: "Puji Utomo", department: "Welding" },
  ]);
});
