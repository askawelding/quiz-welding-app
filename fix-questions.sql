-- Fix questions to match source/evaluasi.md and source/jawaban.md

-- Q22: Jumlah struck (was tekanan tanda O)
UPDATE question_questions SET
  text = 'Pada Check Sheet terdapat instruksi untuk menulis jumlah struck saat terjadi pergantian Nut Tip. Seorang operator telah mengganti Nut Tip sesuai jadwal, tetapi tidak mencatat jumlah struck aktual karena menganggap penggantian sudah sesuai standar. Apa kesalahan operator tersebut?',
  options = '{"A": "Tidak ada kesalahan karena yang terpenting Nut Tip sudah diganti.", "B": "Operator seharusnya tetap mencatat jumlah struck aktual saat penggantian agar riwayat penggunaan dan kontrol pergantian Nut Tip dapat ditelusuri.", "C": "Jumlah struck hanya perlu dicatat apabila Nut Tip mengalami kerusakan.", "D": "Pencatatan jumlah struck hanya menjadi tanggung jawab Leader."}',
  answer = 'B'
WHERE set_id = 1 AND question_id = 22;

-- Q23: Tekanan udara tanda (O) (was extra question)
UPDATE question_questions SET
  text = 'Pada Check Sheet mesin SS, operator diperintahkan untuk memeriksa tekanan udara melalui Pressure Gauge dan menuliskan nilai aktualnya. Namun, ditemukan operator hanya memberikan tanda (O) karena menganggap tekanan udara masih dalam kondisi normal berdasarkan pemeriksaan sebelumnya. Menurut Anda, apa kelemahan utama dari tindakan operator tersebut?',
  options = '{"A": "Tidak ada masalah karena tanda (O) sudah menunjukkan kondisi mesin normal.", "B": "Operator hanya perlu menulis nilai aktual jika tekanan udara mengalami perubahan.", "C": "Operator tidak melakukan pencatatan sesuai instruksi Check Sheet karena nilai aktual tekanan udara tidak terdokumentasi, sehingga kondisi sebenarnya tidak dapat ditelusuri.", "D": "Penulisan tanda (O) lebih efektif karena menghemat waktu pemeriksaan."}',
  answer = 'C'
WHERE set_id = 1 AND question_id = 23;

-- Q24: Model part beda (already correct, verify answer is B)
UPDATE question_questions SET
  answer = 'B'
WHERE set_id = 1 AND question_id = 24;

-- Q25: Hafal (already correct, verify answer is D)
UPDATE question_questions SET
  answer = 'D'
WHERE set_id = 1 AND question_id = 25;

-- Verify
SELECT question_id, text, answer FROM question_questions WHERE set_id = 1 ORDER BY question_id;