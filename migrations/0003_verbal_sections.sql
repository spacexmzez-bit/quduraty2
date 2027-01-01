-- Apply before importing the section-scoped dataset.
ALTER TABLE questions ADD COLUMN section_num INTEGER CHECK (section_num BETWEEN 1 AND 149);
ALTER TABLE questions ADD COLUMN source_order_num INTEGER CHECK (source_order_num > 0);
ALTER TABLE questions ADD COLUMN variant TEXT CHECK (variant IS NULL OR variant = 'blue');
CREATE INDEX IF NOT EXISTS questions_section_num ON questions(section, section_num, order_num);
