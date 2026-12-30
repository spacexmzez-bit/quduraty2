"""Crop original PDF cards using normalized coordinates measured from the top left."""

import argparse
import re
from collections import Counter, defaultdict
from contextlib import closing
from itertools import combinations
from pathlib import Path

import pypdfium2 as pdfium
from PIL import Image, ImageDraw

from import_common import ROOT, load_json, write_json

DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
LETTERS = "أبجد"
PAIR = re.compile(r"(?<![\w])(?:([0-9]+)[\s:.)\-–=|]*([أإابجد])|([أإابجد])[\s:.)\-–=|]*([0-9]+))(?![\w])")


def rect(box):
    if len(box) != 4:
        raise ValueError(f"Expected four crop coordinates: {box}")
    left, top, right, bottom = box
    if not (0 <= left < right <= 1 and 0 <= top < bottom <= 1):
        raise ValueError(f"Invalid crop ratios: {box}")
    return box


def overlap(a, b):
    return max(a[0], b[0]) < min(a[2], b[2]) and max(a[1], b[1]) < min(a[3], b[3])


def grid(box, rows, columns):
    left, top, right, bottom = rect(box)
    width, height = (right - left) / columns, (bottom - top) / rows
    return [
        [left + col * width, top + row * height,
         left + (col + 1) * width, top + (row + 1) * height]
        for col in reversed(range(columns)) for row in range(rows)
    ]


def get_text(page, text_page, box):
    left, top, right, bottom = rect(box)
    width, height = page.get_size()
    return text_page.get_text_bounded(left * width, (1 - bottom) * height,
                                      right * width, (1 - top) * height).translate(DIGITS)


def read_key(page, text_page, region, answers):
    # Specify the number of columns/rows when entries share lines in the printed grid.
    for cell in grid(region["box"], region.get("rows", 1), region.get("columns", 1)):
        value = get_text(page, text_page, cell).replace("\u200f", "").replace("\u200e", "")
        for match in PAIR.finditer(value):
            number, letter, reverse_letter, reverse_number = match.groups()
            letter = (letter or reverse_letter).replace("ا", "أ").replace("إ", "أ")
            answers[int(number or reverse_number)].append(LETTERS.index(letter))


def crop(image, box, destination):
    width, height = image.size
    pixels = tuple(round(value * size) for value, size in zip(box, (width, height, width, height)))
    with image.crop(pixels) as card:
        if card.width < 1 or card.height < 1 or not any(lo != hi for lo, hi in card.getextrema()):
            raise ValueError(f"Empty or blank crop: {destination.name}")
        card.save(destination, format="PNG")
    if not destination.is_file() or not destination.stat().st_size:
        raise ValueError(f"Missing PNG: {destination.name}")
    with Image.open(destination) as saved:
        saved.verify()


def contact_sheet(folder, cards, answers, review_cards=()):
    thumbnails = []
    for number, path in sorted(cards.items()):
        choices = set(answers[number])
        answer = chr(65 + next(iter(choices))) if len(choices) == 1 else "REVIEW"
        thumbnails.append((f"Q{number}  |  {answer}", path))
    thumbnails.extend((f"PDF page {page}  |  REVIEW", path) for page, path in review_cards)
    if not thumbnails:
        return
    width, height, columns = 320, 265, 5
    sheet = Image.new("RGB", (width * columns, height * ((len(thumbnails) + columns - 1) // columns)), "white")
    draw = ImageDraw.Draw(sheet)
    for index, (label, path) in enumerate(thumbnails):
        x, y = index % columns * width, index // columns * height
        draw.text((x + 8, y + 6), label, fill="black")
        with Image.open(path) as thumbnail:
            thumbnail.thumbnail((width - 16, height - 30))
            position = (x + (width - thumbnail.width) // 2, y + 24)
            if thumbnail.mode == "RGBA":
                sheet.paste(thumbnail, position, thumbnail)
            else:
                sheet.paste(thumbnail, position)
    sheet.save(folder / "_contact_sheet.png")


def extract(args):
    config = load_json(args.config) if args.config else {}
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", args.pack):
        raise ValueError("--pack must be an ASCII slug")
    if not 2.5 <= args.scale <= 3:
        raise ValueError("--scale must be between 2.5 and 3")
    folder = args.data_dir / "quant_images" / args.pack
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "_contact_sheet.png").unlink(missing_ok=True)
    answers, cards, solutions, review = defaultdict(list), {}, {}, []
    seen = Counter()
    expected_next = args.start_number
    with pdfium.PdfDocument(args.pdf) as pdf:
        for page_no, page in enumerate(pdf, 1):
            with closing(page):
                settings = config.get("pages", {}).get(str(page_no), {})
                keys = settings.get("keys", [])
                key_boxes = [rect(region["box"]) for region in keys]
                with closing(page.get_textpage()) as text_page:
                    for region in keys:
                        read_key(page, text_page, region, answers)
                    if settings.get("skip_cards", False):
                        continue
                    items = settings.get("cards")
                    if items is None:
                        if args.crop is None:
                            review.append({"page": page_no, "issue": "missing_card_layout"})
                            continue
                        items = [{"box": box} for box in grid(args.crop, args.rows, args.columns)]
                    boxes = [rect(item["box"]) for item in items]
                    all_boxes = boxes + [rect(item["solution_box"]) for item in items if "solution_box" in item]
                    if any(overlap(a, b) for a, b in combinations(all_boxes, 2)) or any(
                        overlap(a, b) for a in all_boxes for b in key_boxes
                    ):
                        raise ValueError(f"Page {page_no}: question, solution or answer key regions overlap")
                    with closing(page.render(scale=args.scale)) as bitmap:
                        image = bitmap.to_pil().convert("RGB")
                    # Explicit cards are supplied in printed order. A badge region verifies the number from the PDF.
                    for item, box in zip(items, boxes):
                        number = item.get("number")
                        if "badge_box" in item:
                            badge = rect(item["badge_box"])
                            if not (box[0] <= badge[0] < badge[2] <= box[2] and
                                    box[1] <= badge[1] < badge[3] <= box[3]):
                                raise ValueError(f"Page {page_no}: badge must be inside its card")
                            numbers = re.findall(r"[0-9]+", get_text(page, text_page, badge))
                            if len(numbers) != 1 or (number is not None and number != int(numbers[0])):
                                review.append({"page": page_no, "box": box, "issue": "ambiguous_number"})
                                expected_next += 1
                                continue
                            number = int(numbers[0])
                        if number is None:
                            number = expected_next
                        if type(number) is not int or number < 1:
                            raise ValueError(f"Page {page_no}: expected a positive integer question number")
                        expected_next = number + 1
                        seen[number] += 1
                        if seen[number] > 1:
                            review.append({"page": page_no, "order_num": number, "issue": "duplicate_number"})
                            continue
                        try:
                            destination = folder / f"{number}.png"
                            crop(image, box, destination)
                            if "solution_box" in item:
                                solution = folder / f"{number}_sol.png"
                                crop(image, item["solution_box"], solution)
                                solutions[number] = solution.name
                            cards[number] = destination
                        except ValueError as error:
                            review.append({"page": page_no, "order_num": number, "issue": str(error)})

    records = []
    for number, path in sorted(cards.items()):
        found = set(answers[number])
        if len(found) != 1:
            review.append({"order_num": number, "issue": "ambiguous_answer" if found else "missing_answer",
                           "candidates": sorted(found)})
            continue
        if seen[number] == 1:
            records.append({
                "id": f"quant-{args.pack}-{number}", "section": "quant", "topic": args.topic,
                "source_pack": args.pack, "order_num": number, "image_key": f"quant_images/{args.pack}/{path.name}",
                "solution_image_key": f"quant_images/{args.pack}/{solutions[number]}" if number in solutions else None,
                "correct_index": found.pop(), "video_url": None, "video_timestamp": None,
            })
    for number in sorted(set(answers) - set(cards)):
        review.append({"order_num": number, "issue": "answer_without_card"})
    if not records:
        review.append({"issue": "no_importable_records"})
    contact_sheet(folder, cards, answers)
    write_json(args.data_dir / "quant_import.json", records)
    write_json(args.data_dir / "quant_needs_review.json", review)
    print(f"{len(records)} importable questions, {len(review)} review entries.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pdf", type=Path)
    parser.add_argument("--pack", required=True)
    parser.add_argument("--topic", required=True)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--crop", type=float, nargs=4, metavar=("LEFT", "TOP", "RIGHT", "BOTTOM"))
    parser.add_argument("--rows", type=int, default=1)
    parser.add_argument("--columns", type=int, choices=(1, 2), default=1)
    parser.add_argument("--start-number", type=int, default=1)
    parser.add_argument("--scale", type=float, default=3)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data")
    args = parser.parse_args()
    if args.rows < 1 or args.start_number < 1 or not args.topic.strip():
        parser.error("rows and start number must be positive, and topic is required")
    try:
        extract(args)
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
