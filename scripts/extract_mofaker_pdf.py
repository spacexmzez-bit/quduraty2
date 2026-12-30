"""Extract the 137-section Al-Mofaker quantitative PDF using its printed badges and footer answers."""

import argparse
import re
from collections import Counter, defaultdict
from contextlib import closing
from hashlib import file_digest
from pathlib import Path

import pypdfium2 as pdfium
from PIL import Image, ImageChops

from extract_quant_pdf import LETTERS, contact_sheet, get_text
from import_common import ROOT, write_json

SOURCE_SHA256 = "8a09d18fa53ce759917beca226f16c2525c7b466e6494ddd84873b89568c1767"
PACKS = 137
PAGES_PER_PACK = 12
KEY = re.compile(r"(?<!\S)([أابجد])\s*[:：]?\s*(?:اإلجابة|الإجابة|الاجابة)(?![\w])")
# The PDF text layer has overlapping or scrambled glyphs on these pages.
# Transcriptions are from the visible badge or red printed footer.
BADGES = {370: 4, 957: 8}
FOOTERS = {
    227: "ب", 267: "ب", 290: "ب", 328: "ب", 396: "أ", 437: "ب",
    584: "د", 778: "ب", 897: "أ", 900: "ج",
}
SECTION_CONFLICTS = {395: 23}
# Page 370 has a 4 printed over 9. Page 826 repeats the 10 on page 827.
# Keep the original pages for 4 and 10 and quarantine the extra pages.
EXTRA_BADGES = {370, 826}


def ink_area(image, box, primary, contrasts, minimum):
    region = image.crop(box)
    bands = region.split()
    mask = bands[primary].point(lambda value: 255 if value >= minimum else 0)
    for other, threshold in contrasts:
        difference = ImageChops.subtract(bands[primary], bands[other])
        mask = ImageChops.multiply(mask, difference.point(lambda value: 255 if value >= threshold else 0))
    return mask.getbbox()


def save_card(image, page_num, path):
    width, height = image.size
    margin = round(height * .004)
    header = ink_area(image, (0, 0, round(width * .145), round(height * .12)), 2,
                      ((0, 35), (1, 15)), 40)
    if not header:
        raise ValueError("Could not locate the section banner")
    footer_left, footer_top = round(width * .79), round(height * .90)
    footer_color, contrast = (2, ((0, 30), (1, 18))) if page_num == 872 else (0, ((1, 55), (2, 50)))
    footer = ink_area(image, (footer_left, footer_top, width, height), footer_color, contrast, 85)
    if not footer and page_num != 1053:
        raise ValueError("Could not locate the printed answer footer")

    # Some formulas and tables extend above the banner or below the footer.
    # Make only those two outside corners transparent, leaving every card pixel intact.
    alpha = Image.new("L", image.size, 255)
    alpha.paste(0, (0, 0, header[2] + margin, header[3] + margin))
    if footer:
        alpha.paste(0, (max(0, footer_left + footer[0] - margin),
                        footer_top + footer[1] - margin, width, height))
    ink = ImageChops.difference(image, Image.new("RGB", image.size, "white")).convert("L")
    extent = ImageChops.multiply(ink, alpha).point(lambda value: 255 if value > 13 else 0).getbbox()
    if extent is None:
        raise ValueError("Empty question crop")
    left, top, right, bottom = extent
    bounds = (max(0, left - 2 * margin), max(0, top - 2 * margin),
              min(width, right + 2 * margin), min(height, bottom + 2 * margin))
    card = image.crop(bounds)
    clipped_alpha = alpha.crop(bounds)
    if clipped_alpha.getextrema()[0] == 0:
        card.putalpha(clipped_alpha)
    card.save(path, format="PNG")
    with Image.open(path) as saved:
        saved.verify()


def extract(pdf_path, data_dir):
    # Page-specific transcriptions must never be applied to a different edition.
    with pdf_path.open("rb") as source:
        if file_digest(source, "sha256").hexdigest() != SOURCE_SHA256:
            raise ValueError("This preset is for the supplied 137-section Al-Mofaker PDF.")
    by_pack = defaultdict(dict)
    indices = defaultdict(lambda: defaultdict(list))
    reviews, records = [], []
    with pdfium.PdfDocument(pdf_path) as pdf:
        if len(pdf) != PACKS * PAGES_PER_PACK:
            raise ValueError("This layout expects 137 sections of 12 pages each")
        for position, page in enumerate(pdf):
            page_num = position + 1
            section, slot = divmod(position, PAGES_PER_PACK)
            pack = f"mofaker-{section + 1:03}"
            with closing(page), closing(page.get_textpage()) as text:
                if not slot:
                    cover = text.get_text_range()
                    if "١٠٠" not in cover or not any(word in cover for word in ("موقع", "مشترك")):
                        raise ValueError(f"Page {page_num} does not match the expected cover")
                    continue
                badge = get_text(page, text, [.905, .09, .965, .24])
                digits = "".join(re.findall(r"[0-9]", badge))
                number = BADGES.get(page_num, int(digits) if digits else None)
                footer_text = get_text(page, text, [.70, .90, 1, 1])
                found = set(KEY.findall(footer_text))
                letter = FOOTERS.get(page_num, next(iter(found)) if len(found) == 1 else None)
            by_pack[pack][page_num] = (number, letter, badge, footer_text)

        for index, (pack, items) in enumerate(by_pack.items(), 1):
            folder = data_dir / "quant_images" / pack
            folder.mkdir(parents=True, exist_ok=True)
            cards, review_cards = {}, []
            counts = Counter(number for page, (number, *_) in items.items() if page not in EXTRA_BADGES)
            for page_num, (number, letter, badge, footer_text) in items.items():
                issue = None
                if page_num in SECTION_CONFLICTS:
                    issue = "printed_section_conflict"
                elif page_num in EXTRA_BADGES or counts[number] > 1:
                    issue = "duplicate_printed_badge"
                elif number is None or not 1 <= number <= 11:
                    issue = "unrecognized_printed_badge"
                elif letter is None:
                    issue = "missing_or_ambiguous_printed_answer"

                if issue:
                    reviews.append({
                        "source_pack": pack, "source_page": page_num, "order_num": number,
                        "issue": issue, "badge_text": badge, "footer_text": footer_text,
                        "printed_section": SECTION_CONFLICTS.get(page_num),
                    })
                filename = f"_review_page_{page_num}.png" if issue else f"{number}.png"
                path = folder / filename
                try:
                    with closing(pdf[page_num - 1]) as page, closing(page.render(scale=3)) as bitmap:
                        with bitmap.to_pil().convert("RGB") as image:
                            save_card(image, page_num, path)
                except ValueError as error:
                    reviews.append({"source_pack": pack, "source_page": page_num,
                                    "issue": "invalid_crop", "detail": str(error)})
                    continue
                if issue:
                    reviews[-1]["review_image_key"] = f"quant_images/{pack}/{filename}"
                    if issue == "missing_or_ambiguous_printed_answer":
                        cards[number] = path
                    else:
                        review_cards.append((page_num, path))
                    continue
                correct_index = LETTERS.index("أ" if letter == "ا" else letter)
                cards[number] = path
                indices[pack][number].append(correct_index)
                records.append({
                    "id": f"quant-{pack}-{number}", "section": "quant", "topic": "تدريب كمي",
                    "source_pack": pack, "order_num": number, "image_key": f"quant_images/{pack}/{filename}",
                    "solution_image_key": None, "correct_index": correct_index,
                    "video_url": None, "video_timestamp": None,
                })
            contact_sheet(folder, cards, indices[pack], review_cards)
            if index % 20 == 0:
                print(f"Processed {index}/{PACKS} sections.", flush=True)

    records.sort(key=lambda record: (record["source_pack"], record["order_num"]))
    if len({record["id"] for record in records}) != len(records):
        raise ValueError("Duplicate generated question IDs")
    write_json(data_dir / "quant_import.json", records)
    write_json(data_dir / "quant_needs_review.json", reviews)
    print(f"{len(records)} importable questions across {len(by_pack)} sections; {len(reviews)} review entries.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pdf", type=Path)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data")
    args = parser.parse_args()
    extract(args.pdf, args.data_dir)


if __name__ == "__main__":
    main()
