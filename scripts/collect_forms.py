"""Collect score pages in isolated, headless Chromium sessions."""

import argparse
import random
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Error, TimeoutError, expect, sync_playwright

from import_common import ROOT, write_json

NEXT = re.compile(r"^(Next|التالي)$", re.I)
SUBMIT = re.compile(r"^(Submit|إرسال)$", re.I)
SCORE = re.compile(r"^(View score|عرض (النتيجة|الدرجة))$", re.I)
CORRECT = re.compile(r"Correct answers?|الإجاب(?:ة|ات) الصحيحة", re.I)
CONFIRM = re.compile(r"مشترك|[اأ]قسم|تأكيد")
YES = re.compile(r"^(?:نعم|أوافق|موافق|yes|i agree)$", re.I)
NEGATIVE = re.compile(r"غير مشترك|لست مشترك|لا [اأ]قسم|عدم التأكيد")


def sources(path, single, pack):
    entries = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            url, title = (part.strip() for part in line.split("|", 1))
            entries.append((url, title))
    if single:
        return [(single, pack or dict(entries).get(single, single))]
    return entries


class IncompleteResponse(ValueError):
    """Google Forms did not retain all of the selected answers."""


def verify_score_responses(score_page):
    # The score page shows submitted choices in its original radiogroups.
    # Revealed answers use separate controls and cannot verify a submission.
    groups = score_page.locator('.Qr7Oae [role=radiogroup]:has([role=radio])')
    missing = groups.evaluate_all("""groups => groups.filter(group =>
        !group.closest('.D42QGf') &&
        !group.querySelector('[role=radio][aria-checked="true"]')
    ).length""")
    if missing:
        raise IncompleteResponse(f"Score page has {missing} unanswered multiple-choice questions")


def fill_page(page, name):
    # Google Forms uses one listitem per question, including checkbox groups.
    # Google uses nested listitems for checkbox options. Only visit question cards,
    # otherwise the same option can be clicked again while its state is updating.
    cards = page.locator(".Qr7Oae[role=listitem]").filter(visible=True)
    if not cards.count():
        cards = page.locator('[role=listitem]:not([role=listitem] [role=listitem])').filter(visible=True)
    selections = []
    for card in cards.all():
        for field in card.locator("input[type=text], textarea").filter(visible=True).all():
            if field.is_editable() and (field.get_attribute("required") is not None
                                        or field.get_attribute("aria-required") == "true"):
                field.fill(name)
        for role in ("radio", "checkbox"):
            choices = card.get_by_role(role).filter(visible=True)
            choices = [choice for choice in choices.all() if choice.is_enabled()
                       and choice.get_attribute("data-value") != "__other_option__"]
            if not choices:
                continue
            labels = [choice.get_attribute("aria-label") or choice.get_attribute("data-value")
                      or choice.inner_text() for choice in choices]
            heading = card.get_by_role("heading").first
            prompt = heading.inner_text() if heading.count() else card.inner_text()
            confirmation = len(choices) <= 2 and CONFIRM.search(" ".join([prompt, *labels]))
            affirm = [choice for choice, label in zip(choices, labels)
                      if confirmation and (CONFIRM.search(label) or YES.fullmatch(label.strip()))
                      and not NEGATIVE.search(label)]
            if confirmation and len(choices) > 1 and len(affirm) != 1:
                raise ValueError("Subscriber prompt has no unambiguous affirmative option")
            selected = affirm[0] if len(affirm) == 1 else choices[0]
            if selected.get_attribute("aria-checked") != "true":
                selected.click()
            if selected.get_attribute("aria-checked") is not None:
                try:
                    expect(selected).to_have_attribute("aria-checked", "true", timeout=5000)
                except AssertionError as error:
                    raise IncompleteResponse("Google Forms did not record a selected option") from error
                selections.append(selected)
    for choice in selections:
        recorded = choice.evaluate("""choice => {
            const input = choice.closest('[data-input]')
                ?.querySelector('input[type=hidden][name^="entry."]');
            return choice.getAttribute('aria-checked') === 'true' && (!input || input.value !== '');
        }""")
        if not recorded:
            raise IncompleteResponse("Google Forms cleared a selected option before submission")


def collect(browser, url, name):
    target = urlsplit(url)
    if target.scheme != "https" or target.hostname not in {"forms.gle", "docs.google.com"}:
        raise ValueError("Expected a HTTPS Google Forms URL")
    with browser.new_context(locale="ar") as context:
        page = context.new_page()
        page.set_default_timeout(12_000)
        page.goto(url, wait_until="domcontentloaded", timeout=30_000)
        if urlsplit(page.url).hostname != "docs.google.com":
            raise ValueError("Google Forms redirect did not reach docs.google.com")
        # Forms can render its shell before the interactive controls finish initializing.
        page.wait_for_load_state("load", timeout=30_000)
        seen = set()
        for _ in range(250):
            form = page.locator("form").first
            form.wait_for()
            history = form.locator('input[name="pageHistory"]')
            signature = history.get_attribute("value") if history.count() else form.inner_text()
            if signature in seen:
                raise ValueError("Form did not advance after Next")
            seen.add(signature)
            page.wait_for_load_state("load", timeout=30_000)
            fill_page(page, name)
            submit = page.get_by_role("button", name=SUBMIT)
            if submit.count():
                submit.click()
                break
            for attempt in range(3):
                page.get_by_role("button", name=NEXT).click()
                if not history.count():
                    break
                try:
                    page.wait_for_function(
                        """previous => {
                            const field = document.querySelector('[name=pageHistory]');
                            return field && field.value !== previous;
                        }""",
                        arg=signature, timeout=10_000,
                    )
                    break
                except Error as error:
                    invalid = page.locator('[aria-invalid=true], [role=alert]:not(:empty)')
                    details = []
                    for field in invalid.all():
                        if not field.is_visible():
                            continue
                        card = field.locator("xpath=ancestor::*[@role='listitem'][1]")
                        heading = card.get_by_role("heading").first
                        details.append(heading.inner_text() if heading.count() else field.inner_text())
                    if attempt == 2:
                        raise ValueError("Form did not advance after Next" +
                                         (": " + "; ".join(details) if details else "")) from error
                    fill_page(page, name)
                    page.wait_for_timeout(1000)
        else:
            raise ValueError("Too many form pages")

        score = page.get_by_role("link", name=SCORE).or_(page.get_by_role("button", name=SCORE)).first
        score.wait_for()
        prior_url = page.url
        opened = []
        context.on("page", lambda new_page: opened.append(new_page))
        score.click()
        deadline = time.monotonic() + 12
        while not opened and page.url == prior_url and score.is_visible():
            if time.monotonic() >= deadline:
                raise ValueError("View score did not open a score page")
            page.wait_for_timeout(100)
        score_page = opened[0] if opened else page
        score_page.wait_for_load_state("domcontentloaded")
        verify_score_responses(score_page)
        markup = score_page.content()
        warning = None
        if not CORRECT.search(markup) and not re.search(r'aria-label="(?:Correct|إجابة صحيحة)"', markup, re.I):
            warning = "No recognizable revealed-answer markers; inspect saved HTML"
        return markup, warning


def collect_with_retry(browser, url, name):
    for attempt in range(2):
        try:
            return collect(browser, url, name)
        except (TimeoutError, IncompleteResponse) as error:
            if attempt:
                raise
            print(f"Retrying form after: {str(error).splitlines()[0]}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--urls", type=Path, default=ROOT / "raw/urls.txt")
    parser.add_argument("--url")
    parser.add_argument("--source-pack")
    parser.add_argument("--name", default="مراجع شخصي")
    parser.add_argument("--raw-dir", type=Path, default=ROOT / "raw")
    parser.add_argument("--chromium-executable", type=Path)
    args = parser.parse_args()
    entries = sources(args.urls, args.url, args.source_pack)
    output = args.raw_dir / "forms_html"
    output.mkdir(parents=True, exist_ok=True)
    manifest, failures = [], []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True, executable_path=args.chromium_executable)
        try:
            for index, (url, pack) in enumerate(entries, 1):
                slug = re.sub(r"[^\w-]+", "-", pack).strip("-")[:75] or "form"
                row = {"url": url, "source_pack": pack}
                try:
                    markup, warning = collect_with_retry(browser, url, args.name)
                    name = f"{index:02d}_{slug}.html"
                    (output / name).write_text(markup, encoding="utf-8")
                    row["file"] = name
                    if warning:
                        row["warning"] = warning
                except (Error, ValueError) as error:
                    row["error"] = str(error).splitlines()[0]
                if row.get("error") or row.get("warning"):
                    failures.append(f"{url} | {row.get('error') or row['warning']}")
                manifest.append(row)
                print(f"{index}/{len(entries)} {pack}: {row.get('error') or row.get('warning') or 'saved'}", flush=True)
                if index < len(entries):
                    time.sleep(random.uniform(2, 3))
        finally:
            browser.close()
    write_json(output / "manifest.json", manifest)
    (args.raw_dir / "failed_urls.txt").write_text("".join(f"{line}\n" for line in failures), encoding="utf-8")


if __name__ == "__main__":
    main()
