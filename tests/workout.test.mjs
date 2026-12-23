import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const E = require('../workout-engine.js');
const { CONFIRMED_SESSIONS } = require('../history-seed.js');
const evidence = JSON.parse(readFileSync(new URL('../science/evidence.json', import.meta.url), 'utf8'));
const TODAY = '2026-11-27';

// 確定実績（仕様書17）を日別記録の形にする
const toRecord = c => ({ date: c.date, weight: 118.4, workoutSessions: [{ id: c.id, status: 'finished', store: c.store, part: c.part, startedAt: new Date(c.startedAt).toISOString(), finishedAt: new Date(c.finishedAt).toISOString(), fatigue: c.fatigue, pain: c.pain,
  exercises: c.exercises.map(e => ({ name: e.name, sets: e.sets.map(s => ({ ...s })) })) }] });
const confirmed = CONFIRMED_SESSIONS.map(toRecord);

test('confirmed 11/24-26 sessions: program totals match the user-confirmed numbers exactly', () => {
  for (const c of CONFIRMED_SESSIONS) {
    const s = E.summarizeSession({ ...c, exercises: c.exercises.map(e => ({ ...e, restSec: 90 })) }, 118.4);
    assert.deepEqual({ minutes: s.minutes, totalSets: s.totalSets, warmupSets: s.warmupSets, mainSets: s.mainSets, totalReps: s.totalReps }, c.expect, c.id);
  }
});

test('different machines with similar names are never merged; dumbbells are shared across stores', () => {
  assert.equal(E.canonicalName('ラットプルダウン・ワイド'), 'ラットプルダウン・ワイド');
  assert.equal(E.canonicalName('ワイドラットプルダウン・プレート式'), 'ワイドラットプルダウン・プレート式');
  assert.notEqual(E.canonicalName('ベンチインクライン・ケーブルフライ'), E.canonicalName('ケーブルフライ'));
  assert.equal(E.canonicalName('インクラインダンベルプレス'), 'インクラインDBプレス');
  assert.equal(E.equipOf('DBサイドレイズ'), 'dumbbell');
  assert.equal(E.equipOf('ISOデクラインプレス'), 'plate');
  assert.equal(E.weightKey('honten', 'DBサイドレイズ'), E.weightKey('shioda', 'DBサイドレイズ'));
  assert.notEqual(E.weightKey('honten', 'チェストプレス'), E.weightKey('shioda', 'チェストプレス'));
});

test('plan for 塩田店・肩 starts from the 11/26 session with per-set targets and keeps warm-ups', () => {
  const p = E.planSession({ store: 'shioda', part: 'shoulders', records: confirmed, today: TODAY, minutes: 60 });
  const sp = p.exercises.find(e => e.name === 'マシンショルダープレス');
  assert.deepEqual(sp.sets.map(s => [s.type, s.weight, s.reps]), [['warmup', 20, 12], ['main', 40, 10], ['main', 50, 9], ['main', 42.5, 9]]);
  // 上限（12回）に届いた3セット目は重量アップ。重量を上げる種目では回数の挑戦はしない（他のセットは前回どおり）
  assert.match(sp.reason, /3セット目 40×12→42\.5×9/); assert.doesNotMatch(sp.reason, /挑戦/);
  assert.match(sp.last, /準20×12、40×10、50×9、40×12/);
  assert.equal(p.exercises[0].restSec, 135); // 塩田店の主力は135秒
});

test('ダンベル実績は他店舗でも重量を使い、マシンは店舗別のまま空欄（換算しない）', () => {
  const p = E.planSession({ store: 'honten', part: 'shoulders', records: confirmed, today: TODAY, minutes: 75 });
  const db = p.exercises.find(e => e.name === 'DBサイドレイズ');
  assert.ok(db.sets.filter(s => s.type === 'main').every(s => s.weight !== null));
  const machine = p.exercises.find(e => e.name === 'マシンショルダープレス');
  assert.ok(machine.sets.every(s => s.weight === null));
  assert.match(machine.reason, /換算しません/);
});

test('塩田店はマシンプルオーバーなし→ケーブルプルオーバーで代替、除外種目は入らない', () => {
  const p = E.planSession({ store: 'shioda', part: 'back', records: [], today: TODAY, minutes: 60 });
  const names = p.exercises.map(e => e.name);
  assert.ok(!names.includes('マシンプルオーバー'));
  assert.ok(names.includes('ケーブルプルオーバー'));
  assert.ok(!E.planSession({ store: 'honten', part: 'back', records: [], today: TODAY, prefs: {}, profile: { excluded: ['ニュートラルグリッププルダウン'] } }).exercises.some(e => e.name === 'ニュートラルグリッププルダウン'));
});

test('learning: actual 60kg (planned 50kg) is used for the next plan, not the planned value', () => {
  const plan = { id: 'p', source: 'local', store: 'honten', part: 'chest', minutes: 60, exercises: [{ name: 'チェストプレス', restSec: 120, sets: [{ type: 'main', weight: 50, reps: 10 }, { type: 'main', weight: 50, reps: 10 }] }] };
  const s = E.newSession(plan, '2026-11-27', '2026-11-27T10:00:00.000Z');
  s.exercises[0].sets.forEach(x => { x.weight = 60; x.done = true; });
  assert.equal(s.exercises[0].sets[0].plannedWeight, 50); // 予定値は残る
  s.status = 'finished'; s.finishedAt = '2026-11-27T11:00:00.000Z';
  const next = E.planSession({ store: 'honten', part: 'chest', records: [{ date: '2026-11-27', workoutSessions: [s] }], today: '2026-11-28', minutes: 60 });
  const cp = next.exercises.find(e => e.name === 'チェストプレス');
  assert.ok(cp.sets.filter(x => x.type === 'main').every(x => x.weight === 60), JSON.stringify(cp.sets));
  assert.ok(cp.sets.some(x => x.type === 'warmup'), '主力種目には準備セットを設計する');
});

test('unchecked sets are not counted as actual results', () => {
  const plan = { id: 'p', store: 'shioda', part: 'legs', minutes: 60, exercises: [{ name: 'レッグプレス', sets: [{ type: 'main', weight: 170, reps: 15 }, { type: 'main', weight: 170, reps: 12 }] }] };
  const s = E.newSession(plan, TODAY, '2026-11-27T10:00:00.000Z');
  s.exercises[0].sets[0].done = true; s.status = 'finished'; s.finishedAt = '2026-11-27T10:30:00.000Z';
  const sum = E.summarizeSession(s, 118);
  assert.equal(sum.totalSets, 1); assert.equal(sum.incompleteSets, 1);
  const a = E.analyze([{ date: TODAY, workoutSessions: [s] }], TODAY);
  assert.equal(a.byKey[E.weightKey('shioda', 'レッグプレス')].last.main.length, 1);
});

test('rating "インクラインケーブルフライの方が効く" is stored and changes later exercise choice', () => {
  let ratings = E.applyRatings([], [{ exercise: 'ケーブルフライ', aspect: 'priority', value: 'low', note: '' }]);
  const r = E.localChat('これよりインクラインケーブルフライの方が効く', null, {});
  assert.equal(r.ratings[0].exercise, 'ベンチインクライン・ケーブルフライ');
  ratings = E.applyRatings(ratings, r.ratings);
  assert.equal(ratings.find(x => x.exercise === 'ベンチインクライン・ケーブルフライ').value, 'good');
  const p = E.planSession({ store: 'honten', part: 'chest', records: [], today: TODAY, ratings });
  assert.ok(p.exercises.some(e => e.name === 'ベンチインクライン・ケーブルフライ'));
  assert.ok(!p.exercises.some(e => e.name === 'ケーブルフライ'));
});

test('next part follows rotation 胸→背中→肩→脚→腕 from the last trained part', () => {
  assert.equal(E.recommendPart(E.analyze(confirmed, TODAY), {}, TODAY), 'legs');
  assert.equal(E.recommendPart(E.analyze(confirmed.slice(1, 2), '2026-11-25'), {}, '2026-11-25'), 'back');
});

test('comparison uses the same weight; calories use MET formula minus resting', () => {
  const before = E.analyze(confirmed, TODAY);
  const s = { store: 'shioda', exercises: [{ name: 'DBサイドレイズ', sets: [{ type: 'main', weight: 12, reps: 17, done: true }] }, { name: 'Hammer Strengthラテラルレイズ', sets: [{ type: 'main', weight: 40, reps: 14, done: true }] }, { name: 'フェイスプル', sets: [{ type: 'main', weight: 55, reps: 9, done: true }] }] };
  const rows = E.compareSession(s, before);
  assert.deepEqual(rows.map(r => [r.exercise, r.result]), [['DBサイドレイズ', '前回未満'], ['Hammer Strengthラテラルレイズ', '前回未満'], ['フェイスプル', '前回未満']]);
  assert.match(rows[2].detail, /55kgで前回10回 → 今回9回/);
  assert.ok(!rows.some(r => r.result === '低下'));
  const k = E.caloriesFor(53, 118.4, 20, 100);
  assert.equal(k.met, 4.5);
  assert.equal(k.extra, Math.round(4.5 * 3.5 * 118.4 / 200 * 53 - 3.5 * 118.4 / 200 * 53));
});

test('pain ≥6 removes related exercises; fatigue 4 holds progression and trims sets', () => {
  const pain = E.planSession({ store: 'shioda', part: 'shoulders', records: confirmed, today: TODAY, pain: '右肩7/10' });
  assert.ok(!pain.exercises.some(e => e.name === 'マシンショルダープレス'));
  const tired = E.planSession({ store: 'shioda', part: 'shoulders', records: confirmed, today: TODAY, fatigue: 4 });
  const sp = tired.exercises.find(e => e.name === 'DBサイドレイズ');
  assert.equal(sp.sets.filter(s => s.type === 'main').length, 3);
  assert.match(sp.reason, /維持/);
});

test('塩田店のケーブル連続ブロックは15分を超えないよう並べ替える', () => {
  const ex = ['ケーブルカール', 'ケーブルプレスダウン', 'オーバーヘッドエクステンション', 'EZバーカール'].map(n => ({ name: n, restSec: 105, sets: Array.from({ length: 4 }, () => ({ type: 'main', weight: 20, reps: 12 })) }));
  const ordered = E.orderForFlow(ex, 'shioda', {});
  let block = 0, max = 0; ordered.forEach(e => { if (E.equipOf(e.name) === 'cable') { block += E.estimateSeconds([e]) / 60; max = Math.max(max, block); } else block = 0; });
  assert.ok(max <= 15 || ordered.findIndex(e => e.name === 'EZバーカール') < 3, ordered.map(e => e.name).join());
});

test('AI output validation: excluded/missing removed, absurd weights corrected, sets normalized', () => {
  const a = E.analyze(confirmed, TODAY);
  const local = E.planSession({ store: 'shioda', part: 'back', analysis: a, today: TODAY });
  const v = E.validatePlan({ summary: 's', warnings: [], exercises: [
    { name: 'マシンプルオーバー', sets: [{ type: 'main', weight: 40, reps: 12 }], restSec: 90, reason: '', isNew: false, newReason: '' },
    { name: 'バーベルベントオーバーロウ', sets: [{ type: 'main', weight: 60, reps: 8 }], restSec: 120, reason: '', isNew: false, newReason: '' },
    { name: 'シーテッドロー', sets: [{ type: 'warmup', weight: 45, reps: 8 }, { type: 'main', weight: 200, reps: 12 }], restSec: 135, reason: 'x', isNew: false, newReason: '' }
  ] }, local, a, {}, {}, []);
  const names = v.exercises.map(e => e.name);
  assert.ok(names.includes('シーテッドロー') && !names.includes('マシンプルオーバー') && !names.includes('バーベルベントオーバーロウ'), names.join()); // 除外・設備なしは外す（前回の構成の種目はAIが外しても戻す）
  const main = v.exercises.find(e => e.name === 'シーテッドロー').sets.filter(x => x.type === 'main');
  assert.deepEqual(main.map(x => x.weight), [67.5, 67.5, 60]); // 60×13は上限到達だが67.5kgでは推定8回で下限10回に届かないため、まず60kgで回数を伸ばす
  assert.ok(v.fixes.some(f => /説明できない/.test(f)));
  assert.equal(E.validatePlan({ exercises: [] }, local, a), null);
});

test('evidence file: verified items carry the required fields; unknown fields are null, not invented', () => {
  for (const it of evidence.items.filter(x => x.verified)) {
    for (const k of ['title', 'authors', 'published', 'doi', 'url', 'finding', 'applicability', 'reflection']) assert.ok(it[k], `${it.id}.${k}`);
    for (const k of ['design', 'subjects', 'strength', 'limitations']) assert.ok(k in it, `${it.id}.${k}`);
  }
});

/* ---------- Worker（OpenAI・Supabaseはモック） ---------- */
async function callWorker(body, openaiReply, env = {}) {
  const { default: worker } = await import('../api/analyze-meal.js');
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
    if (String(url).includes('/auth/v1/user')) return new Response(JSON.stringify({ id: 'test-user' }), { status: 200 });
    return openaiReply(calls[calls.length - 1]);
  };
  try {
    const res = await worker.fetch(new Request('https://w/', { method: 'POST', headers: { Origin: 'http://localhost:8000', Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      { OPENAI_API_KEY: 'k', SUPABASE_URL: 'https://s', SUPABASE_PUBLISHABLE_KEY: 'p', AI_CHAT_RATE_LIMITER: { limit: async () => ({ success: true }) }, PHOTO_RATE_LIMITER: { limit: async () => ({ success: true }) }, ...env });
    return { status: res.status, json: await res.json(), calls };
  } finally { globalThis.fetch = realFetch; }
}
const okOutput = obj => () => new Response(JSON.stringify({ status: 'completed', output: [{ content: [{ type: 'output_text', text: JSON.stringify(obj) }] }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 });

test('worker workout_plan: set-level strict schema, judgement order, user prompt included as priority 1', async () => {
  const out = { summary: 's', warnings: [], exercises: [{ name: 'レッグプレス', sets: [{ type: 'warmup', weight: 100, reps: 8 }, { type: 'main', weight: 170, reps: 15 }], restSec: 135, reason: 'r', isNew: false, newReason: '' }] };
  const r = await callWorker({ kind: 'workout_plan', store: 'shioda', part: 'legs', minutes: 60, brief: '本人ルール：脚はレッグプレスから', context: {}, baseline: [] }, okOutput(out));
  assert.equal(r.status, 200); assert.equal(r.json.exercises[0].sets[1].weight, 170);
  const req = r.calls.find(c => c.url.includes('openai')).body;
  assert.equal(req.text.format.strict, true);
  assert.deepEqual(req.text.format.schema.properties.exercises.items.properties.sets.items.properties.type.enum, ['warmup', 'main']);
  assert.match(req.instructions, /1\.本人の最新指示 2\.身体の安全性と痛み/);
  assert.match(req.instructions, /ダンベルは片手で店舗共通/);
  assert.match(req.instructions, /時間が長い時は同じ種目のセットを増やさず、別の刺激/);
  assert.match(req.instructions, /本人ルール：脚はレッグプレスから/);
});

test('worker workout_chat returns a proposal and ratings; workout_review returns evaluation', async () => {
  const chat = await callWorker({ kind: 'workout_chat', message: 'ケーブルが空いてない', active: true, plan: {}, context: {} }, okOutput({ reply: '順番を変えます', proposal: { target: 'current', summary: 'ケーブルを後半へ', exercises: [] }, ratings: [], preferenceChanges: [] }));
  assert.equal(chat.status, 200); assert.equal(chat.json.proposal.target, 'current');
  assert.match(chat.calls.find(c => c.url.includes('openai')).body.input[0].content[0].text, /完了済み。変更・消去しない/);
  const rev = await callWorker({ kind: 'workout_review', summary: { totalSets: 24 }, comparison: [], session: [], context: {} }, okOutput({ evaluation: '維持', nextTargets: [{ exercise: 'A', target: '50×10' }] }));
  assert.equal(rev.status, 200); assert.equal(rev.json.nextTargets[0].target, '50×10');
  assert.match(rev.calls.find(c => c.url.includes('openai')).body.input[0].content[0].text, /集計はアプリが計算済み（再計算しない）/);
});

test('worker reports billing problems without retrying; model switchable by env with fallback', async () => {
  const r = await callWorker({ kind: 'workout_plan', store: 'honten', part: 'legs' }, () => new Response(JSON.stringify({ error: { code: 'insufficient_quota' } }), { status: 429 }));
  assert.equal(r.status, 502); assert.match(r.json.error, /利用残高/); assert.equal(r.calls.filter(c => c.url.includes('openai')).length, 1);
  let n = 0;
  const f = await callWorker({ kind: 'workout_chat', message: 'x', plan: {}, context: {} }, call => { n++; if (n === 1) { assert.equal(call.body.model, 'gpt-5.5'); return new Response('{}', { status: 500 }); } return okOutput({ reply: 'ok', proposal: null, ratings: [], preferenceChanges: [] })(); }, { WORKOUT_AI_MODEL: 'gpt-5.5' });
  assert.equal(f.status, 200); assert.equal(f.json.model, 'gpt-5.4-mini');
});

test('pasted previous-coach menu import still works (names kept as written)', () => {
  const { entries } = E.parseImport('【塩田店】背中\n- ラットプルダウン・ワイド：60kg×12回×3set\n- アシスト懸垂 補助20kg 8回 3セット\nルール：前回全セット12回できたら2.5kg上げる', '');
  assert.deepEqual(entries.map(e => [e.store, e.name, e.weight, e.reps, e.sets]), [['shioda', 'ラットプルダウン・ワイド', 60, 12, 3], ['shioda', 'アシスト懸垂', 20, 8, 3]]);
});

test('v23.1 investigation: newest 11/17 record wins over 9/1 even when stored without store or with name variants', () => {
  const sess = (date, store, ex) => ({ date, workoutSessions: [{ id: date, status: 'finished', store, part: 'legs', startedAt: date + 'T09:00:00Z', finishedAt: date + 'T10:00:00Z', exercises: ex }] });
  const M = (w, r) => ({ type: 'main', weight: w, reps: r, done: true });
  const sep = sess('2026-09-01', 'shioda', [{ name: 'レッグプレス', sets: [M(190, 10), M(190, 9)] }, { name: 'レッグカール', sets: [M(60, 12)] }]);
  const variants = {
    noStore: { date: '2026-11-17', workoutPlace: '', workoutPart: 'legs', workoutExercises: [{ name: 'レッグプレス', weight: 170, reps: 15, sets: 3 }, { name: 'レッグカール', weight: 80, reps: 15, sets: 3 }] },
    nameVariant: sess('2026-11-17', 'shioda', [{ name: 'レッグプレス（塩田）', sets: [M(170, 15), M(170, 12), M(150, 15)] }, { name: 'レッグカール ', sets: [M(80, 15), M(80, 12), M(70, 15)] }]),
    textOnly: { date: '2026-11-17', workoutPlace: '塩田店', strength: '脚 レッグプレス170kg×15、170kg×12、150kg×15 レッグカール80kg×15、80kg×12、70kg×15' },
    confirmed: toRecord(CONFIRMED_SESSIONS[0])
  };
  for (const [k, rec] of Object.entries(variants)) {
    const p = E.planSession({ store: 'shioda', part: 'legs', records: [sep, rec], today: TODAY });
    const lp = p.exercises.find(e => e.name === 'レッグプレス'), lc = p.exercises.find(e => e.name === 'レッグカール');
    assert.match(lp.reason, /基準：11\/17/, k);
    assert.ok(lp.sets.filter(x => x.type === 'main').every(x => x.weight <= 180), `${k}: ${E.formatSets(lp.sets)}`); // 最新170kgから1段階（プレート10kg刻み）まで
    assert.ok(lc.sets.filter(x => x.type === 'main').every(x => x.weight >= 70), `${k}: レッグカールを根拠なく下げない ${E.formatSets(lc.sets)}`);
    assert.ok(!lp.isNew && !lc.isNew, k);
  }
});

test('v23.1 confirmed 11/17: per-set progression and designed warm-ups (warm-ups never counted as main)', () => {
  const p = E.planSession({ store: 'shioda', part: 'legs', records: [toRecord(CONFIRMED_SESSIONS[0])], today: TODAY, minutes: 75 });
  const get = n => p.exercises.find(e => e.name === n);
  assert.deepEqual(get('レッグプレス').sets.filter(x => x.type === 'main').slice(0, 3).map(x => [x.weight, x.reps]), [[180, 12], [170, 12], [160, 12]]); // 15回（上限）に届いたセットは重量アップ（プレート10kg刻み）。75分に足りない時は主力に本セットを追加
  assert.deepEqual(get('レッグカール').sets.filter(x => x.type === 'main').map(x => [x.weight, x.reps]), [[85, 12], [80, 12], [75, 12]]);
  assert.deepEqual(get('レッグプレス').sets.filter(x => x.type === 'warmup').map(x => [x.weight, x.reps]), [[110, 8], [150, 4]]); // 本セット最重量180kgの60%・85%（プレート10kg刻み）
  for (const n of ['レッグプレス', 'レッグカール', 'レッグエクステンション', 'アブダクション']) assert.equal(get(n).isNew, false, n);
  const base = ['レッグプレス', 'レッグカール', 'レッグエクステンション', 'アブダクション'];
  assert.deepEqual(p.exercises.map(e => e.name).filter(n => base.includes(n)), base); // 11/17の種目構成を土台にする
  p.exercises.filter(e => !base.includes(e.name)).forEach(e => assert.match(e.reason, /余裕があるため、別の刺激の種目として追加/, e.name)); // 追加は時間の余裕がある時だけ・理由つき
  assert.ok(p.estMinutes <= 78);
  assert.equal(E.canonicalName('カーフ'), 'カーフプレス');
  const s = E.newSession(p, TODAY, '2026-11-27T10:00:00Z'); s.exercises.forEach(e => e.sets.forEach(x => { x.done = true; }));
  const sum = E.summarizeSession(s, 118);
  assert.equal(sum.warmupSets, p.exercises.reduce((a, e) => a + e.sets.filter(x => x.type === 'warmup').length, 0));
  assert.ok(sum.warmupSets >= 3);
});

test('v23.1 AI weight not explained by the latest record (e.g. 190kg) is replaced; AI isNew flag is ignored', () => {
  const a = E.analyze([toRecord(CONFIRMED_SESSIONS[0])], TODAY);
  const local = E.planSession({ store: 'shioda', part: 'legs', analysis: a, today: TODAY });
  const v = E.validatePlan({ summary: '', warnings: [], exercises: [
    { name: 'レッグプレス', sets: [{ type: 'main', weight: 190, reps: 10 }], restSec: 135, reason: '9/1の実績', isNew: true, newReason: '' },
    { name: 'レッグカール', sets: [{ type: 'main', weight: 60, reps: 15 }], restSec: 105, reason: '', isNew: true, newReason: '' }] }, local, a, {}, {}, []);
  const lp = v.exercises.find(e => e.name === 'レッグプレス'), lc = v.exercises.find(e => e.name === 'レッグカール');
  assert.ok(lp.sets.filter(x => x.type === 'main').every(x => x.weight <= 180)); // 最新170kgから1段階（プレート10kg刻み）まで（190kgは不採用）
  assert.ok(lc.sets.filter(x => x.type === 'main').every(x => x.weight >= 70));
  assert.equal(lp.isNew, false); assert.equal(lc.isNew, false);
  assert.equal(v.fixes.filter(f => /説明できない/.test(f)).length, 2);
  assert.ok(v.exercises.some(e => e.name === 'レッグエクステンション') && v.fixes.some(f => /レッグエクステンション：前回の構成の種目のためメニューに戻しました/.test(f))); // AIが外した主力種目は戻す
});

test('v23.3 longer time adds different exercises, never just more sets of the same exercise', () => {
  const rec = toRecord(CONFIRMED_SESSIONS[0]);
  // 本人が以前に実施した脚の種目（カーフプレス・アダクション）がある履歴。時間を延ばすと、それらが足される
  const S = (w, r) => ({ type: 'main', weight: w, reps: r, done: true });
  const older = ['2026-11-03', '2026-11-10'].map(d => ({ date: d, workoutSessions: [{ id: d, status: 'finished', store: 'shioda', part: 'legs', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:00:00Z', exercises: [{ name: 'カーフプレス', sets: [S(100, 15), S(100, 15)] }, { name: 'アダクション', sets: [S(80, 15), S(80, 15)] }, { name: 'レッグプレス', sets: [S(160, 15)] }] }] }));
  const plans = [45, 60, 75, 90].map(m => E.planSession({ store: 'shioda', part: 'legs', records: [...older, rec], today: '2026-11-28', minutes: m, profile: E.DEFAULT_PROFILE }));
  const counts = plans.map(p => p.exercises.length);
  for (let i = 1; i < counts.length; i++) assert.ok(counts[i] >= counts[i - 1], counts.join());
  assert.ok(counts[3] > counts[0], counts.join());
  const mainsPerEx = plans.map(p => Math.max(...p.exercises.map(e => e.sets.filter(x => x.type === 'main').length)));
  // 12/17：種目を足しても足りない時は、過去の最大セット数まで（主力は最後の手段で+1）。同じ種目だけを大きく増やさない
  assert.ok(mainsPerEx.every(n => n <= 5), '1種目のセット数は過去の最大+2まで（主力のみ）: ' + mainsPerEx.join());
  // 腰痛の既往がある本人には、腰に負担のある種目（スクワット）を自動では足さない
  assert.ok(!plans[3].exercises.some(e => e.name === 'スクワット'));
  // 保存済み（AI）メニューを延ばす場合も、セットではなく種目を足す
  const a = E.analyze([...older, rec], '2026-11-28');
  const ai = { store: 'shioda', part: 'legs', minutes: 60, exercises: plans[0].exercises };
  const longer = E.fitPlanToTime(ai, 90, a, { profile: E.DEFAULT_PROFILE });
  assert.ok(longer.exercises.length > ai.exercises.length);
  ai.exercises.forEach(e => assert.ok(longer.exercises.find(x => x.name === e.name).sets.length <= e.sets.length + 2)); // 先に種目を足し、それでも足りない時だけ過去の最大セットまで
});

test('v23.4 deleted exercises never come back (edited plan is not auto-refilled; removals remembered when time changes)', () => {
  const rec = toRecord(CONFIRMED_SESSIONS[0]);
  const a = E.analyze([rec], '2026-11-28');
  const p = E.planSession({ store: 'shioda', part: 'legs', analysis: a, today: '2026-11-28', minutes: 90, profile: E.DEFAULT_PROFILE });
  const victim = p.exercises.find(e => e.name === 'ブルガリアンスクワット') || p.exercises[p.exercises.length - 1];
  const edited = { ...p, edited: true, exercises: p.exercises.filter(e => e !== victim), removed: [victim.name] };
  const again = E.fitPlanToTime(edited, 90, a, { profile: E.DEFAULT_PROFILE });
  assert.ok(!again.exercises.some(e => e.name === victim.name), '同じ時間なら編集したメニューをそのまま使う');
  assert.equal(again.exercises.length, edited.exercises.length);
  const longer = E.fitPlanToTime({ ...edited, minutes: 75 }, 120, a, { profile: E.DEFAULT_PROFILE });
  assert.ok(!longer.exercises.some(e => e.name === victim.name), '時間を変えても削除した種目は戻さない');
});

const mk = (w, r, pw = w, pr = r) => ({ type: 'main', weight: w, reps: r, plannedWeight: pw, plannedReps: pr, done: true });
test('user report: 100kg×10 after 90kg×13 is 更新（重量）, never 低下', () => {
  const before = E.analyze(confirmed, TODAY);
  const s = { store: 'shioda', exercises: [{ name: 'レッグエクステンション', reason: '', sets: [mk(80, 12), mk(90, 10), mk(100, 10), mk(80, 15)] }] };
  const [r] = E.compareSession(s, before);
  assert.equal(r.result, '更新');
  assert.equal(r.prev, '80×14、90×13、70×15');
  assert.equal(r.planned, '80×12、90×10、100×10、80×15');
  assert.match(r.detail, /重量更新：前回最大90×13 → 今回100×10/);
  assert.match(r.note, /100kgに挑戦する予定.*回数を抑えています/);
});
test('following the app plan that targets fewer reps is 予定どおり with its reason; missing it is 予定未達', () => {
  const before = E.analyze(confirmed, TODAY);
  const ex = (reps) => ({ name: 'レッグプレス', reason: '基準：11/17の170×15（最新の実績）。丁寧なフォームで可動域を確保するため回数を抑える', sets: [mk(170, reps, 170, 12), mk(170, 12), mk(150, 15)] });
  const [ok] = E.compareSession({ store: 'shioda', exercises: [ex(12)] }, before);
  assert.equal(ok.result, '予定どおり');
  assert.match(ok.note, /回数を抑えた予定.*丁寧なフォーム/);
  const [miss] = E.compareSession({ store: 'shioda', exercises: [ex(10)] }, before);
  assert.equal(miss.result, '予定未達');
  const text = E.localReview({ pain: '' }, [ok, miss]);
  assert.match(text, /予定どおり：レッグプレス/);
  assert.doesNotMatch(text, /低下/);
});
test('AI plan that cuts reps without a heavier set is rejected; heavier-day plan keeps its intent', () => {
  const recs = confirmed;
  const a = E.analyze(recs, TODAY);
  const local = E.planSession({ store: 'shioda', part: 'legs', analysis: a, today: TODAY, minutes: 60 });
  const lp = local.exercises.find(e => e.name === 'レッグプレス');
  const cut = E.validatePlan({ exercises: [{ name: 'レッグプレス', sets: lp.sets.map(x => x.type === 'main' ? { ...x, reps: Math.max(1, x.reps - 4) } : x) }] }, local, a, {}, null, null);
  assert.deepEqual(cut.exercises[0].sets.map(x => x.reps), lp.sets.map(x => x.reps));
  assert.match(cut.fixes.join(), /理由なく回数を下げていた/);
  const heavy = E.validatePlan({ exercises: [{ name: 'レッグエクステンション', reason: '95kgに挑戦', sets: [{ type: 'main', weight: 80, reps: 12 }, { type: 'main', weight: 90, reps: 10 }, { type: 'main', weight: 95, reps: 10 }] }] }, local, a, {}, null, null);
  assert.equal(heavy.exercises[0].sets.find(x => x.weight === 95).reps, 10);
  assert.match(heavy.exercises[0].reason, /95kgに挑戦する予定.*回数を抑えています/);
});
test('sessions with 0 completed sets are excluded from history', () => {
  const recs = [...confirmed, { date: '2026-11-27', workoutSessions: [{ id: 'z', status: 'finished', store: 'shioda', part: 'legs', exercises: [{ name: 'レッグプレス', sets: [{ type: 'main', weight: 170, reps: 15, done: false }] }] }] }];
  const a = E.analyze(recs, TODAY);
  assert.ok(!a.sessions.some(s => s.date === '2026-11-27'));
});

test('plan summary is computed live from current sets; edited plans are not trimmed when time is shortened', () => {
  const a = E.analyze(confirmed, TODAY);
  const p = E.planSession({ store: 'honten', part: 'chest', analysis: a, today: TODAY, minutes: 75 });
  const before = E.planStats(p, 75);
  p.exercises[0].sets.push({ type: 'main', weight: 30, reps: 12 }, { type: 'main', weight: 30, reps: 12 });
  const after = E.planStats(p, 75);
  assert.equal(after.total, before.total + 2);
  assert.match(after.text, new RegExp(`${after.total}セット（準備${after.warm}・本${after.main}）｜見積もり約${after.est}分／予定75分`));
  p.edited = true; p.minutes = 75;
  const short = E.fitPlanToTime(p, 45, a, {});
  assert.equal(E.planStats(short).total, after.total);
});

test('no record at this store: never claims 未実施; shows other store record and prompt excerpt', () => {
  const a = E.analyze(confirmed, TODAY);
  const brief = '塩田店の胸：チェストプレス 75×12、100×10、75×15。\nレッグプレスは170kg。';
  const ev = E.evidenceFor(a, 'shioda', 'チェストプレス', brief);
  assert.equal(ev.same, null);
  assert.deepEqual(ev.others.map(o => [o.store, o.date]), [['honten', '2026-11-24']]);
  assert.match(ev.prompt[0], /チェストプレス 75×12/);
  const local = E.planSession({ store: 'shioda', part: 'chest', analysis: a, today: TODAY, minutes: 60 });
  const v = E.validatePlan({ exercises: [{ name: 'チェストプレス', reason: '', sets: [{ type: 'main', weight: 75, reps: 12 }] }] }, local, a, {}, null, null, { brief });
  assert.match(v.exercises[0].reason, /本人のプロンプトの記載をもとに/);
  const v2 = E.validatePlan({ exercises: [{ name: 'チェストプレス', reason: '', sets: [{ type: 'main', weight: 75, reps: 12 }] }] }, local, a, {}, null, null, {});
  assert.match(v2.exercises[0].reason, /AIの推定です/);
});

test('破損名を除外して理由を残し、実績から時間を補う', () => {
  // 時間を補う種目は本人が2回以上実施した種目だけ（12/10本人指示）。背中の記録を2回分にする
  const back2 = { ...toRecord(CONFIRMED_SESSIONS[2]), date: '2026-11-18' }; back2.workoutSessions = back2.workoutSessions.map(x => ({ ...x, id: 'back-2' }));
  const a = E.analyze([back2, ...confirmed], TODAY);
  const base = E.planSession({store:'shioda', part:'back', analysis:a, today:TODAY});
  const invalid = ['「6', '', '123'].map(name => ({name, sets:[]}));
  const checked = E.validatePlan({exercises:[...invalid,...base.exercises.slice(0,3)]}, base, a);
  assert.equal(checked.fixes.filter(x=>x.includes('特定できない')).length,3);
  const plan = E.fitPlanToTime(checked,75,a,{});
  assert.ok(plan.exercises.length>3);
  assert.ok(!plan.exercises.some(e=>invalid.some(i=>i.name===e.name)));
});
test('背中75分・90分でワイドと汎用プルダウンが重ならない', () => {
  const a = E.analyze(confirmed,TODAY);
  for(const minutes of [75,90]){
    const base=E.planSession({store:'shioda',part:'back',minutes,analysis:a,today:TODAY});
    const plan=E.fitPlanToTime(base,minutes,a,{});
    const names=plan.exercises.map(e=>e.name);
    assert.ok(!(names.includes('ラットプルダウン') && names.includes('ラットプルダウン・ワイド')));
    assert.ok(names.filter(n=>/プルダウン|チンニング/.test(n)).length<=3);
  }
});

test('bodyweight exercise with a previous record compares without crashing (save must not stop)', () => {
  const rec = (date, reps) => ({ date, workoutSessions: [{ id: date, status: 'finished', store: 'shioda', part: 'arms', startedAt: date + 'T08:00:00Z', finishedAt: date + 'T09:00:00Z', exercises: [{ name: '自重ディップス', sets: reps.map(r => ({ type: 'main', weight: null, reps: r, done: true })) }] }] });
  const before = E.analyze([rec('2026-12-01', [12, 12])], '2026-12-05');
  const mk2 = r => ({ type: 'main', weight: null, reps: r, plannedWeight: null, plannedReps: 12, done: true });
  const [r] = E.compareSession({ store: 'shioda', exercises: [{ name: '自重ディップス', reason: '', sets: [mk2(12), mk2(13)] }] }, before);
  assert.equal(r.result, '更新');
  assert.match(r.detail, /自重で12回 → 13回/);
  const [same] = E.compareSession({ store: 'shioda', exercises: [{ name: '自重ディップス', reason: '', sets: [mk2(12), mk2(12)] }] }, before);
  assert.equal(same.result, '維持');
});

test('user report 12/6: same exercise under different wording is not added twice (久しぶりに〜片手 / 〜片側)', () => {
  const S = (t, w, r) => ({ type: t, weight: w, reps: r, done: true });
  const recs = [
    { date: '2026-11-25', workoutSessions: [{ id: 'a', status: 'finished', store: 'shioda', part: 'chest', startedAt: '2026-11-25T08:00:00Z', finishedAt: '2026-11-25T09:00:00Z', exercises: [{ name: '久しぶりにインクラインDB片手', sets: [S('main', 40, 10)] }] }] },
    { date: '2026-11-30', workoutSessions: [{ id: 'b', status: 'finished', store: 'shioda', part: 'chest', startedAt: '2026-11-30T08:00:00Z', finishedAt: '2026-11-30T09:10:00Z', exercises: [
      { name: 'ベンチプレス', sets: [S('main', 60, 10), S('main', 80, 10)] }, { name: 'インクラインDBプレス', sets: [S('main', 30, 12), S('main', 40, 9)] },
      { name: 'ISOデクライン片側', sets: [S('main', 50, 12), S('main', 60, 8)] }, { name: 'ペックフライ', sets: [S('main', 100, 12)] }, { name: 'チェストプレス', sets: [S('main', 100, 12)] },
      { name: '片手横向きチェストプレス', sets: [S('main', 30, 10)] }] }] }];
  const a = E.analyze(recs, '2026-12-06');
  for (const m of [45, 60, 75, 90]) {
    const names = E.planSession({ store: 'shioda', part: 'chest', analysis: a, today: '2026-12-06', minutes: m }).exercises.map(e => e.name);
    assert.ok(!(names.includes('ISOデクライン片側') && names.includes('ISOデクラインプレス')), `${m}分: ${names}`);
    assert.ok(!(names.includes('インクラインDBプレス') && names.includes('久しぶりにインクラインDB片手')), `${m}分: ${names}`);
  }
  // AIが両方の言い方を返しても、時間合わせの段階で片方にする
  const local = E.planSession({ store: 'shioda', part: 'chest', analysis: a, today: '2026-12-06', minutes: 75 });
  const both = { ...local, edited: false, minutes: 0, exercises: [...local.exercises, { ...local.exercises.find(e => e.name === 'ISOデクライン片側'), name: 'ISOデクラインプレス', id: 'x' }] };
  const fitted = E.fitPlanToTime(both, 75, a, {}).exercises.map(e => e.name);
  assert.equal(fitted.filter(n => /ISOデクライン/.test(n)).length, 1, String(fitted));
});

test('user rule 12/10: reps above range on the same weight → weight goes up; light high-rep set allowed only as the last (pump) set', () => {
  const run = (n, a) => E.progressMain(a.map(([weight, reps]) => ({ weight, reps })), n, null, {}).sets.map(x => [x.weight, x.reps]);
  assert.deepEqual(run('DBサイドレイズ', [[8, 21], [12, 16], [16, 12], [12, 17]])[0], [10, 10]); // 本セット前の8kg×21は重量アップ（10kgでの推定は10回）
  assert.deepEqual(run('チェストプレス', [[82, 13], [82, 11], [89, 10], [61, 20]])[3], [61, 20]); // 最後の軽い高回数＝パンプは維持
  assert.deepEqual(run('レッグプレス', [[170, 15], [170, 12], [150, 15]]), [[180, 12], [170, 12], [160, 12]]);
  assert.deepEqual(E.progressMain([{ weight: 40, reps: 12 }], 'マシンショルダープレス', null, { hold: true, holdReason: '痛み' }).sets.map(x => [x.weight, x.reps]), [[40, 12]]); // 痛み・疲労時は上げない
  const a = E.analyze(confirmed, TODAY);
  const p = E.planSession({ store: 'shioda', part: 'shoulders', analysis: a, today: TODAY, minutes: 60 });
  const c = E.coachFor(a, 'shioda', p.exercises.find(e => e.name === 'DBサイドレイズ'));
  assert.match(c.target, /目標：本セット\d本・各12〜20回/);
  assert.ok(c.lines.some(l => /8×21→10×10：重量アップ（前回21回で上限20回を超えた・10kgでの推定10回）/.test(l)), c.lines.join(' / '));
});

test('user rule 12/10 (2): only ONE challenge set (+1 rep) per exercise, never +1 on every set; a missed challenge by 1 rep still counts as 予定どおり', () => {
  const r = E.progressMain([{ weight: 82.5, reps: 9 }, { weight: 82.5, reps: 9 }, { weight: 82.5, reps: 10 }], 'シーテッドロー', null, {});
  assert.equal(r.sets.filter((x, i) => x.reps > [9, 9, 10][i]).length, 1);
  assert.equal(r.sets.filter(x => x.challenge).length, 1);
  const a = E.analyze(confirmed, TODAY);
  for (const [store, part] of [['shioda', 'back'], ['shioda', 'shoulders'], ['honten', 'chest'], ['shioda', 'legs']]) {
    const p = E.planSession({ store, part, analysis: a, today: TODAY, minutes: 60 });
    p.exercises.forEach(e => { const c = E.coachFor(a, store, e); assert.ok(c.lines.filter(l => /\+\d+回/.test(l)).length <= 1, `${e.name}: ${c.lines.join(' / ')}`); });
  }
  // 挑戦セットが1回届かず前回と同じ → 予定どおり（予定未達にしない）
  const s = { store: 'shioda', exercises: [{ name: 'シーテッドロー', reason: '', sets: [
    { type: 'main', weight: 67.5, reps: 12, plannedWeight: 67.5, plannedReps: 13, challenge: true, done: true }, { type: 'main', weight: 67.5, reps: 11, plannedWeight: 67.5, plannedReps: 11, done: true }, { type: 'main', weight: 60, reps: 13, plannedWeight: 60, plannedReps: 13, done: true }] }] };
  assert.notEqual(E.compareSession(s, a)[0].result, '予定未達');
});

test('stall: 4+ records and no new e1RM best in the last 3 → stalled; swap options share the movement and respect equipment/exclusions', () => {
  const S = (w, r) => ({ type: 'main', weight: w, reps: r, done: true });
  const recs = ['2026-11-05', '2026-11-12', '2026-11-19', '2026-11-26', '2026-12-03'].map((d, i) => ({ date: d, workoutSessions: [{ id: d, status: 'finished', store: 'honten', part: 'chest', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:00:00Z',
    exercises: [{ name: 'ペックフライ', sets: [S(89, 12), S(89, [13, 12, 12, 11, 12][i])] }, { name: 'チェストプレス', sets: [S(82, 10 + i)] }] }] }));
  const a = E.analyze(recs, '2026-12-10');
  assert.equal(E.stallFor(a, 'honten', 'ペックフライ').stalled, true);
  assert.equal(E.stallFor(a, 'honten', 'チェストプレス').stalled, false); // 伸びている種目は停滞ではない
  assert.equal(E.stallFor(E.analyze(recs.slice(0, 3), '2026-12-10'), 'honten', 'ペックフライ').stalled, false); // 記録3回以下は判定しない
  const opts = E.swapOptions(a, 'honten', 'chest', 'ペックフライ', ['ペックフライ', 'チェストプレス'], {});
  assert.ok(opts.length >= 1 && opts.every(o => /フライ/.test(o.name) && o.name !== 'ペックフライ'), JSON.stringify(opts));
  const ex = E.swapOptions(a, 'honten', 'chest', 'ペックフライ', [], { profile: { excluded: [opts[0].name] } });
  assert.ok(!ex.some(o => o.name === opts[0].name)); // 除外種目は候補に出さない
  const nx = E.swapExercise(a, 'honten', 'ペックフライ', opts[0].name, {});
  assert.match(nx.reason, /停滞していた「ペックフライ」と入れ替え/);
  assert.ok(nx.sets.some(x => x.type === 'main'));
});

test('user report 12/10: legs menu keeps レッグエクステンション\'s heavy sets; never-done exercises are not auto-added; trimming drops rarely-done exercises first', () => {
  const S = (w, r, t = 'main') => ({ type: t, weight: w, reps: r, done: true });
  const day = (d, ex) => ({ date: d, workoutSessions: [{ id: d, status: 'finished', store: 'shioda', part: 'legs', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:15:00Z', exercises: ex }] });
  const recs = [
    day('2026-11-28', [{ name: 'レッグプレス', sets: [S(170, 15), S(170, 12)] }, { name: 'ヒップスラスト', sets: [S(10, 20, 'warmup'), S(20, 15), S(30, 10), S(30, 15)] }, { name: 'レッグエクステンション', sets: [S(80, 12), S(90, 10), S(100, 10)] }]),
    day('2026-12-04', [{ name: 'レッグプレス', sets: [S(170, 15), S(175, 12), S(170, 12)] }, { name: 'レッグカール', sets: [S(80, 12), S(80, 11), S(80, 12)] }, { name: 'レッグエクステンション', sets: [S(80, 12), S(90, 10), S(100, 11), S(100, 11), S(80, 15)] },
      { name: 'アブダクション', sets: [S(100, 15), S(100, 16)] }, { name: '片足レッグプレス', sets: [S(15, 10, 'warmup'), S(30, 12), S(37.5, 10), S(30, 12)] }])];
  const a = E.analyze(recs, '2026-12-10');
  for (const m of [45, 60, 75, 90]) {
    const p = E.planSession({ store: 'shioda', part: 'legs', analysis: a, today: '2026-12-10', minutes: m });
    const le = p.exercises.find(e => e.name === 'レッグエクステンション');
    assert.ok(le, `${m}分：レッグエクステンションがある`);
    const w = le.sets.filter(x => x.type === 'main').map(x => x.weight);
    assert.ok(w.some(x => x >= 100), `${m}分：100kgのセットを残す ${w}`);
    assert.ok(!p.exercises.some(e => ['スクワット', 'ヒップアダクション', 'ブルガリアンスクワット', 'ランジ'].includes(e.name)), `${m}分：やったことのない種目は足さない ${p.exercises.map(e => e.name)}`);
  }
  const p45 = E.planSession({ store: 'shioda', part: 'legs', analysis: a, today: '2026-12-10', minutes: 45 });
  const le45 = p45.exercises.find(e => e.name === 'レッグエクステンション').sets.filter(x => x.type === 'main').length;
  assert.ok(le45 >= 3, `45分でもレッグエクステンションを2セットに削らない（${le45}）`);
});

test('AI plan cannot cut main sets, drop core exercises, or add exercises the user does not do (12/10)', () => {
  const S = (w, r) => ({ type: 'main', weight: w, reps: r, done: true });
  const day = d => ({ date: d, workoutSessions: [{ id: d, status: 'finished', store: 'shioda', part: 'legs', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:00:00Z',
    exercises: [{ name: 'レッグプレス', sets: [S(170, 12), S(170, 12)] }, { name: 'レッグエクステンション', sets: [S(80, 12), S(90, 10), S(100, 11), S(100, 11), S(80, 15)] }, { name: 'アブダクション', sets: [S(100, 15), S(100, 15)] }] }] });
  const a = E.analyze([day('2026-11-27'), day('2026-12-04')], '2026-12-10');
  const local = E.planSession({ store: 'shioda', part: 'legs', analysis: a, today: '2026-12-10', minutes: 60 });
  const le = local.exercises.find(e => e.name === 'レッグエクステンション');
  const v = E.validatePlan({ exercises: [
    { name: 'レッグプレス', sets: local.exercises.find(e => e.name === 'レッグプレス').sets },
    { name: 'レッグエクステンション', sets: le.sets.filter(x => x.type === 'main').slice(0, 2) },
    { name: 'ヒップスラスト', sets: [{ type: 'main', weight: 30, reps: 12 }] }] }, local, a, {}, null, null);
  const names = v.exercises.map(e => e.name);
  assert.ok(v.exercises.find(e => e.name === 'レッグエクステンション').sets.filter(x => x.type === 'main').length >= 5); // AIの2セットは採用せず、前回の5セット以上に戻す
  assert.ok(!names.includes('ヒップスラスト'), names.join());
  assert.ok(names.includes('アブダクション'), names.join()); // 続けている種目をAIが外したら戻す
});

test('worker voice_transcribe: audio → text (ja), falls back to the next model when a model is unavailable', async () => {
  const { default: worker } = await import('../api/analyze-meal.js');
  const realFetch = globalThis.fetch; const seen = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/auth/v1/user')) return new Response(JSON.stringify({ id: 'u' }), { status: 200 });
    const model = init.body.get('model'); seen.push({ url: String(url), model, lang: init.body.get('language'), file: init.body.get('file') });
    if (model === 'gpt-transcribe') return new Response(JSON.stringify({ error: { code: 'model_not_found', message: 'The model does not exist' } }), { status: 404 });
    return new Response(JSON.stringify({ text: ' 今日は塩田でレッグエクステンションを多めにしたい ' }), { status: 200 });
  };
  try {
    const audio = 'data:audio/mp4;base64,' + Buffer.from('x'.repeat(2000)).toString('base64');
    const res = await worker.fetch(new Request('https://w/', { method: 'POST', headers: { Origin: 'http://localhost:8000', Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'voice_transcribe', audio }) }),
      { OPENAI_API_KEY: 'k', SUPABASE_URL: 'https://s', SUPABASE_PUBLISHABLE_KEY: 'p', AI_CHAT_RATE_LIMITER: { limit: async () => ({ success: true }) }, PHOTO_RATE_LIMITER: { limit: async () => ({ success: true }) } });
    const j = await res.json();
    assert.equal(res.status, 200); assert.equal(j.text, '今日は塩田でレッグエクステンションを多めにしたい'); assert.equal(j.model, 'gpt-4o-mini-transcribe');
    assert.ok(seen.every(c => c.url === 'https://api.openai.com/v1/audio/transcriptions' && c.lang === 'ja'));
    assert.equal(seen[0].file.name, 'voice.m4a');
    const bad = await worker.fetch(new Request('https://w/', { method: 'POST', headers: { Origin: 'http://localhost:8000', Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'voice_transcribe', audio: 'x' }) }),
      { OPENAI_API_KEY: 'k', SUPABASE_URL: 'https://s', SUPABASE_PUBLISHABLE_KEY: 'p', AI_CHAT_RATE_LIMITER: { limit: async () => ({ success: true }) }, PHOTO_RATE_LIMITER: { limit: async () => ({ success: true }) } });
    assert.equal(bad.status, 400);
  } finally { globalThis.fetch = realFetch; }
});

test('self-best and estimated 1RM (Epley, same store/equipment; dumbbells shared) and PR detection; form video search link', () => {
  const a = E.analyze(confirmed, TODAY);
  const b = E.bestsFor(a, 'shioda', 'レッグエクステンション');
  assert.deepEqual(b.heavy, { weight: 90, reps: 13, date: '2026-11-17' });
  assert.equal(b.e1.value, 129); // 90×(1+13/30)=129
  assert.deepEqual(E.prCheck(b, 100, 10), ['最高重量 90kg → 100kg', '推定1RM 129kg → 133.5kg']);
  assert.equal(E.prCheck(b, 90, 12), null);
  assert.equal(E.bestsFor(a, 'honten', 'レッグエクステンション'), null); // マシンは他店の記録を使わない
  assert.ok(E.bestsFor(a, 'honten', 'DBサイドレイズ')); // ダンベルは店舗共通
  assert.ok(E.allBests(a).length >= 15);
  assert.match(decodeURIComponent(E.formVideoUrl('ISOデクライン片側')), /^https:\/\/www\.youtube\.com\/results\?search_query=ISOデクラインプレス フォーム やり方$/);
});

test('plate step (12/10): plate/barbell weights move only in the user setting (default 10kg); AI 172.5kg is snapped; machines keep small steps', () => {
  E.setConfig({});
  const run = (n, a) => E.progressMain(a.map(([weight, reps]) => ({ weight, reps })), n, null, {}).sets.map(x => x.weight);
  assert.deepEqual(run('レッグプレス', [[170, 15]]), [180]);
  assert.deepEqual(run('ベンチプレス', [[80, 12]]), [90]);
  assert.deepEqual(run('レッグエクステンション', [[90, 15]]), [95]); // マシンは5kg
  E.setConfig({ plateStep: 20 }); assert.deepEqual(run('レッグプレス', [[170, 15]]), [170]); // 190kgでは推定10回で下限12回に届かない→まず170kgで回数
  E.setConfig({ plateStep: 5 }); assert.deepEqual(run('レッグプレス', [[170, 15]]), [175]);
  E.setConfig({});
  assert.equal(E.snapPlate('レッグプレス', 172.5, 170), 170);
  assert.equal(E.snapPlate('カーフプレス', 152.5, 150), 150);
  assert.equal(E.snapPlate('レッグエクステンション', 92.5, 90), 92.5); // マシンはそのまま
  const a = E.analyze(confirmed, TODAY);
  const local = E.planSession({ store: 'shioda', part: 'legs', analysis: a, today: TODAY, minutes: 60 });
  const v = E.validatePlan({ exercises: [{ name: 'レッグプレス', sets: [{ type: 'main', weight: 172.5, reps: 12 }, { type: 'main', weight: 170, reps: 12 }, { type: 'main', weight: 150, reps: 15 }] }] }, local, a, {}, null, null);
  assert.ok(v.exercises.find(e => e.name === 'レッグプレス').sets.every(x => x.weight === null || x.weight % 10 === 0), JSON.stringify(v.exercises[0].sets));
  assert.ok(v.fixes.some(f => /プレートの刻み（10kg）/.test(f)));
  assert.equal(E.prefsNormalized({ plateStep: 2.5 }).plateStep, 2.5);
  assert.equal(E.prefsNormalized({}).plateStep, 10);
});

test('review: recent PRs (30 days), e1RM trends with delta vs ~3 months, weekly sets by part', () => {
  const extra = { date: '2026-12-04', workoutSessions: [{ id: 'x', status: 'finished', store: 'shioda', part: 'legs', startedAt: '2026-12-04T08:00:00Z', finishedAt: '2026-12-04T09:00:00Z', exercises: [{ name: 'レッグエクステンション', sets: [{ type: 'main', weight: 100, reps: 11, done: true }] }] }] };
  const a = E.analyze([...confirmed, extra], '2026-12-10');
  const prs = E.recentPRs(a, '2026-12-10');
  assert.equal(prs.length, 1); assert.equal(prs[0].name, 'レッグエクステンション'); assert.equal(prs[0].e1, 136.5); assert.deepEqual(prs[0].heavier, { from: 90, to: 100 });
  const tr = E.e1Trends(a, '2026-12-10').find(t => t.name === 'レッグエクステンション');
  assert.equal(tr.delta, 7.5); assert.equal(tr.base.date, '2026-11-17');
  const wk = E.weeklyPartSets(a, '2026-12-10', 8);
  assert.equal(wk.length, 8); assert.equal(wk[wk.length - 1].counts.legs, 1);
  assert.equal(wk.reduce((s, w) => s + w.total, 0), 12 + 17 + 17 + 20 + 1); // 確定実績の本セット合計＋12/4
});

test('exercise evidence grades: only exercises with verified studies; every reference exists in evidence.json; swap options prefer grade A', () => {
  const ids = new Set(evidence.items.filter(x => x.verified && x.doi && x.url).map(x => x.id));
  for (const r of E.evidenceList()) { assert.ok(ids.has(r.ev), `${r.name}→${r.ev}`); assert.ok(['A', 'B', 'C', 'note'].includes(r.grade)); }
  assert.equal(E.exEvidence('オーバーヘッドエクステンション').grade, 'A');
  assert.equal(E.exEvidence('ケーブルプレスダウン').grade, 'C');
  assert.equal(E.exEvidence('ラットプルダウン・ワイド').ev, 'grip-load');
  assert.equal(E.exEvidence('DBサイドレイズ').ev, 'raise-equipment');
  assert.equal(E.exEvidence('データのない種目'), null); // 研究のない種目には付けない
  const S = (w, r) => ({ type: 'main', weight: w, reps: r, done: true });
  const recs = ['2026-11-05', '2026-11-12', '2026-11-19', '2026-11-26'].map(d => ({ date: d, workoutSessions: [{ id: d, status: 'finished', store: 'honten', part: 'arms', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:00:00Z', exercises: [{ name: 'ケーブルプレスダウン', sets: [S(30, 12)] }] }] }));
  const a = E.analyze(recs, '2026-12-10');
  const opts = E.swapOptions(a, 'honten', 'arms', 'ケーブルプレスダウン', ['ケーブルプレスダウン'], {});
  assert.equal(opts[0].name, 'オーバーヘッドエクステンション', JSON.stringify(opts));
  assert.match(opts[0].basis, /根拠A/);
});

test('user report 12/15: no impossible weight jumps (60×12→65×10, 40×12→50×10); raise only when the estimated reps at the new weight reach the range', () => {
  E.setConfig({});
  const r1 = E.progressMain([{ weight: 65, reps: 10 }, { weight: 60, reps: 12 }, { weight: 65, reps: 10 }], 'ラットプルダウン・ワイド', null, {});
  assert.deepEqual(r1.sets.map(x => [x.weight, x.reps]), [[65, 10], [60, 13], [65, 10]]);
  assert.match(r1.sets[1].why, /65kgでは推定8回で目安の下限10回に届かないため、まず60kgで13回/);
  E.setConfig({ plateStep: 10 });
  const r2 = E.progressMain([{ weight: 40, reps: 12 }], 'EZバーカール', null, {});
  assert.deepEqual(r2.sets.map(x => [x.weight, x.reps]), [[40, 13]]); // 50kgにいきなり上げない
  E.setConfig({});
  // どの上げ方でも、目標回数は推定回数を超えない
  for (const [n, w, r] of [['レッグエクステンション', 90, 15], ['マシンショルダープレス', 40, 12], ['チェストプレス', 82, 15], ['DBサイドレイズ', 8, 21]]) {
    const x = E.progressMain([{ weight: w, reps: r }], n, null, {}).sets[0];
    if (x.weight > w) assert.ok(x.reps <= Math.floor(30 * (w * (1 + Math.min(r, 20) / 30) / x.weight - 1)) + 2, `${n}: ${w}×${r}→${x.weight}×${x.reps}`);
  }
});

test('AI plan with an unreachable target (40×12 → 50×10) is replaced by the app plan', () => {
  E.setConfig({});
  const S = (w, r) => ({ type: 'main', weight: w, reps: r, done: true });
  const recs = ['2026-12-01', '2026-12-08'].map(d => ({ date: d, workoutSessions: [{ id: d, status: 'finished', store: 'shioda', part: 'arms', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:00:00Z', exercises: [{ name: 'マシントライセプス', sets: [S(40, 12), S(40, 10)] }] }] }));
  const a = E.analyze(recs, '2026-12-15');
  const local = E.planSession({ store: 'shioda', part: 'arms', analysis: a, today: '2026-12-15', minutes: 60 });
  const v = E.validatePlan({ exercises: [{ name: 'マシントライセプス', sets: [{ type: 'main', weight: 50, reps: 10 }, { type: 'main', weight: 40, reps: 10 }] }] }, local, a, {}, null, null);
  const ex = v.exercises.find(e => e.name === 'マシントライセプス');
  assert.ok(ex.sets.every(x => (x.weight || 0) <= 42.5), JSON.stringify(ex.sets));
  assert.ok(v.fixes.some(f => /説明できない|推定1RMでは届かない目標/.test(f)), v.fixes.join());
  const v2 = E.validatePlan({ exercises: [{ name: 'マシントライセプス', sets: [{ type: 'main', weight: 42.5, reps: 12 }, { type: 'main', weight: 40, reps: 10 }] }] }, local, a, {}, null, null);
  assert.ok(v2.fixes.some(f => /推定1RMでは届かない目標/.test(f)), v2.fixes.join()); // 1段階の増量でも回数が無理なら採用しない
});

test('new-exercise suggestions: only selection evidence (A/B), not in the plan, not recently done; pressdown → overhead replaces', () => {
  E.setConfig({});
  const S = (w, r) => ({ type: 'main', weight: w, reps: r, done: true });
  const recs = ['2026-12-01', '2026-12-08'].map(d => ({ date: d, workoutSessions: [{ id: d, status: 'finished', store: 'shioda', part: 'arms', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:00:00Z', exercises: [{ name: 'ケーブルプレスダウン', sets: [S(40, 12)] }, { name: 'EZバーカール', sets: [S(30, 10)] }] }] }));
  const a = E.analyze(recs, '2026-12-15');
  const sg = E.suggestNew(a, 'shioda', 'arms', ['ケーブルプレスダウン', 'EZバーカール'], {});
  assert.deepEqual(sg.map(x => x.name), ['オーバーヘッドエクステンション', 'プリーチャーカール']);
  assert.equal(sg[0].replaces, 'ケーブルプレスダウン');
  assert.ok(!sg.some(x => x.name === 'ケーブルカール')); // やり方の研究だけの種目は提案理由にしない
  assert.equal(E.suggestNew(a, 'shioda', 'arms', ['ケーブルプレスダウン'], { skip: ['オーバーヘッドエクステンション', 'プリーチャーカール'] }).length, 0);
  assert.equal(E.suggestNew(a, 'shioda', 'chest', ['チェストプレス'], {}).length, 1); // 同じ研究（インクライン）からは1つ
  assert.equal(E.suggestNew(a, 'shioda', 'back', ['ラットプルダウン・ワイド'], {}).length, 0); // 根拠のない部位は提案しない
  const nx = E.newExercise(a, 'shioda', 'オーバーヘッドエクステンション', 'コーチの提案で追加', {});
  assert.equal(nx.reason, 'コーチの提案で追加'); assert.ok(nx.sets.some(x => x.type === 'main'));
});

test('user report 12/17: 75 minutes chosen → the plan reaches close to 75 minutes (exercises first, then sets up to the past max, then once-done, then extra sets on core only)', () => {
  E.setConfig({});
  const S = (w, r, t = 'main') => ({ type: t, weight: w, reps: r, done: true });
  const day = (d, ex) => ({ date: d, workoutSessions: [{ id: d, status: 'finished', store: 'shioda', part: 'legs', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:15:00Z', exercises: ex }] });
  const recs = [day('2026-11-28', [{ name: 'レッグプレス', sets: [S(170, 15), S(170, 12)] }, { name: 'ヒップスラスト', sets: [S(20, 15), S(30, 10), S(30, 15)] }, { name: 'レッグエクステンション', sets: [S(80, 12), S(90, 10), S(100, 10)] }]),
    day('2026-12-04', [{ name: 'レッグプレス', sets: [S(170, 15), S(175, 12), S(170, 12)] }, { name: 'レッグカール', sets: [S(80, 12), S(80, 11), S(80, 12), S(75, 15)] }, { name: 'レッグエクステンション', sets: [S(80, 12), S(90, 10), S(100, 11), S(100, 11), S(80, 15)] }, { name: 'アブダクション', sets: [S(100, 15), S(100, 16), S(90, 18)] }, { name: '片足レッグプレス', sets: [S(30, 12), S(37.5, 10), S(30, 12)] }]),
    day('2026-12-11', [{ name: 'レッグプレス', sets: [S(170, 12), S(200, 10), S(150, 12)] }, { name: 'レッグカール', sets: [S(80, 12), S(80, 12)] }, { name: 'レッグエクステンション', sets: [S(80, 12), S(90, 10), S(100, 11)] }, { name: 'アブダクション', sets: [S(100, 16), S(100, 16)] }, { name: 'カーフプレス', sets: [S(150, 20), S(150, 25)] }, { name: 'アダクション', sets: [S(50, 12), S(60, 13)] }])];
  const a = E.analyze(recs, '2026-12-17');
  for (const m of [45, 60, 75, 90]) {
    const p = E.planSession({ store: 'shioda', part: 'legs', analysis: a, today: '2026-12-17', minutes: m });
    const est = E.planStats(p, m).est;
    assert.ok(est >= m - 6 && est <= m + 5, `${m}分 → 約${est}分`);
    if (m >= 60) assert.ok(p.exercises.find(e => e.name === 'レッグエクステンション').sets.filter(x => x.type === 'main').length >= 5, `${m}分：レッグエクステンションは過去の5セットまで戻す`);
    assert.ok(p.exercises.find(e => e.name === 'レッグカール').sets.filter(x => x.type === 'main').length <= 4, `${m}分：主力以外は過去の最大まで`);
  }
});

test('腕の動線：塩田はケーブルの間にダンベルをまとめ、本店はケーブルを連続', () => {
  const items = ['ケーブルプレスダウン','インクラインカール','ワンハンドケーブルカール','ダンベルハンマーカール'].map(name => ({name, sets:Array(4).fill({type:'main'}), restSec:105}));
  for (const store of ['shioda','honten']) {
    const ordered = E.orderForFlow(items,store);
    assert.deepEqual(ordered.map(e=>items.indexOf(e)),store==='shioda'?[0,1,3,2]:[0,2,1,3]);
    assert.deepEqual(E.orderForFlow(ordered,store),ordered);
  }
});

test('限界の記録は次回の増量を抑え、強度ゼロと未入力を区別',()=>{
  const sets=[{weight:60,reps:12,rir:0},{weight:60,reps:11,rir:null}];
  const p=E.progressMain(sets,'チェストプレス',{}, {});
  assert.deepEqual(p.sets.map(x=>[x.weight,x.reps]),[[60,12],[60,11]]);
  const a=E.analyze([{date:TODAY,workoutSessions:[{id:'effort',status:'finished',store:'honten',part:'chest',fatigue:4,exercises:[{name:'チェストプレス',sets:sets.map(x=>({...x,type:'main',done:true}))}]}]}],TODAY);
  const effort=E.aiContext(a,'honten','chest').exerciseStats[0].recentEffort[0];
  assert.deepEqual(effort.rir,[0,null]);
  assert.equal(effort.fatigue,4);
});
