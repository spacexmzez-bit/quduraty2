import { authorized, valid } from './admin-import.js';

const COLUMNS = ['id','section','topic','source_pack','order_num','passage_text','question_text',
  'options_json','image_key','solution_image_key','correct_index','explanation_note','video_url',
  'video_timestamp','created_at','section_num','source_order_num','variant'];

export async function replaceVerbal(request, env, json) {
  if (!env.ACCESS_CODE) return json({error: 'Import is disabled'}, 503);
  if (!await authorized(request, env.ACCESS_CODE)) return json({error: 'Unauthorized'}, 401);
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > 8 * 1024 * 1024) return json({error: 'Request too large'}, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({error: 'Invalid JSON'}, 400); }
  const rows = body?.rows, previous = body?.previous;
  if (!Array.isArray(rows) || rows.length !== 1828 ||
      !Array.isArray(previous) || ![1802, 1828].includes(previous.length) ||
      new Set(rows.map(row => row.id)).size !== rows.length ||
      new Set(rows.map(row => row.section_num)).size !== 149 ||
      rows.some(row => row.section !== 'verbal' || !valid(row)) ||
      new Set(previous.map(row => row.id)).size !== previous.length ||
      previous.some(row => row.section !== 'verbal' || typeof row.id !== 'string' || !row.id.startsWith('verbal-'))) {
    return json({error: 'Invalid rollout dataset or snapshot'}, 400);
  }
  const guard = `INSERT INTO questions(id,section,topic,source_pack,order_num,correct_index)
    SELECT '__rollout_guard__','invalid','guard','guard',1,0 WHERE
      (SELECT count(*) FROM questions WHERE section='verbal') != ?
      OR EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT IN
        ('_cf_KV','questions','attempts','review_state','word_meanings','records','meta',
         'qd_migrations','qd_sync_meta','d1_migrations','sqlite_sequence'))
      OR EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name NOT IN
        ('attempts_no_delete','attempts_no_update','attempts_no_replace'))
      OR EXISTS(SELECT 1 FROM pragma_table_info('questions') WHERE name NOT IN
        ('id','section','topic','source_pack','order_num','passage_text','question_text','options_json',
         'image_key','solution_image_key','correct_index','explanation_note','video_url','video_timestamp',
         'created_at','section_num','source_order_num','variant'))
      OR EXISTS(SELECT 1 FROM questions q WHERE q.section='verbal'
        AND (q.explanation_note IS NOT NULL OR q.video_url IS NOT NULL OR q.video_timestamp IS NOT NULL))
      OR EXISTS(SELECT 1 FROM attempts a JOIN questions q ON q.id=a.question_id WHERE q.section='verbal')
      OR EXISTS(SELECT 1 FROM review_state r JOIN questions q ON q.id=r.question_id WHERE q.section='verbal')
      OR EXISTS(SELECT 1 FROM word_meanings w JOIN questions q ON q.id=w.source_question_id WHERE q.section='verbal')
      -- D1 bills every row scanned (free tier: 5M a day). Only records that mention
      -- the ID prefix are matched against the questions; expanding all JSON was ~2.5M reads.
      OR EXISTS(SELECT 1 FROM (SELECT data FROM records WHERE instr(data,'verbal-')>0) r
        CROSS JOIN questions q ON instr(r.data,q.id)>0 WHERE q.section='verbal')`;
  const statements = [env.DB.prepare(guard).bind(previous.length)];
  const comparisons = COLUMNS.map(col => `NOT (q.${col} IS json_extract(j.value,'$.${col}'))`).join(' OR ');
  const compare = `INSERT INTO questions(id,section,topic,source_pack,order_num,correct_index)
    SELECT '__rollout_guard__','invalid','guard','guard',1,0 WHERE EXISTS(
      SELECT 1 FROM json_each(?) j LEFT JOIN questions q ON q.id=json_extract(j.value,'$.id')
      WHERE q.id IS NULL OR ${comparisons})`;
  for (let i = 0; i < previous.length; i += 75) {
    statements.push(env.DB.prepare(compare).bind(JSON.stringify(previous.slice(i, i + 75))));
  }
  statements.push(env.DB.prepare("DELETE FROM questions WHERE section='verbal'"));
  const insert = `INSERT INTO questions(id,section,topic,source_pack,order_num,passage_text,question_text,
    options_json,correct_index,explanation_note,video_url,video_timestamp,section_num,source_order_num,variant)
    SELECT json_extract(value,'$.id'),'verbal',json_extract(value,'$.topic'),json_extract(value,'$.source_pack'),
    json_extract(value,'$.order_num'),json_extract(value,'$.passage_text'),json_extract(value,'$.question_text'),
    json_extract(value,'$.options'),json_extract(value,'$.correct_index'),json_extract(value,'$.explanation_note'),
    json_extract(value,'$.video_url'),json_extract(value,'$.video_timestamp'),json_extract(value,'$.section_num'),
    json_extract(value,'$.source_order_num'),json_extract(value,'$.variant') FROM json_each(?)`;
  for (let i = 0; i < rows.length; i += 75) {
    statements.push(env.DB.prepare(insert).bind(JSON.stringify(rows.slice(i, i + 75))));
  }
  try {
    await env.DB.batch(statements);
  } catch (error) {
    console.error('Atomic verbal rollout failed:', error);
    return json({error: 'Rollout rejected. Data changed, references exist, or the database rejected the batch.'}, 409);
  }
  return json({imported: rows.length});
}
