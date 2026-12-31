"""Parse score pages and quarantine questions whose displayed answer cannot be matched."""

import argparse
import json
import re
from collections import Counter
from pathlib import Path

from bs4 import BeautifulSoup

from import_common import ROOT, digest, load_json, normalized, write_json

EXPECTED = 13
WRAPPER = "[role=listitem], .Qr7Oae, [data-question]"
CHOICE = "[role=radio], [role=checkbox], [data-option]"
CORRECT = re.compile(r"^(?:Correct answers?|الإجاب(?:ة|ات) الصحيحة)\s*[:：]?\s*$", re.I)
RIGHT = re.compile(r"^(?:Correct(?: answer)?|إجابة صحيحة|صحيح)$", re.I)
ZERO = re.compile(r"^[٠0]\s*/\s*[٠0]$")
SETUP = re.compile(r"اسم الطالب|اسمك|^الاسم\s*[:：]?$|^name\s*[:：]?$|كلمة المرور|مشترك|[اأ]قسم|^تأكيد$", re.I)
READING = re.compile(r"استيعاب المقروء|فهم المقروء|قراءة", re.I)
PASSAGE = re.compile(r"^(?:القطعة|النص|اقرأ (?:النص|القطعة)|passage\b)", re.I)


def visible_text(node):
    if node is None:
        return ""
    # Preserve text nodes and authored line breaks. Strip only boundary whitespace.
    pieces = []
    for child in node.descendants:
        if getattr(child, "name", None) == "br":
            pieces.append("\n")
        elif isinstance(child, str) and child.parent.name not in {"script", "style", "svg"}:
            pieces.append(str(child))
    return "".join(pieces).strip()


def title_text(node):
    if node is None:
        return ""
    copy = BeautifulSoup(str(node), "html.parser")
    for extra in copy.select('[aria-hidden="true"], [data-points]'):
        extra.decompose()
    return visible_text(copy)


def parameters(card):
    node = card if card.has_attr("data-params") else card.select_one("[data-params]")
    if node:
        raw = node.get("data-params", "")
        if raw.startswith("%.@."):
            try:
                return json.loads(raw[4:])[0]
            except (ValueError, IndexError, TypeError):
                pass
    return None


def option_text(node):
    return (node.get("data-option") or visible_text(node.select_one(".aDTYNe, .docssharedWizToggleLabeledLabelText"))
            or node.get("data-value") or node.get("aria-label") or visible_text(node))


def answer_texts(card, choices, points):
    answers = []
    for choice in choices:
        label = choice.find_parent("label")
        marker = [choice, *choice.select("[aria-label], [data-correct]")]
        if label:
            marker.extend(label.select("[aria-label], [data-correct]"))
        if any(node.get("data-correct") == "true" or RIGHT.fullmatch(node.get("aria-label", ""))
               for node in marker):
            answers.append(option_text(choice))
    for marker in card.select("[data-correct-answer]"):
        answers.append(marker.get("data-correct-answer") or visible_text(marker))
    for label in card.find_all(string=CORRECT):
        node = label.parent
        for _ in range(4):
            if node is None or node is card:
                break
            sibling = node.find_next_sibling()
            if sibling is not None:
                text = visible_text(sibling)
                if text:
                    answers.append(text)
                    break
            node = node.parent
    # A fully credited radio response can be the only answer indication.
    if not answers and any(full_credit(value) for value in points):
        checked = [choice for choice in choices if choice.get("aria-checked") == "true"]
        if len(checked) == 1 and checked[0].get("role") == "radio":
            answers.append(option_text(checked[0]))
    return {normalized(answer) for answer in answers if answer}


def full_credit(value):
    parts = value.split("/")
    return len(parts) == 2 and all(part.strip().isdecimal() for part in parts) and (
        int(parts[0]) == int(parts[1]) > 0
    )


def parse_form(html, pack, url, records, seen, review, stats):
    soup = BeautifulSoup(html, "html.parser")
    topic, passage, ordinal = "", None, 0
    passage_fresh = False
    active_heading, chunk_index = "", 0
    sections, duplicates = [], 0

    def flag(issue, **fields):
        review.append({"url": url, "source_pack": pack, "topic": topic or None, "issue": issue, **fields})

    def begin(title):
        nonlocal topic, passage, active_heading, chunk_index
        active_heading = title
        topic = title
        chunk_index = 0
        passage = None

    def next_question():
        nonlocal topic, passage, chunk_index
        if not active_heading:
            begin("(unlabeled section)")
            flag("missing_section_title")
        if chunk_index == 0 or sections[-1]["count"] == EXPECTED:
            chunk_index += 1
            topic = f"{active_heading} {chunk_index}"
            sections.append({"topic": topic, "count": 0})
            # These numbered topics are inferred groups, not headings found in the form.
        sections[-1]["count"] += 1

    # Ignore headings inside cards; the outermost wrapper owns that content.
    for node in soup.select(f'{WRAPPER}, [data-section], [data-passage], [role=heading][aria-level="2"], h2'):
        if any(parent is not node and (parent.get("role") == "listitem"
               or "Qr7Oae" in parent.get("class", []) or parent.has_attr("data-question"))
               for parent in node.parents if parent.name):
            continue
        heading = node.select_one('.M7eMe') or node.select_one('[role=heading], .HoXoMd, [data-question-text]')
        if node.get("role") == "heading":
            heading = node.select_one(".M7eMe") or node
        title = node.get("data-section") or node.get("data-passage") or title_text(heading or node)
        if node.has_attr("data-section"):
            begin(title)
            continue
        if node.has_attr("data-passage"):
            passage = title
            passage_fresh = True
            continue
        params = parameters(node)
        kind = params[3] if params and len(params) > 3 else None
        if params and len(params) > 2 and isinstance(params[1], str):
            title = params[1].strip()
        description = (
            params[2].strip() if params and isinstance(params[2], str) else
            visible_text(node.select_one("[data-description], .spb5Rd, .gubaDc"))
        )
        choices = []
        for choice in node.select(CHOICE):
            if choice.find_parent(class_="D42QGf"):
                continue
            if choice.name != "div" or not choice.has_attr("data-option"):
                choices.append(choice)
        options = [option_text(choice) for choice in choices]
        if params and kind in (2, 4) and len(params) > 4 and params[4]:
            raw_options = params[4][0][1]
            if raw_options and all(isinstance(item[0], str) for item in raw_options):
                options = [item[0] for item in raw_options]
        points = [normalized(visible_text(item)) for item in node.select("[data-points], .Jz7V1, .RGoode")]

        if not options:
            if node.select_one('[role=textbox]'):
                if title and not SETUP.search(title):
                    passage = title
                    passage_fresh = True
                continue
            if kind in (0, 1) or (title and (SETUP.search(title) or re.match(r"ملاحظة", title))):
                continue
            if title and (PASSAGE.search(title) or (topic and READING.search(topic) and kind == 6)):
                passage = description if description and re.match(r"اقرأ", title) else "\n".join(
                    part for part in (title, description) if part
                )
                passage_fresh = True
            elif title and (kind in (6, 8) or node.name == "h2"
                            or node.get("aria-level") == "2" or heading):
                begin(title)
                if description and READING.search(title):
                    passage = description
            continue
        if (len(options) < 2 and SETUP.search(" ".join([title, *options]))) or (
            any(ZERO.fullmatch(value) for value in points)
        ):
            continue
        next_question()
        ordinal += 1
        groups = [group for group in node.select('[role=radiogroup]') if not group.find_parent(class_="D42QGf")]
        if groups and any(not group.select_one('[role=radio][aria-checked="true"]') for group in groups):
            flag("unanswered_question", order_num=ordinal, question_text=title,
                 passage_text=passage, options=options)
        if not title or not 2 <= len(options) <= 4 or not all(value.strip() for value in options):
            flag("invalid_question_or_options", order_num=ordinal, question_text=title, options=options)
            continue
        has_image = bool(node.select_one("img:not([aria-hidden=true])"))
        if has_image:
            stats["image warnings"] += 1
            flag("image", order_num=ordinal, question_text=title)
        # The forms often put reading passages at the start or end of a
        # group. Stop carrying a passage only at an identifiable new
        # analogy or fill-in-the-blank, not at an inferred 13-item boundary.
        # Parentheses often contain an alternate wording of the same analogy.
        analogy_title = re.split(r"[(（]", title, maxsplit=1)[0].strip()
        pair = re.fullmatch(r"\s*([^:：\n؟?./]{1,45})\s*[:：]\s*([^:：\n؟?./]{1,45})\s*", analogy_title)
        analogy = bool(pair and len(pair[1].split()) <= 3 and len(pair[2].split()) <= 3)
        refers_to_reading = bool(re.search(
            r"النص|الفقرة|القطعة|الكاتب|الضمير|المقال|\bورد\b|المذكور|جملة|عبارة|العبارة|علاقة|قبلها|بعدها",
            title,
        ))
        completion = (sections[-1]["count"] <= 8 and
                      bool(re.search(r"\.{3,}|…|_{3,}", title)) and not refers_to_reading)
        analogy_refers_to_reading = bool(re.search(
            r"النص|الفقرة|القطعة|الكاتب|الضمير|المقال|\bورد\b|المذكور|جملة|عبارة|العبارة|علاقة|قبلها|بعدها",
            analogy_title,
        ))
        if (analogy and not analogy_refers_to_reading) or (not passage_fresh and completion):
            passage = None
        passage_fresh = False
        explicit_passage = node.select_one("[data-passage-text]")
        if explicit_passage:
            passage = explicit_passage.get("data-passage-text") or visible_text(explicit_passage)
        elif description and (PASSAGE.search(description) or (READING.search(topic) and len(description) >= 100)):
            passage = description
        if PASSAGE.search(title) and description:
            passage, title = title, description
        answers = answer_texts(node, choices, points)
        matches = [index for index, option in enumerate(options) if normalized(option) in answers]
        if len(answers) != 1 or len(matches) != 1:
            stats["missing answers"] += 1
            flag("missing_or_ambiguous_answer", order_num=ordinal, question_text=title,
                 passage_text=passage, options=options, revealed_answers=sorted(answers))
            continue
        fingerprint = digest([normalized(title), sorted(normalized(option) for option in options)])
        if fingerprint in seen:
            duplicates += 1
            flag("duplicate_question", order_num=ordinal, question_text=title,
                 first_source=seen[fingerprint])
            continue
        seen[fingerprint] = {"source_pack": pack, "order_num": ordinal}
        records.append({"id": f"verbal-{fingerprint}", "section": "verbal", "topic": topic,
                        "source_pack": pack, "order_num": ordinal, "passage_text": passage,
                        "question_text": title, "options": options, "correct_index": matches[0],
                        "has_image": has_image})

    for section in sections:
        if section["count"] != EXPECTED:
            review.append({"url": url, "source_pack": pack, "topic": section["topic"],
                           "issue": "section_count", "count": section["count"], "expected": EXPECTED})
    if not sections:
        flag("no_sections_detected")
    stats["duplicates removed"] += duplicates
    return sections


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raw-dir", type=Path, default=ROOT / "raw")
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data")
    args = parser.parse_args()
    folder = args.raw_dir / "forms_html"
    records, seen, review, stats, section_lines = [], {}, [], Counter(), []
    for row in load_json(folder / "manifest.json"):
        url, pack = row["url"], row["source_pack"]
        if row.get("error") or row.get("warning"):
            review.append({"url": url, "source_pack": pack, "issue": row.get("error") or row["warning"]})
        if not row.get("file"):
            continue
        file = folder / Path(row["file"]).name
        previous = len(review)
        sections = parse_form(file.read_text(encoding="utf-8"), pack, url, records, seen, review, stats)
        if any(item["issue"] == "no_sections_detected"
               for item in review[previous:]):
            with (args.raw_dir / "failed_urls.txt").open("a", encoding="utf-8") as failed:
                failed.write(f"{url} | No sections detected\n")
        stats["forms parsed"] += 1
        for index, section in enumerate(sections, 1):
            marker = "OK" if section["count"] == EXPECTED else "REVIEW"
            section_lines.append(f"- {pack} / {index}. {section['topic']} — {section['count']}/{EXPECTED} ({marker})")
    write_json(args.data_dir / "verbal_import.json", records)
    write_json(args.data_dir / "verbal_needs_review.json", review)
    unanswered = [item for item in review if item["issue"] in (
        "unanswered_question", "missing_or_ambiguous_answer"
    )]
    write_json(args.data_dir / "verbal_unanswered.json", unanswered)
    # Coalesce overlapping flags for the same question in the readable report.
    questions = {}
    for item in unanswered:
        key = (item["url"], item.get("order_num"))
        if key not in questions or item["issue"] == "missing_or_ambiguous_answer":
            questions[key] = item
    lines = ["# Questions needing answers", "",
             "These questions need review because the form response was unanswered or the correct answer could not be matched.", ""]
    for item in questions.values():
        lines.extend([f"## {item['source_pack']} — question {item.get('order_num', '?')}",
                      "", f"Form: {item['url']}", "", item.get("question_text", ""), ""])
        if item.get("passage_text"):
            lines.extend(["Passage:", "", item["passage_text"], ""])
        lines.extend(f"{index}. {option}" for index, option in enumerate(item.get("options", []), 1))
        lines.append("")
    if not questions:
        lines.extend(["No unanswered or unresolved questions were found.", ""])
    (args.data_dir / "verbal_unanswered.md").write_text("\n".join(lines), encoding="utf-8")
    print("## Verbal import")
    print()
    for label in ("forms parsed", "duplicates removed", "missing answers", "image warnings"):
        print(f"- {label.capitalize()}: {stats[label]}")
    print(f"- Extracted: {len(records)}")
    print(f"- Review entries: {len(review)}")
    print()
    print("### Questions per section")
    print()
    print("Numbered topics are inferred from consecutive groups of 13; short groups need review.")
    print()
    print("\n".join(section_lines) or "No sections found.")


if __name__ == "__main__":
    main()
