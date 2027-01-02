"""Upload referenced quant PNGs to R2 and import questions via the Worker."""

import argparse
import json
import os
import re
import subprocess
import tomllib
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from import_common import ROOT, load_json

PNG = b"\x89PNG\r\n\x1a\n"
KEY = re.compile(r"quant_images/[A-Za-z0-9_-]{1,80}/[1-9][0-9]*(?:_sol)?\.png")
MAX_BYTES = 2 * 1024 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, url):
        return None


def chunks(rows, size):
    batch, length = [], 2
    for row in rows:
        encoded = json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(encoded) + 2 > MAX_BYTES:
            raise ValueError(f"Record exceeds the Worker body limit: {row['id']}")
        if batch and (len(batch) == size or length + 1 + len(encoded) > MAX_BYTES):
            yield b"[" + b",".join(batch) + b"]", len(batch)
            batch, length = [], 2
        length += len(encoded) + bool(batch)
        batch.append(encoded)
    if batch:
        yield b"[" + b",".join(batch) + b"]", len(batch)


def upload(args):
    url = os.environ.get("QUDURATY_API_URL", "").rstrip("/")
    secret = os.environ.get("QUDURATY_ACCESS_CODE") or os.environ.get("ACCESS_CODE")
    parsed = urlsplit(url)
    secure = parsed.scheme == "https" or (parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1"})
    if not secure or not parsed.hostname or parsed.username or parsed.query or parsed.fragment or parsed.path or not secret:
        raise ValueError("Set QUDURATY_API_URL to the Worker origin and QUDURATY_ACCESS_CODE to its secret.")

    rows, ids, objects = [], set(), {}
    for section, file in (("verbal", args.verbal), ("quant", args.quant)):
        if file is None:
            continue
        payload = load_json(file)
        if not isinstance(payload, list) or not payload:
            raise ValueError(f"No importable records in {file}")
        for row in payload:
            row_id = row.get("id")
            if not row_id or row_id in ids or row.get("section") != section:
                raise ValueError(f"Invalid section or duplicate/missing ID in {file}: {row_id}")
            ids.add(row_id)
            rows.append(row)
            if section != "quant":
                continue
            base = f"quant_images/{row.get('source_pack')}/{row.get('order_num')}"
            for field, suffix in (("image_key", ".png"), ("solution_image_key", "_sol.png")):
                key = row.get(field)
                if key is None and field == "solution_image_key":
                    continue
                if not isinstance(key, str) or not KEY.fullmatch(key) or key != base + suffix:
                    raise ValueError(f"Invalid R2 key for {row_id}: {key}")
                source = (args.data_dir / key).resolve()
                if not source.is_relative_to(args.data_dir.resolve()):
                    raise ValueError(f"R2 source is outside data directory: {key}")
                with source.open("rb") as image:
                    if image.read(len(PNG)) != PNG or source.stat().st_size <= len(PNG):
                        raise ValueError(f"Invalid PNG: {source}")
                objects[key] = source

    batches = list(chunks(rows, args.batch_size))
    if objects and not args.skip_r2:
        config = tomllib.loads((ROOT / "wrangler.toml").read_text(encoding="utf-8"))
        bucket = next(binding["bucket_name"] for binding in config["r2_buckets"] if binding["binding"] == "FILES")
        for key, source in sorted(objects.items()):
            subprocess.run([args.wrangler, "r2", "object", "put", f"{bucket}/{key}", "--file", str(source),
                            "--content-type", "image/png", "--remote"], cwd=ROOT, check=True)

    opener = build_opener(NoRedirect())
    imported = 0
    for body, expected in batches:
        request = Request(url + "/api/admin/import", data=body, headers={
            "User-Agent": "quduraty-rollout/1.0",
            "Authorization": f"Bearer {secret}", "Content-Type": "application/json",
        }, method="POST")
        try:
            with opener.open(request, timeout=60) as response:
                result = json.load(response)
        except HTTPError as error:
            raise ValueError(f"Worker import failed (HTTP {error.code}): " +
                             error.read(1024).decode("utf-8", errors="replace")) from None
        if result.get("imported") != expected:
            raise ValueError(f"Worker did not confirm all {expected} records")
        imported += expected
        print(f"Imported {imported}/{len(rows)} questions.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verbal", type=Path)
    parser.add_argument("--quant", type=Path)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data")
    parser.add_argument("--batch-size", type=int, default=25)
    parser.add_argument("--wrangler", default="wrangler", help="Path to an installed Wrangler executable")
    parser.add_argument("--skip-r2", action="store_true", help="Use PNGs already uploaded under the exact keys")
    args = parser.parse_args()
    if not (args.verbal or args.quant) or not 1 <= args.batch_size <= 50:
        parser.error("Provide --verbal and/or --quant and a batch size between 1 and 50.")
    try:
        upload(args)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
