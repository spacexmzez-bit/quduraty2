# Quduraty — Tahsili update

## Files

- `index.html`, `app.js`, `app.css`: Aptitude study app (single-section exams, installable as a PWA via `manifest.webmanifest` and `sw.js`).
- `study.js`: Worker routes under `/api/study/`, all protected by the `ACCESS_CODE` bearer.
- `legacy.html`: the previous Aptitude app (own questions, photos, word groups), linked from Settings.
- `tahsili.html`: separate Tahsili app with subject filter, groups, lessons, types, question cards, quizzes, stars, review and manual sync.
- `tahsili-template.json`: Tahsili import template. Upload it beside both HTML pages.
- `worker.js`: updated Worker based on the provided Worker code; the existing Aptitude routes remain at `/state`, `/batch`, etc. Tahsili uses `/tahsili/state`, `/tahsili/batch`, etc.
- `wrangler.toml`: deployment configuration. Fill in EVERY placeholder before deployment.
- `deploy.txt`: GitHub Actions workflow content. On GitHub create `.github/workflows/deploy.yml` and paste this text into it. Do not upload deploy.txt as a workflow and do not enable both GitHub Actions and Cloudflare Builds for the same Worker.
- `sql-guide.html`: open this page for the new Tahsili D1 schema with a copy button.

## Set up the backend first

1. Create a **new** D1 database for Tahsili. Open `sql-guide.html` and run its SQL in the new database's SQL console. Do not run it in your existing Aptitude database.
2. In `wrangler.toml`, use your EXISTING Worker name, existing Aptitude D1 name and database ID under binding `DB`, new Tahsili D1 name and database ID under `TAH_DB`, existing R2 bucket under `FILES`, and your exact frontend origin in `ALLOWED_ORIGINS`. Match all existing Worker settings and add any other pre-existing variables or bindings before deploying, since Wrangler configuration controls the deployed Worker.
3. Add GitHub repository secrets named `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Create `.github/workflows/deploy.yml` and paste the content of `deploy.txt`. Add `worker.js` and your edited `wrangler.toml` to the repository root. A push to `main` changing these files triggers deployment; the workflow can also be run manually. Keep the API token in GitHub secrets, never in repository code.
4. Confirm the existing Worker `/state` works and the new `/tahsili/state` returns an empty snapshot. If you use Cloudflare Builds instead, remove or disable the GitHub workflow to prevent double deployments.
5. Upload `index.html`, `tahsili.html`, and `tahsili-template.json` together in the same frontend directory. The Aptitude and Tahsili tabs link to each other. In each page use the same Worker base URL in إعداد المزامنة; Tahsili automatically uses its separate endpoint. Click مزامنة الآن on the relevant page to sync it. Merely opening a page does not sync.

Both sections use separate IndexedDB local vaults, sync caches and D1 databases. Delete all only clears the section where you invoke it, with server deletion on its next manual sync. R2 file objects are shared but identified by random keys; each page removes its own registered attachments. Old local copies on other devices require their own manual sync. Pending edits stay local until sync, and failures remain pending with details visible by pressing the red dot.

## Tahsili JSON

Use `tahsili-template.json` as a starting point. `subject` accepts رياضيات, فيزياء, أحياء, كيمياء, مهارات. Question `type` accepts خطأ, سؤال صعب, سؤال خادع. Groups contain `lessons`, each with `num`, `title`, and `questions`. A flat array or `{ "questions": [...] }` also works; each flat question needs `subject`, `type`, `group`, `lessonNum`, `lessonTitle`, `text`, `options`, and `correct`.

There are at most four option slots. Empty options are permitted, but at least one must be filled and the selected correct option must be filled. Original positions are preserved; for `["", "ب", "ج", ""]`, `correct: 2` means ج. Numeric answers are zero-based; set `indexBase: 1` on the question to use one-based numbers. Answers can also use A/B/C/D, أ/ب/ج/د, or an exact unique option text. Import validation happens before local writes. Attach photos using the add-question form; this template imports text and choices only.

## Testing and deployment

The delivered files were checked with JavaScript syntax validation and simulated parser and server isolation tests. A real browser and your Cloudflare account have not been used for deployment testing. After deployment, test with sample data: sync each section, create a Tahsili question with an empty option before the correct option, sync, reload and quiz; then test deletion in Tahsili and verify Aptitude is still present. No authentication is configured: anyone who knows the Worker URL can access and alter the data; origin restrictions do not prevent direct requests.

## Question data imports

The import tools write to the existing `quduraty` D1 database and
`quduraty-files` R2 bucket. The migration adds native tables alongside the
legacy `records` store. Existing questions and word meanings remain accessible
through the current app. New meanings can link to an imported question by ID
and are indexed by section, topic, and word.

With Wrangler configured for this project, apply the migration before enabling
imports. Use `--local` instead of `--remote` to rehearse against a local database.

```sh
wrangler d1 migrations apply quduraty --remote
wrangler d1 migrations list quduraty --remote
wrangler secret put ACCESS_CODE
wrangler deploy
```

Use the same `ACCESS_CODE` value in the GitHub Actions secret
`QUDURATY_ACCESS_CODE`. Set `QUDURATY_API_URL` to the Worker origin, without
`/api/admin/import`. The deploy job uses its existing `CLOUDFLARE_API_TOKEN`
and `CLOUDFLARE_ACCOUNT_ID` secrets. For CLI work, the Cloudflare credential
needs access to the target account and permission for the requested D1,
Worker, or R2 operation.

### Verbal from GitHub

Open **Actions → Import verbal Google Forms → Run workflow** on GitHub web.
On mobile, open the repository in a browser and request the desktop site if
**Run workflow** is hidden. Enter `single_url` for a one-form run. Leave it
empty to use all 15 entries and commit changed verbal data to the selected
branch. The branch must allow pushes from GitHub Actions for the commit step.
The workflow records real quiz responses under the configured collector name.
Use it with forms you are authorized to submit, including any subscriber
confirmation. Leave `push_to_worker` off for a review run.

The run summary reports how many questions each detected section contains
against the expected 13. Download the artifact to see the UTF-8 records,
review flags, and failed URLs. Review unexpected section counts, ambiguous
answers, and images before enabling `push_to_worker`. The parser leaves
questions with unresolved answers out of the upload data.

### Quantitative PDFs

With Python 3.12, install `pypdfium2` and `Pillow`, then run:

```sh
python scripts/extract_quant_pdf.py source.pdf --pack pack-01 --topic 'الهندسة' --config layout.json
```

For the attached 137-section Al-Mofaker PDF, use its preset. It skips the
section covers, reads the numbered badges and printed answer footers, and
writes one combined import with separate R2 paths and contact sheets for each
section. Review files include the source page for each conflict.

```sh
python scripts/extract_mofaker_pdf.py /path/to/mofaker.pdf
```

Measure crop boxes as `[left, top, right, bottom]` fractions from the top left
of each page. Config page numbers start at 1. Supply card boxes in printed order.
For a uniform layout, pass `--crop LEFT TOP RIGHT BOTTOM --rows N --columns 2`
to visit the right column before the left. The grid uses consecutive printed
numbers from `--start-number`; for gaps or restarts, specify `number` on each
card. Add a tight `badge_box` inside a card to read and verify its printed
number from the PDF text layer. Use explicit boxes when cards have different
sizes or require margin around formulas or diagrams.

```json
{
  "pages": {
    "1": {
      "cards": [
        {"number": 1, "box": [0.51, 0.12, 0.98, 0.55], "solution_box": [0.51, 0.56, 0.98, 0.74]},
        {"number": 2, "box": [0.02, 0.12, 0.49, 0.55]}
      ]
    },
    "2": {
      "skip_cards": true,
      "keys": [{"box": [0.10, 0.25, 0.90, 0.65], "columns": 2, "rows": 1}]
    }
  }
}
```

Set `keys` on any page where a printed answer grid appears. Each key cell or
column must contain selectable number/letter pairs. Set `rows` and `columns`
to split the grid when PDF text extraction mixes adjacent entries. Scanned
keys without selectable text go to review. The question PNGs always come from
the original page render.

Open `data/quant_images/<pack>/_contact_sheet.png`, check the labels against
the original key, and inspect the full PNGs for clipped badges, choices,
diacritics, formulas, or diagram edges. Resolve flags in
`data/quant_needs_review.json` before uploading. Each extraction writes one
pack to `data/quant_import.json`; save or upload that output before extracting
another pack. Use a new pack slug for a different source or numbering scheme.

Export `QUDURATY_API_URL` and `QUDURATY_ACCESS_CODE` in the shell. Then run:

```sh
python scripts/upload_to_cloudflare.py --quant data/quant_import.json
# Optional verbal-only import
python scripts/upload_to_cloudflare.py --verbal data/verbal_import.json
```

The uploader sends only referenced PNGs to R2 using their exact object keys.
It then posts JSON in batches using the Worker bearer secret. Retries upsert
by stable question ID and preserve attempts, review state, and existing
video or explanation fields when the import omits them. D1 stores the R2 keys.

### Roll out the verified verbal sections

In GitHub Actions, select **Roll out verified verbal sections** and choose
**Run workflow** on the main branch. This workflow has no inputs. It requires
the repository secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
`QUDURATY_API_URL`, and `QUDURATY_ACCESS_CODE`. The Worker must have a matching
`ACCESS_CODE` secret. The Cloudflare token needs access to the selected D1
database and permission to deploy the Worker.

The workflow applies the D1 migration, deploys the Worker, and uploads a backup
of the current verbal rows as an Actions artifact before replacement. The
replacement and its guards run together in a D1 batch. It stops if the database
has changed since the backup, unexpected schema is present, or existing user
progress, word links, legacy records, explanations, or videos reference the old
verbal rows. A stopped run needs review before retrying. Verification compares
the resulting rows against the checked-in file and prints the counts in the
Actions summary. Backup artifacts expire after 90 days.
