const LIMIT = 50;
const MAX_BYTES = 2 * 1024 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const IMAGE_KEY = /^quant_images\/[A-Za-z0-9_-]{1,80}\/[1-9]\d*(?:_sol)?\.png$/;
const encoder = new TextEncoder();

export async function authorized(request, secret) {
  const header = request.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ') || header.length > 4096) return false;
  const [expected, actual] = await Promise.all(
    [secret, header.slice(7)].map(value => crypto.subtle.digest('SHA-256', encoder.encode(value)))
  );
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(expected, actual);
  }
  const left = new Uint8Array(expected);
  const right = new Uint8Array(actual);
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left[i] ^ right[i];
  return mismatch === 0;
}

function text(value, max) {
  return typeof value === 'string' && value.length <= max && Boolean(value.trim()) &&
    !/^\s*data:/i.test(value);
}

export function valid(row) {
  if (!row || typeof row.id !== 'string' || !ID.test(row.id) ||
      !text(row.topic, 500) || !text(row.source_pack, 500) ||
      !Number.isSafeInteger(row.order_num) || row.order_num < 1 ||
      !Number.isInteger(row.correct_index) || row.correct_index < 0 || row.correct_index > 3 ||
      (row.passage_text != null && !text(row.passage_text, 50000)) ||
      (row.explanation_note != null && !text(row.explanation_note, 10000)) ||
      (row.video_url != null && (!text(row.video_url, 2000) || !/^https:\/\//i.test(row.video_url))) ||
      (row.video_timestamp != null && (!Number.isSafeInteger(row.video_timestamp) || row.video_timestamp < 0))) {
    return false;
  }
  if (row.section === 'quant') {
    const key = `quant_images/${row.source_pack}/${row.order_num}`;
    return typeof row.image_key === 'string' && IMAGE_KEY.test(row.image_key) &&
      row.image_key === `${key}.png` &&
      (row.solution_image_key == null || row.solution_image_key === `${key}_sol.png`) &&
      row.question_text == null && row.options == null && row.passage_text == null;
  }
  return row.section === 'verbal' &&
    Number.isSafeInteger(row.section_num) && row.section_num >= 1 && row.section_num <= 149 &&
    Number.isSafeInteger(row.source_order_num) && row.source_order_num >= 1 &&
    (row.variant == null || row.variant === 'blue') && text(row.question_text, 20000) &&
    Array.isArray(row.options) && row.options.length >= 2 && row.options.length <= 4 &&
    row.correct_index < row.options.length &&
    row.options.every(option => text(option, 10000)) &&
    row.image_key == null && row.solution_image_key == null;
}

const UPSERT = `
  INSERT INTO questions (
    id, section, topic, source_pack, order_num, passage_text, question_text,
    options_json, image_key, solution_image_key, correct_index, explanation_note,
    video_url, video_timestamp, section_num, source_order_num, variant
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    section=CASE WHEN questions.section=excluded.section THEN questions.section ELSE NULL END,
    topic=excluded.topic, source_pack=excluded.source_pack, order_num=excluded.order_num,
    section_num=excluded.section_num, source_order_num=excluded.source_order_num, variant=excluded.variant,
    passage_text=excluded.passage_text, question_text=excluded.question_text,
    options_json=excluded.options_json, image_key=excluded.image_key,
    solution_image_key=excluded.solution_image_key, correct_index=excluded.correct_index,
    explanation_note=COALESCE(excluded.explanation_note, questions.explanation_note),
    video_url=COALESCE(excluded.video_url, questions.video_url),
    video_timestamp=COALESCE(excluded.video_timestamp, questions.video_timestamp)
`;

export async function importQuestions(request, bindings, json) {
  if (!bindings.ACCESS_CODE) return json({ error: 'Import is disabled' }, 503);
  if (!await authorized(request, bindings.ACCESS_CODE)) return json({ error: 'Unauthorized' }, 401);

  const reader = request.body?.getReader();
  if (!reader) return json({ error: 'Empty import' }, 400);
  const decoder = new TextDecoder();
  let raw = '';
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      return json({ error: 'Import body exceeds 2 MiB' }, 413);
    }
    raw += decoder.decode(value, { stream: true });
  }
  raw += decoder.decode();
  let rows;
  try {
    rows = JSON.parse(raw);
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > LIMIT) {
    return json({ error: `Send a JSON array of 1–${LIMIT} questions` }, 400);
  }
  const seen = new Set();
  for (const [index, row] of rows.entries()) {
    if (!valid(row) || seen.has(row.id)) {
      return json({ error: `Invalid question or duplicate ID at index ${index}` }, 400);
    }
    seen.add(row.id);
  }

  if (rows.some(row => row.section === 'quant')) {
    if (!bindings.FILES) return json({ error: 'R2 binding FILES is missing' }, 503);
    // Check sequentially to stay under the Worker's simultaneous connection limit.
    for (const row of rows) {
      for (const key of [row.image_key, row.solution_image_key]) {
        if (key && !(await bindings.FILES.head(key))?.size) {
          return json({ error: `Missing or empty R2 object: ${key}` }, 422);
        }
      }
    }
  }

  const results = await bindings.DB.batch(rows.map(row => bindings.DB.prepare(UPSERT).bind(
    row.id, row.section, row.topic, row.source_pack, row.order_num, row.passage_text ?? null,
    row.question_text ?? null, row.options ? JSON.stringify(row.options) : null,
    row.image_key ?? null, row.solution_image_key ?? null, row.correct_index,
    row.explanation_note ?? null, row.video_url ?? null, row.video_timestamp ?? null,
    row.section_num ?? null, row.source_order_num ?? null, row.variant ?? null
  )));
  const imported = results.reduce((count, result) => count + (result.meta?.changes ?? 0), 0);
  if (imported !== rows.length) {
    return json({ error: 'D1 did not confirm every question', imported }, 500);
  }
  return json({ imported });
}
