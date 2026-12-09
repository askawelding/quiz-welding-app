// Import soal + kunci jawaban dari .docx / .txt (jenis file dideteksi dari isi, bukan ekstensi).
import { unzipSync, strFromU8 } from "fflate";

export class QuestionImportError extends Error {}

const LETTERS = ["A", "B", "C", "D"];

// ---------- ekstraksi teks ----------

const decodeXml = (s) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

// numId -> { ilvl -> numFmt }. Nomor/huruf otomatis Word hanya ada di numbering.xml.
function readNumbering(xml) {
  const abstracts = {};
  for (const a of xml.matchAll(/<w:abstractNum\b[^>]*w:abstractNumId="(\d+)"[^>]*>([\s\S]*?)<\/w:abstractNum>/g)) {
    abstracts[a[1]] = {};
    for (const l of a[2].matchAll(/<w:lvl\b[^>]*w:ilvl="(\d+)"[^>]*>([\s\S]*?)<\/w:lvl>/g)) {
      abstracts[a[1]][l[1]] = l[2].match(/<w:numFmt\b[^>]*w:val="(\w+)"/)?.[1] || "decimal";
    }
  }
  const nums = {};
  for (const n of xml.matchAll(/<w:num\b[^>]*w:numId="(\d+)"[^>]*>([\s\S]*?)<\/w:num>/g)) {
    nums[n[1]] = abstracts[n[2].match(/<w:abstractNumId\b[^>]*w:val="(\d+)"/)?.[1]] || {};
  }
  return nums;
}

export function docxToText(bytes) {
  let files;
  try {
    files = unzipSync(bytes);
  } catch {
    throw new QuestionImportError("File .docx tidak dapat dibaca (rusak atau bukan Word).");
  }
  if (!files["word/document.xml"]) {
    throw new QuestionImportError("File .docx tidak berisi dokumen Word.");
  }
  const body = strFromU8(files["word/document.xml"]);
  const numbering = files["word/numbering.xml"] ? readNumbering(strFromU8(files["word/numbering.xml"])) : {};
  const counters = {};

  const paragraph = (p) => {
    let text = "";
    for (const t of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:(?:br|cr)\b[^>]*\/>/g)) {
      text += t[1] !== undefined ? decodeXml(t[1]) : t[0].includes("tab") ? " " : "\n";
    }
    const numId = p.match(/<w:numId\b[^>]*w:val="(\d+)"/)?.[1];
    if (numId && numId !== "0" && text.trim()) {
      const ilvl = p.match(/<w:ilvl\b[^>]*w:val="(\d+)"/)?.[1] || "0";
      const key = `${numId}:${ilvl}`;
      const n = (counters[key] = (counters[key] || 0) + 1);
      const fmt = numbering[numId]?.[ilvl] || "decimal";
      // Huruf berulang A-D tiap soal; daftar huruf dipakai ulang antar soal.
      if (fmt === "decimal") text = `${n}. ${text}`;
      else if (fmt === "upperLetter") text = `${LETTERS[(n - 1) % 4]}. ${text}`;
      else if (fmt === "lowerLetter") text = `${LETTERS[(n - 1) % 4].toLowerCase()}. ${text}`;
    }
    return text;
  };

  const lines = [];
  // Satu baris tabel jadi satu baris teks: "1 <tab> B <tab> penjelasan".
  for (const m of body.matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>|<w:p[\s>][\s\S]*?<\/w:p>/g)) {
    if (m[0].startsWith("<w:tr")) {
      const cells = [...m[0].matchAll(/<w:tc[\s>][\s\S]*?<\/w:tc>/g)].map((c) =>
        [...c[0].matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)].map((p) => paragraph(p[0]).trim()).filter(Boolean).join(" "),
      );
      lines.push(cells.join("\t"));
    } else {
      lines.push(...paragraph(m[0]).split("\n"));
    }
  }
  return lines.join("\n");
}

export function decodeTextBytes(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
}

export function extractDocumentText(bytes) {
  if (!bytes?.length) throw new QuestionImportError("File kosong.");
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return docxToText(bytes);
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new QuestionImportError("Format .doc lama tidak didukung. Simpan ulang sebagai .docx lalu import lagi.");
  }
  return decodeTextBytes(bytes);
}

// ---------- parser soal ----------

const OPTION = /^(?:[\[(]([A-Da-d])[)\]]|([A-Da-d])\s*[.):])\s*(.*)$/;
const NUMBERED = /^(\d{1,3})\s*[.)](?!\d)\s*(.*)$/;
const INLINE_ANSWER = /^(?:jawaban|kunci(?:\s+jawaban)?|answer)\s*[:.=\-]?\s*([A-Da-d])\b/i;
// Judul bagian jawaban: setelah baris ini yang ada hanya lembar/kunci jawaban.
const ANSWER_SECTION = /^(?:(?:lembar|kunci|daftar)\s+jawaban\b|(?:kunci|jawaban)\s*:?$)/i;
const HEADER = /^(nama|departemen|tanggal|nilai|petunjuk|evaluasi|quiz|kuis|ujian|soal pilihan ganda|\d+\s+soal)\b/i;

function matchOption(line) {
  const m = line.match(OPTION);
  return m ? { letter: (m[1] || m[2]).toUpperCase(), text: m[3].trim() } : null;
}

// "A. merah B. biru C. ..." dalam satu paragraf; hanya dipisah bila urutannya A, B, C, ...
function splitInlineOptions(line) {
  if (!matchOption(line)) return [line];
  const parts = line.split(/\s+(?=(?:[\[(][A-Da-d][)\]]|[A-Da-d][.):])\s*\S)/);
  const ordered = parts.every((p, i) => matchOption(p)?.letter === LETTERS[i]);
  return parts.length > 1 && ordered ? parts : [line];
}

export function parseQuestions(text) {
  const questions = [];
  let current = null;
  let inOptions = false;
  let tail = "";
  const start = (id, first = "") => {
    current = { question_id: id, text: first, options: {}, answer: null };
    questions.push(current);
    inOptions = false;
  };
  const nextId = () => (current ? current.question_id + 1 : 1);

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+/g, " ").trim();
    if (!line) continue;
    if (ANSWER_SECTION.test(line)) {
      tail = lines.slice(i + 1).join("\n");
      break;
    }
    for (const part of splitInlineOptions(line)) {
      const option = matchOption(part);
      if (option) {
        if (!current || (inOptions && Object.keys(current.options).length >= 4)) start(nextId());
        current.options[option.letter] = option.text;
        inOptions = true;
        continue;
      }
      const answer = current && part.match(INLINE_ANSWER);
      if (answer) {
        current.answer = answer[1].toUpperCase();
        continue;
      }
      const numbered = part.match(NUMBERED);
      if (numbered) {
        start(Number(numbered[1]), numbered[2].trim());
        continue;
      }
      if (!current) {
        if (!HEADER.test(part) && !(part.length >= 8 && part === part.toUpperCase())) start(1, part);
        continue;
      }
      if (!inOptions) {
        current.text = `${current.text} ${part}`.trim();
      } else if (Object.keys(current.options).length < 4) {
        const last = Object.keys(current.options).pop();
        current.options[last] = `${current.options[last]} ${part}`.trim();
      } else {
        start(nextId(), part);
      }
    }
  }
  return { questions, tail };
}

// Kunci: "1. B", "1 B", "1:B", sel tabel, atau nomor dan huruf di baris terpisah.
export function parseAnswerKey(text) {
  const key = new Map();
  let pending = null;
  // Satu sel tabel (dipisah tab) diproses terpisah: "1. B<tab>2. C" atau "1<tab>B<tab>penjelasan".
  for (const line of text.split(/\r?\n|\t/).map((c) => c.replace(/\s+/g, " ").trim())) {
    if (!line) continue;
    const inline = line.match(/^(\d{1,3})\s*[.):\-=]?\s*([A-Da-d])(?![A-Za-z0-9])/);
    const numberOnly = line.match(/^(\d{1,3})\s*[.):]?$/);
    const letterOnly = line.match(/^([A-Da-d])[.):]?$/);
    if (inline) {
      key.set(Number(inline[1]), inline[2].toUpperCase());
      pending = null;
    } else if (numberOnly) {
      pending = Number(numberOnly[1]);
    } else if (letterOnly && pending !== null) {
      key.set(pending, letterOnly[1].toUpperCase());
      pending = null;
    } else {
      pending = null;
    }
  }
  return key;
}

const complete = (list) => list.length > 0 && list.every((q) => LETTERS.every((l) => q.options[l]));

export function buildQuestionBank(questionText, keyText = null) {
  let { questions, tail } = parseQuestions(questionText);
  // Dua file hanya soal + kunci; kalau tertukar, balik otomatis.
  if (keyText && !complete(questions)) {
    const swapped = parseQuestions(keyText);
    if (complete(swapped.questions)) {
      ({ questions, tail } = swapped);
      keyText = questionText;
    }
  }
  if (!questions.length) {
    const preview = questionText.replace(/\s+/g, " ").trim().slice(0, 160);
    throw new QuestionImportError(`Tidak ada soal terbaca. Teks yang terbaca dari file: "${preview}"`);
  }

  const key = parseAnswerKey(keyText || tail);
  const seen = new Set();
  for (const q of questions) {
    if (seen.has(q.question_id)) {
      throw new QuestionImportError(`Nomor soal ${q.question_id} muncul lebih dari sekali.`);
    }
    seen.add(q.question_id);
    for (const l of LETTERS) {
      if (!q.options[l]) {
        throw new QuestionImportError(
          `Soal ${q.question_id} tidak punya pilihan ${l}. Tiap soal harus punya pilihan A sampai D.`,
        );
      }
    }
    q.answer ||= key.get(q.question_id) || null;
  }
  const missing = questions.filter((q) => !q.answer).map((q) => q.question_id);
  if (missing.length) {
    throw new QuestionImportError(`Kunci jawaban tidak ditemukan untuk soal: ${missing.join(", ")}.`);
  }
  return questions.map(({ question_id, text, options, answer }) => ({ question_id, text, options, answer }));
}
