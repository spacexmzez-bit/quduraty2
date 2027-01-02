// Study endpoints for the single-section frontend. Every route needs the ACCESS_CODE bearer.
// Uses the existing questions, attempts, review_state and word_meanings tables (no schema change).
import { authorized } from './admin-import.js';

const NOTE_SEP = '\n\u2063';
const FIELDS = `id, section, section_num, source_pack, order_num, source_order_num, passage_text,
  question_text, options_json, image_key, solution_image_key, correct_index, explanation_note, variant`;
const QUANT_NUM = "CAST(substr(q.source_pack, 9) AS INTEGER)"; // mofaker-014 -> 14
const NUM = `CASE WHEN q.section='verbal' THEN q.section_num ELSE ${QUANT_NUM} END`;

const shape = row => {
  const { options_json, ...rest } = row;
  return {
    ...rest,
    section_num: row.section === 'verbal' ? row.section_num : Number(row.source_pack.slice(8)),
    options: options_json ? JSON.parse(options_json) : null
  };
};
const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const isText = (value, max) => typeof value === 'string' && value.trim() && value.length <= max;

export async function study(request, env, json, url, headers) {
  if (!env.ACCESS_CODE) return json({ error: 'Study mode is disabled' }, 503);
  if (!await authorized(request, env.ACCESS_CODE)) return json({ error: 'Unauthorized' }, 401);
  const db = env.DB;
  const path = url.pathname.slice('/api/study/'.length);
  const all = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;

  if (request.method === 'GET') {
    if (path === 'overview') {
      const totals = await all(`SELECT q.section AS kind, ${NUM} AS num, count(*) AS total
        FROM questions q GROUP BY 1, 2 ORDER BY 1, 2`);
      const progress = await all(`SELECT q.id, q.section AS kind, ${NUM} AS num, r.last_result,
        r.is_flagged, r.wrong_count FROM review_state r JOIN questions q ON q.id=r.question_id`);
      return json({ totals, progress });
    }
    if (path === 'section') {
      const kind = url.searchParams.get('kind');
      const num = Number(url.searchParams.get('num'));
      if (!['verbal', 'quant'].includes(kind) || !Number.isInteger(num) || num < 1 || num > 999) {
        return json({ error: 'Invalid section' }, 400);
      }
      const rows = kind === 'verbal'
        ? await all(`SELECT ${FIELDS} FROM questions WHERE section='verbal' AND section_num=? ORDER BY order_num`, num)
        : await all(`SELECT ${FIELDS} FROM questions WHERE section='quant' AND source_pack=? ORDER BY order_num`,
            `mofaker-${String(num).padStart(3, '0')}`);
      return json({ questions: rows.map(shape) });
    }
    if (path === 'mistakes') {
      const kind = url.searchParams.get('kind') === 'quant' ? 'quant' : 'verbal';
      const rows = await all(`SELECT ${FIELDS.replace(/(\w+)(,|$)/g, 'q.$1$2')} FROM review_state r
        JOIN questions q ON q.id=r.question_id WHERE r.last_result=0 AND q.section=?
        ORDER BY r.updated_at DESC LIMIT 200`, kind);
      return json({ questions: rows.map(shape) });
    }
    if (path === 'history') {
      const days = await all(`SELECT date(a.created_at, '+3 hours') AS day, q.section AS kind,
        count(*) AS total, sum(a.is_correct) AS correct, sum(a.time_spent_ms) AS ms
        FROM attempts a JOIN questions q ON q.id=a.question_id GROUP BY 1, 2 ORDER BY 1 DESC LIMIT 60`);
      return json({ days });
    }
    if (path === 'meanings') {
      const rows = await all(`SELECT w.id, w.word, w.meaning, w.topic, w.source_question_id, q.section_num
        FROM word_meanings w LEFT JOIN questions q ON q.id=w.source_question_id
        WHERE w.section='verbal' ORDER BY w.rowid DESC`);
      return json({ meanings: rows.map(row => {
        const [meaning, note = ''] = row.meaning.split(NOTE_SEP);
        const fromTopic = Number(/(\d+)\s*$/.exec(row.topic)?.[1]) || null;
        return { id: row.id, word: row.word, meaning, note, section_num: fromTopic ?? row.section_num };
      }) });
    }
    if (path === 'image') {
      const key = url.searchParams.get('key') || '';
      if (!/^quant_images\/[A-Za-z0-9_-]{1,80}\/[1-9]\d*(?:_sol)?\.png$/.test(key)) {
        return json({ error: 'Invalid image key' }, 400);
      }
      const object = await env.FILES?.get(key);
      if (!object) return json({ error: 'Image not found' }, 404);
      return new Response(object.body, { headers: { ...headers, 'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
    }
    return json({ error: 'Not found' }, 404);
  }

  if (request.method !== 'POST') return json({ error: 'Not found' }, 404);
  const raw = await request.text();
  if (raw.length > 100000) return json({ error: 'Request too large' }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid JSON' }, 400); }

  if (path === 'answer') {
    // selected === null records a timeout as a mistake without adding an attempt row.
    const items = body?.items;
    if (!Array.isArray(items) || !items.length || items.length > 200 || !items.every(item =>
      isId(item.attemptId) && isId(item.questionId) && Number.isSafeInteger(item.ms) && item.ms >= 0 &&
      (item.selected === null || (Number.isInteger(item.selected) && item.selected >= 0 && item.selected <= 3)))) {
      return json({ error: 'Invalid answers' }, 400);
    }
    const found = await all('SELECT id, correct_index FROM questions WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(items.map(item => item.questionId)));
    const correct = new Map(found.map(row => [row.id, row.correct_index]));
    const seen = new Set((await all('SELECT id FROM attempts WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(items.map(item => item.attemptId)))).map(row => row.id));
    const statements = [];
    for (const item of items) {
      // A retried request must not count twice.
      if (!correct.has(item.questionId) || seen.has(item.attemptId)) continue;
      seen.add(item.attemptId);
      const ok = item.selected === correct.get(item.questionId) ? 1 : 0;
      if (item.selected !== null) {
        statements.push(db.prepare(`INSERT INTO attempts(id, question_id, selected_index, is_correct, time_spent_ms)
          VALUES(?,?,?,?,?)`).bind(item.attemptId, item.questionId, item.selected, ok, item.ms));
      }
      statements.push(db.prepare(`INSERT INTO review_state(question_id, streak, wrong_count, last_result)
        VALUES(?,?,?,?) ON CONFLICT(question_id) DO UPDATE SET
        streak=CASE WHEN excluded.last_result=1 THEN review_state.streak+1 ELSE 0 END,
        wrong_count=review_state.wrong_count+excluded.wrong_count,
        last_result=excluded.last_result, updated_at=CURRENT_TIMESTAMP`)
        .bind(item.questionId, ok, 1 - ok, ok));
    }
    if (statements.length) await db.batch(statements);
    return json({ saved: true });
  }

  if (path === 'flag') {
    if (!isId(body?.questionId) || typeof body.flagged !== 'boolean') return json({ error: 'Invalid flag' }, 400);
    await db.prepare(`INSERT INTO review_state(question_id, is_flagged)
      SELECT id, ? FROM questions WHERE id=?
      ON CONFLICT(question_id) DO UPDATE SET is_flagged=excluded.is_flagged, updated_at=CURRENT_TIMESTAMP`)
      .bind(body.flagged ? 1 : 0, body.questionId).run();
    return json({ saved: true });
  }

  if (path === 'meanings') {
    if (!isId(body?.id)) return json({ error: 'Invalid meaning' }, 400);
    if (body.action === 'delete') {
      await db.prepare('DELETE FROM word_meanings WHERE id=?').bind(body.id).run();
      return json({ saved: true });
    }
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    const num = body.sectionNum;
    if (!isText(body.word, 200) || !isText(body.meaning, 2000) || note.length > 500 ||
        !Number.isInteger(num) || num < 1 || num > 149 ||
        (body.questionId != null && !isId(body.questionId))) {
      return json({ error: 'Invalid meaning' }, 400);
    }
    const meaning = body.meaning.trim() + (note ? NOTE_SEP + note : '');
    await db.prepare(`INSERT INTO word_meanings(id, word, meaning, section, topic, source_question_id)
      VALUES(?,?,?,'verbal',?,(SELECT id FROM questions WHERE id=?))
      ON CONFLICT(id) DO UPDATE SET word=excluded.word, meaning=excluded.meaning, topic=excluded.topic`)
      .bind(body.id, body.word.trim(), meaning, `القسم ${num}`, body.questionId ?? null).run();
    return json({ saved: true });
  }

  return json({ error: 'Not found' }, 404);
}
