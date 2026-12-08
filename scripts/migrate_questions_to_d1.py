#!/usr/bin/env python3
"""
Migrate questions from backend/data/questions.json + answer_key.json to SQL INSERT for D1 migration.
Run: python scripts/migrate_questions_to_d1.py >> migrations/0003-enhanced-quiz.sql
"""

import json
from pathlib import Path

root = Path(__file__).parent.parent
questions_path = root / "backend" / "data" / "questions.json"
answer_key_path = root / "backend" / "data" / "answer_key.json"

with open(questions_path) as f:
    questions = json.load(f)

with open(answer_key_path) as f:
    answer_key = json.load(f)

print("-- Seed question_sets")
print("INSERT INTO question_sets (id, name, is_active) VALUES (1, 'Ujian 1', TRUE);")
print()
print("-- Seed questions from questions.json + answer_key.json")

values = []
for q in questions:
    qid = q['id']
    text = q['text'].replace("'", "''")
    options = json.dumps(q['options'])
    answer = answer_key[str(qid)]
    values.append(f"({1}, {qid}, '{text}', '{options}'::jsonb, '{answer}')")

print("INSERT INTO question_questions (set_id, question_id, text, options, answer) VALUES")
print(",\n".join(f"  {v}" for v in values) + ";")