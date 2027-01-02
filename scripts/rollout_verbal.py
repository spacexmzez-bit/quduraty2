"""Back up and atomically replace the verbal dataset using Cloudflare's D1 API."""

import argparse
import json
import os
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
DB = "e665032a-5c18-4849-a393-11a64eaf75bf"
COLUMNS = (
    "id", "section", "topic", "source_pack", "order_num", "passage_text", "question_text",
    "options_json", "image_key", "solution_image_key", "correct_index", "explanation_note",
    "video_url", "video_timestamp", "created_at", "section_num", "source_order_num", "variant",
)


def query(body):
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    token = os.environ["CLOUDFLARE_API_TOKEN"]
    request = Request(f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{DB}/query",
                      data=json.dumps(body, ensure_ascii=False).encode(),
                      headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                      method="POST")
    with urlopen(request, timeout=120) as response:
        result = json.load(response)
    if not result.get("success") or any(not row.get("success") for row in result.get("result", [])):
        raise RuntimeError(f"D1 query failed: {result.get('errors', [])}")
    return result["result"]


def select(sql, params=()):
    return query({"sql": sql, "params": list(params)})[0]["results"]


def fetch_verbal():
    rows, after = [], ""
    while True:
        page = select("SELECT * FROM questions WHERE section='verbal' AND id>? ORDER BY id LIMIT 150", [after])
        rows.extend(page)
        if len(page) < 150:
            return rows
        after = page[-1]["id"]


def validate(rows):
    if len(rows) != 1828 or {r["section_num"] for r in rows} != set(range(1, 150)):
        raise ValueError("Expected 1,828 questions covering sections 1–149")
    if len({r["id"] for r in rows}) != 1828:
        raise ValueError("Duplicate IDs")
    for r in rows:
        if (r["section"] != "verbal" or not 2 <= len(r["options"]) <= 4 or
                type(r["correct_index"]) is not int or not 0 <= r["correct_index"] < len(r["options"])):
            raise ValueError(f"Invalid question {r['id']}")
    for number, correct in ((65, 0), (66, 2)):
        matches = [r for r in rows if r["section_num"] == 149 and r["source_order_num"] == number]
        if len(matches) != 1 or len(matches[0]["options"]) != 4 or matches[0]["correct_index"] != correct:
            raise ValueError(f"Section 149 source question {number} did not validate")


def backup(path):
    rows = fetch_verbal()
    if len(rows) not in (1802, 1828):
        raise ValueError(f"Unexpected existing verbal count: {len(rows)}")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Backed up {len(rows)} verbal records to {path}")


def replace(path):
    rows = json.loads((ROOT / "data/verbal_import.json").read_text(encoding="utf-8"))
    previous = json.loads(path.read_text(encoding="utf-8"))
    validate(rows)
    if {row["id"] for row in previous} == {row["id"] for row in rows}:
        verify()
        print("Verified dataset is already deployed; no replacement needed")
        return
    # The Worker sends every guard, delete and insert through one D1 batch.
    url = os.environ["QUDURATY_API_URL"].rstrip("/")
    token = os.environ["QUDURATY_ACCESS_CODE"]
    if not url.startswith("https://") or "/" in url[len("https://"):]:
        raise ValueError("QUDURATY_API_URL must be the HTTPS Worker origin")
    payload = json.dumps({"rows": rows, "previous": previous}, ensure_ascii=False).encode()
    if len(payload) > 8 * 1024 * 1024:
        raise ValueError("Rollout payload exceeds the Worker limit")
    request = Request(url + "/api/admin/replace-verbal", data=payload, method="POST",
                      headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                               "User-Agent": "quduraty-rollout/1.0"})
    try:
        with urlopen(request, timeout=120) as response:
            result = json.load(response)
    except HTTPError as error:
        detail = error.read(500).decode("utf-8", "replace")
        raise RuntimeError(f"Worker returned HTTP {error.code}: {detail}") from None
    if result.get("imported") != len(rows):
        raise RuntimeError("Worker did not confirm every row")
    print(f"Atomically replaced verbal records with {len(rows)} questions")


def verify():
    rows = fetch_verbal()
    wanted = json.loads((ROOT / "data/verbal_import.json").read_text(encoding="utf-8"))
    validate(wanted)
    expected = {r["id"]: r for r in wanted}
    if len(rows) != len(expected) or {r["id"] for r in rows} != set(expected):
        raise ValueError("Production IDs or count do not match the verified dataset")
    for row in rows:
        source = expected[row["id"]]
        for field in ("section", "section_num", "source_order_num", "source_pack", "order_num", "topic",
                      "question_text", "passage_text", "correct_index", "variant"):
            if row[field] != source.get(field):
                raise ValueError(f"Production mismatch for {row['id']}: {field}")
        if json.loads(row["options_json"]) != source["options"]:
            raise ValueError(f"Production options mismatch for {row['id']}")
    sections = {r["section_num"] for r in rows}
    print(f"Verbal rows: {len(rows)}; distinct sections: {len(sections)}; old/unmapped IDs: 0")
    for number in (65, 66):
        row = next(r for r in rows if r["section_num"] == 149 and r["source_order_num"] == number)
        print(f"Section 149 source question {number}: {len(json.loads(row['options_json']))} options, correct index {row['correct_index']}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("validate", "backup", "replace", "verify"))
    parser.add_argument("--backup", type=Path, default=ROOT / "rollout-backup/verbal.json")
    args = parser.parse_args()
    if args.action == "validate":
        validate(json.loads((ROOT / "data/verbal_import.json").read_text(encoding="utf-8")))
        print("Verified 1,828 records, 149 sections and the Section 149 answers")
    elif args.action == "backup":
        backup(args.backup)
    elif args.action == "replace":
        replace(args.backup)
    else:
        verify()


if __name__ == "__main__":
    main()
