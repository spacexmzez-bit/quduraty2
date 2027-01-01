"""Import validated verbal questions into D1 through Wrangler."""

import argparse
import json
import subprocess
import tempfile
from pathlib import Path

from import_common import ROOT, load_json

SQL = """
INSERT INTO questions(id,section,topic,source_pack,order_num,passage_text,question_text,
                      options_json,correct_index,explanation_note,video_url,video_timestamp,
                      section_num,source_order_num,variant)
SELECT json_extract(value,'$.id'), 'verbal', json_extract(value,'$.topic'),
       json_extract(value,'$.source_pack'), json_extract(value,'$.order_num'),
       json_extract(value,'$.passage_text'), json_extract(value,'$.question_text'),
       json_extract(value,'$.options'), json_extract(value,'$.correct_index'),
       json_extract(value,'$.explanation_note'), json_extract(value,'$.video_url'),
       json_extract(value,'$.video_timestamp'), json_extract(value,'$.section_num'),
       json_extract(value,'$.source_order_num'), json_extract(value,'$.variant')
FROM json_each({payload}) WHERE 1
ON CONFLICT(id) DO UPDATE SET
  section=CASE WHEN questions.section='verbal' THEN questions.section ELSE NULL END,
  topic=excluded.topic, source_pack=excluded.source_pack, order_num=excluded.order_num,
  section_num=excluded.section_num, source_order_num=excluded.source_order_num, variant=excluded.variant,
  passage_text=excluded.passage_text, question_text=excluded.question_text,
  options_json=excluded.options_json, correct_index=excluded.correct_index,
  explanation_note=COALESCE(excluded.explanation_note,questions.explanation_note),
  video_url=COALESCE(excluded.video_url,questions.video_url),
  video_timestamp=COALESCE(excluded.video_timestamp,questions.video_timestamp);
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", type=Path)
    parser.add_argument("--wrangler", default="wrangler")
    parser.add_argument("--batch-size", type=int, default=75)
    args = parser.parse_args()
    if not 1 <= args.batch_size <= 100:
        parser.error("Batch size must be between 1 and 100")
    records = load_json(args.file)
    ids = set()
    for row in records:
        options = row.get("options")
        if (row.get("section") != "verbal" or type(row.get("section_num")) is not int
                or not 1 <= row["section_num"] <= 149
                or type(row.get("source_order_num")) is not int or row["source_order_num"] < 1
                or row.get("variant") not in (None, "blue") or not isinstance(row.get("id"), str)
                or row["id"] in ids or not isinstance(options, list) or not 2 <= len(options) <= 4
                or any(not isinstance(value, str) or not value.strip() for value in options)
                or type(row.get("correct_index")) is not int or not 0 <= row["correct_index"] < len(options)
                or not isinstance(row.get("question_text"), str) or not row["question_text"].strip()):
            raise ValueError(f"Invalid verbal record: {row.get('id')}")
        ids.add(row["id"])
    if not records:
        raise ValueError("No verbal records")
    with tempfile.TemporaryDirectory(prefix="d1-import-", dir=ROOT) as folder:
        for index in range(0, len(records), args.batch_size):
            batch = records[index:index + args.batch_size]
            payload = json.dumps(batch, ensure_ascii=False, separators=(",", ":")).replace("'", "''")
            file = Path(folder) / "batch.sql"
            file.write_text(SQL.format(payload="'" + payload + "'"), encoding="utf-8")
            result = subprocess.run([args.wrangler, "d1", "execute", "quduraty", "--remote",
                                     "--file", str(file), "--json"], cwd=ROOT, check=True,
                                    capture_output=True, text=True)
            # Wrangler prints upload progress ahead of its JSON response.
            start = result.stdout.find("\n[\n")
            if start < 0:
                raise RuntimeError("Wrangler did not return a JSON result")
            response = json.loads(result.stdout[start + 1:])
            if not response or not all(item.get("success") for item in response):
                raise RuntimeError(f"D1 did not confirm batch at index {index}")
            print(f"Imported {min(index + len(batch), len(records))}/{len(records)} verbal questions.",
                  flush=True)


if __name__ == "__main__":
    main()
