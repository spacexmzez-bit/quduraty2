-- Legacy word groups and meanings remain available in records(store, id, data).
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY NOT NULL,
  section TEXT NOT NULL CHECK (section IN ('quant', 'verbal')),
  topic TEXT NOT NULL,
  source_pack TEXT NOT NULL,
  order_num INTEGER NOT NULL CHECK (order_num > 0),
  passage_text TEXT,
  question_text TEXT,
  options_json TEXT CHECK (options_json IS NULL OR
    (json_valid(options_json) AND json_type(options_json) = 'array' AND json_array_length(options_json) = 4)),
  image_key TEXT,
  solution_image_key TEXT,
  correct_index INTEGER NOT NULL CHECK (correct_index BETWEEN 0 AND 3),
  explanation_note TEXT,
  video_url TEXT,
  video_timestamp INTEGER CHECK (video_timestamp >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ((section = 'quant' AND image_key IS NOT NULL AND question_text IS NULL AND options_json IS NULL)
      OR (section = 'verbal' AND question_text IS NOT NULL AND options_json IS NOT NULL AND image_key IS NULL))
);

CREATE INDEX IF NOT EXISTS questions_browse ON questions(section, topic, source_pack, order_num);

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
