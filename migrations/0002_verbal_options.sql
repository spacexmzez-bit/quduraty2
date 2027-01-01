-- Preserve child rows while rebuilding questions to support 2–4 verbal options.
CREATE TABLE saved_attempts AS SELECT * FROM attempts;
CREATE TABLE saved_review_state AS SELECT * FROM review_state;
CREATE TABLE saved_word_meanings AS SELECT * FROM word_meanings;
DROP TABLE attempts;
DROP TABLE review_state;
DROP TABLE word_meanings;
CREATE TABLE questions_new (
  id TEXT PRIMARY KEY NOT NULL,
  section TEXT NOT NULL CHECK (section IN ('quant', 'verbal')),
  topic TEXT NOT NULL,
  source_pack TEXT NOT NULL,
  order_num INTEGER NOT NULL CHECK (order_num > 0),
  passage_text TEXT,
  question_text TEXT,
  options_json TEXT CHECK (options_json IS NULL OR
    (json_valid(options_json) AND json_type(options_json) = 'array' AND json_array_length(options_json) BETWEEN 2 AND 4)),
  image_key TEXT,
  solution_image_key TEXT,
  correct_index INTEGER NOT NULL CHECK (correct_index BETWEEN 0 AND 3),
  explanation_note TEXT,
  video_url TEXT,
  video_timestamp INTEGER CHECK (video_timestamp >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (options_json IS NULL OR correct_index < json_array_length(options_json)),
  CHECK ((section = 'quant' AND image_key IS NOT NULL AND question_text IS NULL AND options_json IS NULL)
      OR (section = 'verbal' AND question_text IS NOT NULL AND options_json IS NOT NULL AND image_key IS NULL))
);
INSERT INTO questions_new SELECT * FROM questions;
DROP TABLE questions;
ALTER TABLE questions_new RENAME TO questions;
CREATE INDEX questions_browse ON questions(section, topic, source_pack, order_num);
CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY NOT NULL,
  question_id TEXT NOT NULL REFERENCES questions(id),
  selected_index INTEGER NOT NULL CHECK (selected_index BETWEEN 0 AND 3),
  is_correct INTEGER NOT NULL CHECK (is_correct IN (0, 1)),
  time_spent_ms INTEGER NOT NULL CHECK (time_spent_ms >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS attempts_history ON attempts(question_id, created_at);
CREATE TRIGGER IF NOT EXISTS attempts_no_update BEFORE UPDATE ON attempts
BEGIN
  SELECT RAISE(ABORT, 'Attempts are append-only');
END;
CREATE TRIGGER IF NOT EXISTS attempts_no_delete BEFORE DELETE ON attempts
BEGIN
  SELECT RAISE(ABORT, 'Attempts are append-only');
END;
CREATE TRIGGER IF NOT EXISTS attempts_no_replace BEFORE INSERT ON attempts
WHEN EXISTS (SELECT 1 FROM attempts WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'Attempt ID already exists');
END;

CREATE TABLE IF NOT EXISTS review_state (
  question_id TEXT PRIMARY KEY NOT NULL REFERENCES questions(id),
  mistake_tags_json TEXT NOT NULL DEFAULT '[]',
  streak INTEGER NOT NULL DEFAULT 0 CHECK (streak >= 0),
  wrong_count INTEGER NOT NULL DEFAULT 0 CHECK (wrong_count >= 0),
  is_flagged INTEGER NOT NULL DEFAULT 0 CHECK (is_flagged IN (0, 1)),
  last_result INTEGER CHECK (last_result IN (0, 1)),
  next_review_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS word_meanings (
  id TEXT PRIMARY KEY NOT NULL,
  word TEXT NOT NULL,
  meaning TEXT NOT NULL,
  section TEXT NOT NULL CHECK (section IN ('quant', 'verbal')),
  topic TEXT NOT NULL,
  source_question_id TEXT REFERENCES questions(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS word_meanings_lookup ON word_meanings(section, topic, word);
CREATE INDEX IF NOT EXISTS word_meanings_source ON word_meanings(source_question_id);

INSERT INTO attempts SELECT * FROM saved_attempts;
INSERT INTO review_state SELECT * FROM saved_review_state;
INSERT INTO word_meanings SELECT * FROM saved_word_meanings;
DROP TABLE saved_attempts;
DROP TABLE saved_review_state;
DROP TABLE saved_word_meanings;
