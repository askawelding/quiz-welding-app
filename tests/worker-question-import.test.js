import assert from "node:assert/strict";
import test from "node:test";
import { zipSync } from "fflate";
import { buildQuestionBank, extractDocumentText, QuestionImportError } from "../worker/question-import.js";

const enc = new TextEncoder();
const para = (text, numId) =>
  `<w:p>${numId ? `<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr>` : ""}<w:r><w:t>${text}</w:t></w:r></w:p>`;
const cell = (text) => `<w:tc>${para(text)}</w:tc>`;
const row = (...cells) => `<w:tr>${cells.map(cell).join("")}</w:tr>`;
const numbering = (...fmts) =>
  `<w:numbering>${fmts.map((f, i) => `<w:abstractNum w:abstractNumId="${i}"><w:lvl w:ilvl="0"><w:numFmt w:val="${f}"/></w:lvl></w:abstractNum>`).join("")}${fmts.map((_, i) => `<w:num w:numId="${i + 1}"><w:abstractNumId w:val="${i}"/></w:num>`).join("")}</w:numbering>`;
const docx = (body, numberingXml) =>
  zipSync({
    "word/document.xml": enc.encode(`<w:document><w:body>${body}</w:body></w:document>`),
    ...(numberingXml ? { "word/numbering.xml": enc.encode(numberingXml) } : {}),
  });
const text = (bytes) => extractDocumentText(bytes);

test("penomoran otomatis Word + 'Jawaban :' di file yang sama (ujian_test.docx)", () => {
  const body = [
    para("Ujian Penjumlahan"),
    para("Satu Tambah 1 ?", 1),
    ...["Dua", "3", "Empat", "5"].map((t) => para(t, 2)),
    para("", 0),
    para("Jawaban :"),
    para("A.", 3),
  ].join("");
  const [q] = buildQuestionBank(text(docx(body, numbering("decimal", "upperLetter", "decimal"))));
  assert.equal(q.question_id, 1);
  assert.equal(q.text, "Satu Tambah 1 ?");
  assert.deepEqual(q.options, { A: "Dua", B: "3", C: "Empat", D: "5" });
  assert.equal(q.answer, "A");
});

test("huruf otomatis berulang A-D untuk soal berikutnya", () => {
  const body = [
    para("Soal satu?", 1),
    ...["a", "b", "c", "d"].map((t) => para(t, 2)),
    para("Soal dua?", 1),
    ...["e", "f", "g", "h"].map((t) => para(t, 2)),
  ].join("");
  const qs = buildQuestionBank(text(docx(body, numbering("decimal", "upperLetter"))), "1. A\n2. D");
  assert.equal(qs[1].question_id, 2);
  assert.deepEqual(qs[1].options, { A: "e", B: "f", C: "g", D: "h" });
  assert.deepEqual(qs.map((q) => q.answer), ["A", "D"]);
});

test("kunci berupa tabel No | Jawaban | Inti dari file terpisah", () => {
  const soal = docx(
    ["1. Apa?", "A. a", "B. b", "C. c", "D. d", "2. Mengapa?", "A. a", "B. b", "C. c", "D. d"].map((t) => para(t)).join(""),
  );
  const kunci = docx(
    para("No Jawaban Inti") + `<w:tbl>${row("1", "C", "karena c")}${row("2", "B", "karena b")}</w:tbl>`,
  );
  const qs = buildQuestionBank(text(soal), text(kunci));
  assert.deepEqual(qs.map((q) => q.answer), ["C", "B"]);
});

test("kunci beberapa pasangan per baris dan lembar jawaban kosong diabaikan", () => {
  const t = [
    "1. Apa?", "A. a", "B. b", "C. c", "D. d",
    "2. Mengapa?", "A. a", "B. b", "C. c", "D. d",
    "LEMBAR JAWABAN", "1. ____\t2. ____",
    "KUNCI JAWABAN – KHUSUS PENGUJI", "1. B\t2. D",
  ].join("\n");
  assert.deepEqual(buildQuestionBank(t).map((q) => q.answer), ["B", "D"]);
});

test("format longgar: tanpa nomor, (A), a., a:, satu baris, [A] + JAWABAN", () => {
  const t = [
    "EVALUASI POINT CHECK",
    "Nama: ....",
    "Apa warna indikator?",
    "(A) Merah (B) Hijau (C) Biru (D) Putih",
    "JAWABAN: b",
    "Bagian mana yang diperiksa?",
    "a. Selang",
    "b: Kabel",
    "c) Kran",
    "[D] Baut",
    "Jawaban: c",
  ].join("\n");
  const qs = buildQuestionBank(t);
  assert.equal(qs.length, 2);
  assert.equal(qs[0].options.D, "Putih");
  assert.equal(qs[0].answer, "B");
  assert.equal(qs[1].text, "Bagian mana yang diperiksa?");
  assert.equal(qs[1].options.B, "Kabel");
  assert.equal(qs[1].answer, "C");
});

test("file soal dan kunci tertukar tetap terbaca", () => {
  const soal = ["1. Apa?", "A. a", "B. b", "C. c", "D. d"].join("\n");
  const [q] = buildQuestionBank("1. B", soal);
  assert.equal(q.answer, "B");
  assert.equal(q.options.D, "d");
});

test("pesan error jelas: pilihan kurang, kunci hilang, nomor ganda", () => {
  const bad = (t, k, re) =>
    assert.throws(() => buildQuestionBank(t, k), (e) => e instanceof QuestionImportError && re.test(e.message));
  bad("1. Apa?\nA. a\nB. b\nC. c", null, /Soal 1 tidak punya pilihan D/);
  bad("1. Apa?\nA. a\nB. b\nC. c\nD. d", null, /Kunci jawaban tidak ditemukan untuk soal: 1/);
  bad("1. Apa?\nA. a\nB. b\nC. c\nD. d\n1. Lagi?\nA. a\nB. b\nC. c\nD. d", "1. A", /Nomor soal 1 muncul lebih dari sekali/);
});

test(".doc lama ditolak dengan petunjuk, file kosong ditolak", () => {
  assert.throws(() => extractDocumentText(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0])), /\.docx/);
  assert.throws(() => extractDocumentText(new Uint8Array()), /kosong/);
});
