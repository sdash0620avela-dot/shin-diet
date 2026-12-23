// AI Life Navi v23 E2E（iPhone 13相当・Chromium）— 仕様書23の必須テスト
// 本番データ保護：Supabaseは e2e/fake-supabase.js（仮想クラウド）、AI Workerはモック。本番Supabaseへの通信は遮断。
// 使い方：node e2e/run-e2e.mjs   （BASE_URL を指定すると公開URLで実行。その場合もSupabase・AIはモック）
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'e2e', 'artifacts'); mkdirSync(OUT, { recursive: true });
const PORT = 8000;
const BASE = process.env.BASE_URL || `http://localhost:${PORT}/`;
const WORKER = 'https://shin-diet-photo-analysis.sdash0620.workers.dev/';
const SUPA_LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
const FAKE = readFileSync(join(ROOT, 'e2e', 'fake-supabase.js'), 'utf8');
const USER = { id: 'e2e-owner', email: 'owner@example.test' };
const TODAY = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

let server;
if (!process.env.BASE_URL) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
  server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, BASE).pathname).replace(/^\/+/, '') || 'index.html';
    const file = join(ROOT, path);
    if (!file.startsWith(ROOT) || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(readFileSync(file));
  }).listen(PORT);
}

/* ---------- 仮想クラウド・AIモック ---------- */
const cloud = { diet_profiles: new Map(), diet_records: new Map(), fail: false };
const ai = { mode: 'ok', delay: 300, calls: [] };
function dbHandle(body) {
  if (cloud.fail) throw new Error('cloud down');
  const t = cloud[body.table];
  if (body.op === 'select') return { data: [...t.values()].filter(r => r.user_id === body.filters.user_id) };
  body.rows.forEach(r => { if (r.user_id !== body.user) throw new Error('RLS'); t.set(body.table === 'diet_profiles' ? r.user_id : `${r.user_id}|${r.record_date}`, JSON.parse(JSON.stringify(r))); });
  return { data: [] };
}
function aiOut(body) {
  if (ai.mode === 'invalid') return { summary: 'broken', warnings: [], exercises: [{ name: '', sets: 'x' }] };
  if (body.kind === 'workout_plan' && ai.mode === 'short') return { summary: 'AIモック（短い）', warnings: [], model: 'mock', exercises: [...(body.baseline || []).slice(0, 3).map(b => ({ name: b.name, sets: b.sets, restSec: b.restSec, reason: 'AI短縮', isNew: false, newReason: '' })), ...['「6', '', '123'].map(name => ({name, sets:[]}))] };
  if (body.kind === 'workout_plan') return { summary: 'AIモック', warnings: [], model: 'mock', exercises: (body.baseline || []).map(b => ({ name: b.name, sets: b.sets, restSec: b.restSec, reason: 'AI：' + String(b.reason).slice(0, 20), isNew: false, newReason: '' })) };
  if (body.kind === 'workout_chat') {
    if (/刻み/.test(body.message)) return { reply: '2.5kg刻みで進めます。', proposal: { target: 'next', summary: '刻み', exercises: [{ name: 'レッグプレス', sets: [{ type: 'main', weight: 172.5, reps: 12 }, { type: 'main', weight: 170, reps: 12 }], restSec: 135, reason: '' }] },
      ratings: [{ exercise: 'レッグカール', aspect: 'effect', value: 'good', note: '' }, { exercise: 'レッグプレス', aspect: 'preference', value: 'note', note: '刻み' }], preferenceChanges: [{ action: 'add', type: 'note', value: 'プレートを使う種目は5kg刻みを避け、2.5kg刻みを優先する', store: '' }] };
    if (/インクライン/.test(body.message)) return { reply: '評価を保存します。', proposal: null, ratings: [{ exercise: 'ベンチインクライン・ケーブルフライ', aspect: 'effect', value: 'good', note: '通常より効く' }], preferenceChanges: [] };
    if (/ケーブル/.test(body.message)) { const ex = body.plan.exercises; const done = ex.filter(e => e.doneSets > 0), rest = ex.filter(e => !(e.doneSets > 0)); const cable = rest.filter(e => /ケーブル|フェイスプル/.test(e.name)); return { reply: 'ケーブル種目を最後に回します。', proposal: { target: 'current', summary: 'ケーブルを後半へ', exercises: [...done, ...rest.filter(e => !cable.includes(e)), ...cable].map(e => ({ name: e.name, sets: e.sets.map(s => ({ type: s.type, weight: s.weight, reps: s.reps })), restSec: e.restSec || 90, reason: '', isNew: false, newReason: '' })) }, ratings: [], preferenceChanges: [] }; }
    return { reply: '了解しました。', proposal: null, ratings: [], preferenceChanges: [] };
  }
  if (body.kind === 'voice_transcribe') return { text: '今日は塩田でレッグエクステンションを多めにしたい', model: 'mock' };
  if (body.kind === 'workout_review') return { evaluation: 'AIモック評価：維持できています。', nextTargets: [{ exercise: 'マシンショルダープレス', target: '40×10、50×10、40×12' }] };
  return {};
}
async function routeAll(context) {
  await context.route(SUPA_LIB, r => r.fulfill({ status: 200, contentType: 'text/javascript', body: FAKE }));
  await context.route('https://fake-supabase.test/**', async r => { try { r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(dbHandle(JSON.parse(r.request().postData()))) }); } catch (e) { r.fulfill({ status: 503, body: e.message }); } });
  await context.route('https://ulorhqbotwsbhyoapixi.supabase.co/**', r => r.abort());
  await context.route(WORKER + '**', async r => {
    const body = JSON.parse(r.request().postData() || '{}');
    const headers = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
    if (body.kind === 'server_time') return r.fulfill({ status: 200, headers, body: JSON.stringify({ server_time: new Date().toISOString() }) });
    ai.calls.push({ kind: body.kind, store: body.store, part: body.part, body });
    if (ai.hold) await ai.hold;
    await new Promise(res => setTimeout(res, ai.mode === 'slow' ? 70000 : ai.delay));
    if (ai.mode === 'error') return r.fulfill({ status: 502, headers, body: JSON.stringify({ error: 'AIコーチでエラーが発生しました。' }) });
    r.fulfill({ status: 200, headers, body: JSON.stringify(aiOut(body)) }).catch(() => {});
  });
}
function seedCloud() {
  const d = n => new Date(Date.parse(TODAY) - n * 86400e3).toISOString().slice(0, 10);
  const rows = [{ date: d(60), strength: '胸25セット　1時間', weight: 121, intake: 2000 }, { date: d(40), workoutPlace: '本店', workoutPart: 'legs', workoutExercises: [{ name: 'レッグプレス', weight: 160, reps: 12, sets: 3 }], weight: 120, intake: 1900 }, { date: d(1), weight: 118.4, intake: 2100 }];
  rows.forEach(r => { r.updatedAt = `${r.date}T12:00:00.000Z`; cloud.diet_records.set(`${USER.id}|${r.date}`, { user_id: USER.id, record_date: r.date, record: r, updated_at: r.updatedAt }); });
  cloud.diet_profiles.set(USER.id, { user_id: USER.id, settings: { displayName: '慎', startDate: '2026-06-17', startWeight: 127.4, goalWeight: 95, baseBurn: 2800, updatedAt: '2026-11-01T00:00:00.000Z' }, updated_at: '2026-11-01T00:00:00.000Z' });
  return rows.length;
}

/* ---------- 補助 ---------- */
const results = [], timings = {};
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
async function newDevice({ sw = false, user = USER, consent = true } = {}) {
  const context = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: sw ? 'allow' : 'block', locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  await routeAll(context);
  await context.addInitScript(([u, key, c]) => { if (!sessionStorage.getItem('e2eInit')) { sessionStorage.setItem('e2eInit', '1'); if (u) localStorage.setItem('e2eAuthUser', JSON.stringify(u)); if (c) localStorage.setItem(key, JSON.stringify({ version: '1', acceptedAt: new Date().toISOString() })); } }, [user, `shinDiet:${user && user.id}:aiconsent`, consent]);
  const page = await context.newPage();
  page.on('dialog', d => d.accept(d.type() === 'prompt' ? (page._promptAnswer || '') : undefined));
  page.on('pageerror', e => check('JSエラーが発生しない', false, e.message));
  return { context, page };
}
const ready = async (page, uid = USER.id) => { await page.waitForFunction(id => window.WorkoutUI && typeof activeStorageId !== 'undefined' && activeStorageId === id, uid, { timeout: 15000 }); await page.waitForTimeout(400); };
const tab = (page, label) => page.locator('.tab', { hasText: label }).click();
const ls = (page, key) => page.evaluate(k => JSON.parse(localStorage.getItem(k) || 'null'), key);
const K = { active: `shinDiet:${USER.id}:workoutactive`, records: `shinDiet:${USER.id}:records`, settings: `shinDiet:${USER.id}:settings` };
const activeSession = page => ls(page, K.active);

/* ================= シナリオ ================= */
const seeded = seedCloud();
{
  const {context,page}=await newDevice();
  await page.goto(BASE); await ready(page);
  await page.evaluate(()=>{
    const k='shinDiet:e2e-owner:records',rows=JSON.parse(localStorage.getItem(k)||'[]');
    for(const i of [8,3]){
      const date=new Date(Date.now()+9*3600000-i*86400000).toISOString().slice(0,10);
      rows.push({date,updatedAt:new Date().toISOString(),weight:i===8?105:103,workoutSessions:[{id:'growth'+i,status:'finished',store:'honten',part:'chest',startedAt:date+'T08:00:00Z',finishedAt:date+'T09:00:00Z',exercises:[{name:'チェストプレス',sets:[{type:'main',weight:90,reps:10,done:true}]}]}]});
    }
    localStorage.setItem(k,JSON.stringify(rows));
  });
  await page.click('[data-act=growth]');
  await page.click('[data-period="90"]');
  check('体重減少と同一重量の維持を表示', (await page.locator('dialog[open]').innerText()).includes('減量中も推定筋力を維持'));
  await page.click('dialog[open] [data-close]');
  await page.click('#trainRoot [data-act=part][data-v=arms]');
  await page.click('#trainRoot [data-act=start]');
  const prior=await activeSession(page);
  await page.click('[data-act=busy]');
  const moved=await activeSession(page);
  check('混雑時の順番変更で内容と開始時刻を保持',prior.exercises[0].name!==moved.exercises[0].name&&prior.startedAt===moved.startedAt&&JSON.stringify(prior.exercises.map(e=>e.name).sort())===JSON.stringify(moved.exercises.map(e=>e.name).sort()));
  await context.close();
}

{
  const {context,page}=await newDevice();
  await page.goto(BASE); await ready(page);
  await page.click('#trainRoot [data-act="part"][data-v="chest"]');
  await page.click('#trainRoot [data-act="start"]');
  check('開始直後にセット完了が固定バーの上に表示される',await page.evaluate(()=>document.querySelector('[data-act="quickdone"]').getBoundingClientRect().bottom<=document.querySelector('#trainRoot .lv-bar').getBoundingClientRect().top));
  const beforeStep=await activeSession(page);
  const stepBtn=page.locator('#lvFocus [data-field="reps"][data-v="1"]');
  await stepBtn.click();
  const changed=(await activeSession(page)).exercises[0].sets[0];
  const target=beforeStep.exercises[0].sets[0];
  check('回数＋は実績だけを更新',changed.reps===target.reps+1 && changed.plannedReps===target.plannedReps);
  await page.click('#lvFocus [data-field="reps"][data-v="-1"]');
  check('回数を戻し表にも反映',Number(await page.locator('tr.lv-current [data-f="reps"]').inputValue())===target.reps);
  await page.click('[data-act="quickdone"]');
  const first=await activeSession(page);
  check('今のセットを完了',first.exercises[0].sets[0].done);
  await page.click('[data-act="park"]');
  await page.click('#trainRoot [data-act="part"][data-v="arms"]');
  await page.waitForTimeout(1600);
  await page.click('#trainRoot [data-act="start"]');
  check('保留中に別部位を開始',(await activeSession(page)).id!==first.id);
  await page.click('[data-act="park"]');
  await page.reload(); await ready(page);
  await page.click('[data-act="unpark"][data-v="'+first.id+'"]',{timeout:5000});
  const restored=await activeSession(page);
  check('再起動後に開始時刻・完了・保留時間を復元',restored.startedAt===first.startedAt && restored.exercises[0].sets[0].done && restored.pausedMs>0);
  await page.click('[data-act="quickadd"]');
  const picker=page.locator('dialog.exercise-picker');
  check('種目追加へ直接移動',await picker.isVisible());
  await picker.locator('section button').first().click();
  await picker.getByText('今日だけ',{exact:true}).click();
  const added=await activeSession(page);
  check('今日だけ追加し完了実績を保持',added.exercises.length===restored.exercises.length+1 && added.exercises[0].sets[0].done && added.oneOff.length===1);
  await page.locator('[data-act="chooseSwap"]').last().click();
  await picker.locator('section button').first().click();
  await picker.getByText('次回からも',{exact:true}).click();
  const rules=(await ls(page,K.settings)).workoutCoach.exerciseChoices;
  check('店舗別の次回設定を保存',rules[added.store+':chest'][0].to===(await activeSession(page)).exercises.at(-1).name);
  await context.close();
}
cloud.diet_records.clear(); cloud.diet_profiles.clear(); ai.calls.length=0; seedCloud();
{
  const { context, page } = await newDevice();
  const t0 = Date.now(); await page.goto(BASE); await ready(page);
  const homeFirst = await page.locator('#home').innerText();
  check('起動直後は今日の日付と「今日の部位を選択」（次の予定は出さない）', /今日の部位を選択/.test(homeFirst) && /\d+月\d+日（.）/.test(homeFirst) && !/次の予定/.test(homeFirst) && (await page.locator('#trainRoot [data-act="start"]').count()) === 0);
  const tp = Date.now(); await page.click('#trainRoot [data-act="part"][data-v="chest"]');
  await page.locator('#trainRoot .lv-ex').first().waitFor(); timings.partToMenuMs = Date.now() - tp; timings.homeMenuMs = Date.now() - t0;
  check('部位を押すと「今日は胸トレ」とメニューを表示し、選択を日付つきで保存', /今日は胸トレ/.test(await page.locator('#trainHomeCard').innerText()) && (await ls(page, K.settings)).workoutCoach.today.part === 'chest' && (await ls(page, K.settings)).workoutCoach.today.date === TODAY);
  // フェーズ1：筋トレ専用の画面構成
  const tabs = await page.locator('.tabs .tab').allInnerTexts();
  check('下部ナビは ホーム・筋トレ・履歴・AIコーチ・設定 の5項目', JSON.stringify(tabs.map(t => t.trim())) === JSON.stringify(['ホーム', '筋トレ', '履歴', 'AIコーチ', '設定']), tabs.join('/'));
  check('ホームに食事機能を表示しない', !(await page.locator('#home').innerText()).match(/食事|カロリー収支|栄養/));
  check('ホームに今日の部位・店舗・時間・疲労度・痛み・開始ボタン', await page.locator('#trainRoot [data-act="start"]').isVisible() && (await page.locator('#trainRoot [data-act="fatigue"]').count()) === 5 && await page.locator('#lvPainInput').isVisible());
  check('メニューは横並びでなく、セットごとの行（区分・重量・回数・完了）で表示', (await page.locator('#trainRoot .lv-ex').first().locator('tr[data-si]').count()) >= 2 && (await page.locator('#trainRoot .lv-preview').count()) === 0);
  {
    // 確定実績（前回の比較元）の自動登録が終わるのを待つ（公開URLは読み込みが遅く、登録前に確認してしまうため）
    await page.waitForFunction(() => document.querySelectorAll('#trainRoot .lv-mark').length > 0, null, { timeout: 10000 }).catch(() => {});
    const coachTexts = await page.locator('#trainRoot .lv-coach').allInnerTexts();
    const marks = await page.locator('#trainRoot .lv-mark').allInnerTexts();
    check('各種目に「今日の目標」と前回からの変更（重量アップ・+回）を開かずに表示', coachTexts.length >= 3 && coachTexts.every(t => /目標：本セット\d+本・各\d+〜\d+回/.test(t)) && coachTexts.some(t => /重量アップ|\+\d+回/.test(t)) && marks.length >= 1, coachTexts.slice(0, 2).join(' / ').replace(/\s+/g, ' ').slice(0, 160));
    await page.locator('#trainRoot .lv-ex').first().screenshot({ path: join(OUT, 'v24-coach-card.png') }).catch(() => {}); // 目視確認用の画像。画面の再描画と重なっても止めない
  }
  check('開始前は完了チェックが無効、並べ替え・削除は編集モードのみ', await page.locator('#trainRoot .lv-check').first().isDisabled() && (await page.locator('#trainRoot [data-act="delex"]').count()) === 0);
  const seededDates = [...cloud.diet_records.values()].filter(r => r.user_id === USER.id).map(r => r.record);
  const localNow = await ls(page, K.records);
  check('既存の体重・食事データはクラウドから同期され保持（自動登録で上書きしない）', seededDates.every(c => localNow.some(r => r.date === c.date && r.weight === c.weight && r.intake === c.intake)), `${localNow.length}件`);
  // 確定実績の登録（重複防止）
  await page.waitForFunction(k => (JSON.parse(localStorage.getItem(k) || '[]')).some(r => (r.workoutSessions || []).some(s => s.id === 'confirmed-2026-11-17-shioda-legs')), K.records, { timeout: 8000 }).catch(() => {});
  await tab(page, '履歴');
  let recs = await ls(page, K.records);
  const ids = recs.flatMap(r => (r.workoutSessions || []).map(s => s.id));
  check('確定実績4件を同期後に自動登録（11/17脚を含む・ボタン操作不要）', ['confirmed-2026-11-17-shioda-legs', 'confirmed-2026-11-24-honten-chest', 'confirmed-2026-11-25-shioda-back', 'confirmed-2026-11-26-shioda-shoulders'].every(id => ids.includes(id)));
  const sums = recs.flatMap(r => (r.workoutSessions || []).filter(s => s.id.startsWith('confirmed')).map(s => [s.summary.totalSets, s.summary.warmupSets, s.summary.mainSets, s.summary.totalReps, s.summary.minutes].join('/')));
  check('登録後の集計が確定値と一致（11/17：12/0/12/177・11/24：24/7/17/324/65・11/25：24/7/17/262/62・11/26：24/4/20/326/53）', JSON.stringify(sums) === JSON.stringify(['12/0/12/177/', '24/7/17/324/65', '24/7/17/262/62', '24/4/20/326/53']), sums.join(' '));
  await page.evaluate(() => { const r = JSON.parse(localStorage.getItem('shinDiet:e2e-owner:records')); window.__seedAgain = true; });
  check('登録ボタンは登録後に消える（二重登録防止）', (await page.locator('[data-act="seed"]').count()) === 0);
  await page.locator('[data-act="histopen"]').first().click();
  const histText = await page.locator('#historyRoot').innerText();
  check('履歴に全セット（準備／本）を表示', /準備 20×12/.test(histText) && /本 50×9/.test(histText), histText.slice(0, 80).replace(/\s+/g, ' '));
  check('種目別の推移グラフを表示', (await page.locator('#historyRoot svg.lv-chart').count()) >= 1);
  await page.screenshot({ path: join(OUT, 'v23-history.png') });
  await tab(page, 'ホーム');
  await page.click('#trainRoot [data-act="store"][data-v="shioda"]'); await page.click('#trainRoot [data-act="part"][data-v="legs"]');
  const byTime = [];
  for (const m of [45, 60, 75, 90]) { await page.click(`#trainRoot [data-act="minutes"][data-v="${m}"]`); const pl = await page.evaluate(() => WorkoutUI._ui.plan); byTime.push([pl.exercises.length, Math.max(...pl.exercises.map(e => e.sets.filter(s => s.type === 'main').length)), pl.estMinutes]); }
  check('予定時間を変えても、1種目のセット数は過去の最大＋2（主力のみ）まで・やったことのない種目は足さない（45/60/75/90分）', byTime.every((x, i) => i === 0 || x[0] >= byTime[i - 1][0]) && byTime.every(x => x[1] <= 5) && !(await page.evaluate(() => WorkoutUI._ui.plan.exercises.some(e => ['スクワット', 'ブルガリアンスクワット', 'ランジ'].includes(e.name)))) && /予定より約\d+分短い|予定\d+分/.test(await page.locator('#lvPlanSummary').innerText()), byTime.map(x => `${x[0]}種目・最大${x[1]}セット・約${x[2]}分`).join(' / '));
  // 編集モードで削除した種目が、同期・再描画・再読み込みで戻ってこない
  await page.click('#trainRoot [data-act="minutes"][data-v="90"]');
  await page.click('#trainRoot [data-act="editmode"]');
  const victim = await page.locator('#trainRoot .lv-ex').last().locator('.lv-ex-title').innerText();
  await page.locator('#trainRoot .lv-ex').last().locator('[data-act="delex"]').click();
  const victim2 = await page.locator('#trainRoot .lv-ex').last().locator('.lv-ex-title').innerText();
  await page.locator('#trainRoot .lv-ex').last().locator('[data-act="delex"]').click();
  await page.evaluate(() => syncNow(true)); await page.waitForTimeout(1200);
  await page.evaluate(() => { WorkoutUI._ui.plan = null; WorkoutUI.onDataChanged(); WorkoutUI.render(); });
  const namesAfter = await page.locator('#trainRoot .lv-ex-title').allInnerTexts();
  await page.reload(); await ready(page);
  const namesReload = await page.locator('#trainRoot .lv-ex-title').allInnerTexts();
  const gone = n => !namesAfter.some(x => x.includes(n.replace(/^\S+\s/, ''))) && !namesReload.some(x => x.includes(n.replace(/^\S+\s/, '')));
  check('編集モードで削除した種目は、同期・再描画・再読み込み後も戻らない', gone(victim) && gone(victim2), `${victim} / ${victim2} → ${namesReload.length}種目`);
  // 報告の再現：編集でセットを追加し時間を変えると、上の集計（種目数・セット数・見積もり時間）も即座に変わる
  if (!(await page.locator('#trainRoot [data-act="editmode"][aria-pressed="true"]').count())) await page.click('#trainRoot [data-act="editmode"]');
  const sumBefore = await page.locator('#lvPlanSummary').innerText();
  for (let i = 0; i < 4; i++) await page.locator('#trainRoot .lv-ex').first().locator('[data-act="addmain"]').click();
  const sumAdded = await page.locator('#lvPlanSummary').innerText();
  const planNow = await page.evaluate(() => WorkoutUI._ui.plan), setsNow = planNow.exercises.reduce((a, e) => a + e.sets.length, 0);
  check('セットを追加すると上の集計（セット数・見積もり時間）が即反映', sumAdded !== sumBefore && sumAdded.includes(`${setsNow}セット`), `${sumBefore} → ${sumAdded}`);
  await page.click('#trainRoot [data-act="minutes"][data-v="45"]');
  const plan45 = await page.evaluate(() => WorkoutUI._ui.plan), sum45 = await page.locator('#lvPlanSummary').innerText();
  check('時間を変えると集計も変わり、本人が追加したセットは自動で削らない', /予定45分/.test(sum45) && plan45.exercises.reduce((a, e) => a + e.sets.length, 0) === setsNow && /編集済み/.test(await page.locator('#trainRoot .lv-plan-head').innerText()), sum45);
  for (let i = 0; i < 4; i++) await page.locator('#trainRoot .lv-ex').first().locator('[data-act="delset"]').last().click(); // 追加した4セットを削除して元に戻す
  if (await page.locator('#trainRoot [data-act="editmode"][aria-pressed="true"]').count()) await page.click('#trainRoot [data-act="editmode"]');
  await page.click('#trainRoot [data-act="minutes"][data-v="60"]');
  // メニュー生成 10パターン
  for (const store of ['honten', 'shioda']) for (const part of ['chest', 'back', 'shoulders', 'legs', 'arms']) {
    const t = Date.now();
    await page.click(`#trainRoot [data-act="store"][data-v="${store}"]`); await page.click(`#trainRoot [data-act="part"][data-v="${part}"]`);
    const plan = await page.evaluate(() => WorkoutUI._ui.plan);
    const ms = Date.now() - t;
    const names = plan.exercises.map(e => e.name);
    const okEquip = !(store === 'shioda' && names.includes('マシンプルオーバー')) && !names.includes('バーベルベントオーバーロウ');
    const hasMain = plan.exercises.every(e => e.sets.some(s => s.type === 'main'));
    const fitsTime = plan.estMinutes <= plan.minutes + 5;
    let history = true;
    if (store === 'shioda' && part === 'shoulders') history = plan.exercises.find(e => e.name === 'マシンショルダープレス').sets.map(s => s.weight).join() === '20,40,50,42.5'; // 40×12（上限到達）→42.5
    if (store === 'honten' && part === 'chest') history = plan.exercises.find(e => e.name === 'チェストプレス').sets.filter(s => s.type === 'main').map(s => s.weight).join() === '82,82,89,61';
    if (store === 'shioda' && part === 'legs') { const lp = plan.exercises.find(e => e.name === 'レッグプレス'); history = /基準：11\/17/.test(lp.reason) && lp.sets.filter(s => s.type === 'main').slice(0, 3).map(s => s.weight).join() === '180,170,160' && lp.sets.filter(s => s.type === 'warmup').length === 2 && !plan.exercises.some(e => e.isNew && ['レッグプレス', 'レッグカール', 'レッグエクステンション', 'アブダクション'].includes(e.name)); }
    if (store === 'shioda' && part === 'back') history = names.includes('ケーブルプルオーバー') && plan.exercises.find(e => e.name === 'シーテッドロー').sets[0].type === 'warmup';
    check(`生成 ${store}/${part}：設備・除外・準備/本・時間・実績反映`, okEquip && hasMain && fitsTime && history, `${plan.summary}・${ms}ms`);
  }
  // AIモックが反映される（バックグラウンド）
  await page.waitForFunction(() => WorkoutUI._ui.plan && WorkoutUI._ui.plan.source === 'ai', null, { timeout: 8000 }).catch(() => {});
  check('AIコーチの調整結果がバックグラウンドで反映される', await page.evaluate(() => WorkoutUI._ui.plan.source === 'ai'));
  await page.screenshot({ path: join(OUT, 'v23-home.png') });
  // 開始（塩田店・肩）
  await page.click('#trainRoot [data-act="store"][data-v="shioda"]'); await page.click('#trainRoot [data-act="part"][data-v="shoulders"]');
  await page.click('#trainRoot [data-act="fatigue"][data-v="2"]');
  await page.locator('#trainRoot .lv-ex').first().locator('tr[data-si]').nth(1).locator('[data-f="weight"]').fill('41');
  await page.waitForTimeout(900);
  check('開始前に重量を編集でき、メニューに保存される', (await ls(page, K.settings)).workoutCoach.plans['shioda:shoulders'].exercises[0].sets[1].weight === 41);
  const ts = Date.now(); await page.evaluate(() => { const b = document.querySelector('#trainRoot [data-act="start"]'); b.click(); b.click(); }); // 連打
  await page.locator('.lv-live-head').waitFor(); timings.startMs = Date.now() - ts;
  let s = await activeSession(page);
  check('開始ボタン連打でもセッションは1件', !!s && (await page.locator('.lv-live-head').count()) === 1);
  check('開始時に日付・開始時刻・店舗・部位・予定・IDを保存', s.date === TODAY && s.startedAt && s.store === 'shioda' && s.part === 'shoulders' && s.id && s.exercises.length > 0 && s.fatigue === 2);
  check('開始前に編集した重量が予定値として引き継がれる', s.exercises[0].sets[1].plannedWeight === 41);
  check('開始後も同じ画面（ホームのまま）で完了チェックが有効', await page.locator('#home.active #trainRoot .lv-live-head').count() === 1 && !(await page.locator('#trainRoot .lv-check').first().isDisabled()));
  const firstEx = page.locator('.lv-ex').first();
  check('全種目をセット単位（区分・重量・回数・完了）で表示', (await firstEx.locator('tr[data-si]').count()) === 4 && /準備1/.test(await firstEx.innerText()) && /本1/.test(await firstEx.innerText()));
  // 入力：重量（小数）・回数・チェック・解除
  const row = i => firstEx.locator('tr[data-si]').nth(i);
  await row(1).locator('[data-f="weight"]').fill('42.5'); await row(1).locator('[data-f="reps"]').fill('11');
  await page.evaluate(() => { window.__renders = 0; const rt = document.getElementById('trainRoot'); new MutationObserver(m => { window.__renders += m.filter(x => x.target === rt).length; }).observe(rt, { childList: true }); window.scrollTo({ top: 300, behavior: 'instant' }); });
  await page.waitForTimeout(300);
  const y0 = await page.evaluate(() => scrollY);
  const tc = Date.now(); await row(1).locator('[data-act="done"]').evaluate(b => b.click()); timings.checkMs = Date.now() - tc; // 自動スクロールなしでタップ
  s = await activeSession(page);
  check('小数重量・回数・完了チェックを即時保存（予定値は保持）', s.exercises[0].sets[1].weight === 42.5 && s.exercises[0].sets[1].reps === 11 && s.exercises[0].sets[1].done && s.exercises[0].sets[1].plannedWeight === 41, JSON.stringify(s.exercises[0].sets[1]));
  await page.waitForTimeout(300); const y1 = await page.evaluate(() => scrollY);
  check('チェックしても画面位置が変わらず、画面全体を作り直さない', Math.abs(y1 - y0) < 5 && (await page.evaluate(() => window.__renders)) === 0, `${y0}→${y1}`);
  check('セット完了でレストタイマーが自動開始（塩田店の主力135秒）', /休憩 2:1\d/.test(await page.locator('#lvRest').innerText()));
  await page.click('[data-act="restplus"]'); check('タイマー延長（+30秒）', /休憩 2:4\d/.test(await page.locator('#lvRest').innerText()));
  await page.click('[data-act="restskip"]');
  await row(1).locator('[data-act="done"]').click(); s = await activeSession(page);
  check('チェック解除ができ、解除後も値は残る', !s.exercises[0].sets[1].done && s.exercises[0].sets[1].weight === 42.5);
  await row(1).locator('[data-act="done"]').click();
  await row(1).locator('[data-f="weight"]').fill('45'); s = await activeSession(page);
  check('チェック後も重量を修正できる', s.exercises[0].sets[1].weight === 45 && s.exercises[0].sets[1].done);
  // セット追加・種目追加・変更・順序
  await page.click('#trainRoot [data-act="editmode"]');
  await page.locator('.lv-ex').first().locator('[data-act="addmain"]').click(); s = await activeSession(page);
  check('セット追加', s.exercises[0].sets.length === 5);
  await page.locator('#lvAddName').fill('ケーブルロー片手'); await page.click('#trainRoot [data-act="addex"]'); s = await activeSession(page);
  check('一覧にない種目も追加', s.exercises[s.exercises.length - 1].name === 'ケーブルロー片手');
  const second = s.exercises[1].name;
  await page.locator('.lv-ex').nth(1).locator('[data-act="up"]').click(); s = await activeSession(page);
  check('種目順を変更', s.exercises[0].name === second);
  page._promptAnswer = 'リアデルトフライ'; await page.locator('.lv-ex').last().locator('[data-act="rename"]').click(); s = await activeSession(page);
  check('種目を変更', s.exercises[s.exercises.length - 1].name === 'リアデルトフライ');
  await page.click('#trainRoot [data-act="editmode"]');
  // 他画面への移動・再読み込み・強制終了後の保持
  await tab(page, '履歴'); await tab(page, '筋トレ');
  check('別画面へ移動しても保持（筋トレタブでも同じ画面）', (await page.locator('#train.active .lv-ex').count()) === s.exercises.length);
  await page.reload(); await ready(page); await page.locator('.lv-live-head').waitFor();
  check('再読み込みで実施中の画面に戻り入力を復元', (await page.locator('.lv-ex tr.done').count()) >= 1);
  const cpage = await context.newPage(); await page.close();
  await cpage.goto(BASE); await ready(cpage); await cpage.locator('.lv-live-head').waitFor({ timeout: 10000 });
  check('アプリ再起動（別タブで開き直し）でも復元', (await cpage.locator('.lv-ex tr.done').count()) >= 1);
  const p2 = cpage;
  // AIコーチ：ケーブルが空いてない → 変更案 → 承認で残りだけ並べ替え
  await tab(p2, 'AIコーチ'); await p2.waitForTimeout(300);
  await p2.click('[data-act="quick"][data-v="ケーブルが空いてない"]');
  await p2.locator('[data-act="applyprop"]').waitFor({ timeout: 8000 });
  const before = (await ls(p2, K.active)).exercises.map(e => e.name);
  check('相談だけではメニューを変えない（承認待ち）', JSON.stringify(before) === JSON.stringify((await ls(p2, K.active)).exercises.map(e => e.name)));
  await p2.click('[data-act="applyprop"]');
  const after = (await ls(p2, K.active));
  check('承認後、完了済みを保持したまま残りの順番を変更', after.exercises[0].sets.some(x => x.done) && after.exercises[after.exercises.length - 1].name.match(/ケーブル|フェイスプル|リアデルトフライ/), after.exercises.map(e => e.name).join('→'));
  await p2.click('[data-act="quick"][data-v="これよりインクラインの方が効く"]'); await p2.waitForTimeout(800);
  const ratings = (await ls(p2, K.settings)).workoutCoach.ratings;
  check('種目評価（インクラインの方が効く）を保存', ratings.some(r => r.exercise === 'ベンチインクライン・ケーブルフライ' && r.value === 'good'));
  // オフライン入力 → 終了（未完了あり）→ 二重終了防止
  await tab(p2, '筋トレ');
  await context.setOffline(true); await p2.evaluate(() => window.dispatchEvent(new Event('offline')));
  const ex2 = p2.locator('.lv-ex').nth(1); await ex2.locator('tr[data-si]').first().locator('[data-act="done"]').click();
  check('オフラインでも入力でき、未同期を表示', (await ls(p2, K.active)).exercises[1].sets[0].done && /未同期|同期待ち/.test(await p2.locator('#lvSaved').innerText()), await p2.locator('#lvSaved').innerText());
  await p2.click('[data-act="finish"]');
  check('未完了セットがあると確認を表示', /未完了のセットが\d+セット/.test(await p2.locator('#lvFinish').innerText()));
  await p2.click('[data-act="ffatigue"][data-v="1"]');
  await p2.locator('[data-act="save"]').dblclick();
  await p2.locator('.lv-stats').waitFor();
  recs = await ls(p2, K.records);
  const todays = recs.find(r => r.date === TODAY), mine = (todays.workoutSessions || []).filter(x => x.part === 'shoulders' && x.store === 'shioda');
  check('終了の連打でも重複登録しない', mine.length === 1);
  check('終了直後に結果とコピーが見える',await p2.evaluate(()=>{const el=document.querySelector('[data-act="report"]');return scrollY<5 && el.getBoundingClientRect().bottom<=document.querySelector('#trainRoot .lv-bar').getBoundingClientRect().top;}));
  const sm = mine[0].summary;
  check('終了後の集計（未完了は含めない・準備/本・総レップ）をプログラムで計算', sm.totalSets === mine[0].exercises.reduce((a, e) => a + e.sets.filter(x => x.done).length, 0) && sm.warmupSets + sm.mainSets === sm.totalSets && sm.incompleteSets > 0, JSON.stringify(sm).slice(0, 120));
  check('推定消費kcalを推定値として表示（式つき）', /推定活動消費：約\d+kcal/.test(await p2.locator('#trainRoot').innerText()) && /METsは実測値ではありません/.test(await p2.locator('#trainRoot').innerHTML()));
  const cmpText = await p2.locator('.lv-cmp').allInnerTexts();
  check('前回比較を表示（前回・予定・今回、「低下」表記なし）', cmpText.length >= 1 && cmpText.every(t => /前回/.test(t) && /今回/.test(t)) && cmpText.some(t => /予定/.test(t)) && !cmpText.some(t => /低下/.test(t)), cmpText.slice(0, 2).join(' / ').slice(0, 160));
  check('比較カードが画面幅に収まる（横スクロールなし）', await p2.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await p2.screenshot({ path: join(OUT, 'v23-result.png') });
  await context.setOffline(false); await p2.evaluate(() => window.dispatchEvent(new Event('online'))); await p2.waitForTimeout(2500);
  check('再接続後にクラウドへ同期', !!cloud.diet_records.get(`${USER.id}|${TODAY}`) && cloud.diet_records.get(`${USER.id}|${TODAY}`).record.workoutSessions.some(x => x.part === 'shoulders'));
  // 次回メニューの事前生成と即時表示
  const plans = (await ls(p2, K.settings)).workoutCoach.plans;
  check('次回メニューを事前生成（次の部位×両店舗＋今回部位×両店舗）', ['honten:legs', 'shioda:legs', 'honten:shoulders', 'shioda:shoulders'].every(k => plans[k]), Object.keys(plans).join(','));
  const todayMD = `${+TODAY.slice(5, 7)}/${+TODAY.slice(8)}`.replace(/^(\d+)\/(\d+)$/, (m, a, b) => `${String(a).padStart(2, '0')}/${String(b).padStart(2, '0')}`);
  const nextSh = plans['shioda:shoulders'];
  check('次回メニュー（塩田店・肩）は今日の実績を基準にし、今日やらなかった種目は以前の実績を使う', nextSh.exercises.some(e => e.reason.includes(`基準：${todayMD}`)) && nextSh.exercises.filter(e => e.name === 'DBサイドレイズ' || e.name === 'フェイスプル').every(e => /基準：1[12]\/\d\d/.test(e.reason)), nextSh.exercises.map(e => e.name + ':' + e.reason.slice(0, 16)).join(' / '));
  await tab(p2, '履歴');
  const histNow = await p2.locator('#historyRoot').innerText();
  check('履歴に今日の記録が保存・表示される', histNow.replace(/\s+/g, ' ').includes(`${+TODAY.slice(5, 7)}月${+TODAY.slice(8)}日 塩田店・肩`), histNow.replace(/\s+/g, ' ').slice(0, 160));
  await tab(p2, 'ホーム');
  await p2.click('[data-act="tohome"]').catch(() => {});
  const t3 = Date.now(); await p2.reload(); await ready(p2); await p2.locator('#trainRoot .lv-ex, #trainRoot [data-act="part"]').first().waitFor(); timings.preparedMenuMs = Date.now() - t3;
  await p2.click('#trainRoot [data-act="part"][data-v="legs"]');
  check('次回起動後、脚を選ぶと事前生成した保存済みメニューを即時表示', /今日は脚トレ/.test(await p2.locator('#trainHomeCard').innerText()) && (await p2.evaluate(() => WorkoutUI._ui.plan.engineVersion === WorkoutEngine.ENGINE_VERSION)), `${timings.preparedMenuMs}ms`);
  await context.close();
}
{
  // AI学習：予定50kg→実績60kgで終了 → 次回は60kgを参照
  const user = { id: 'e2e-learn', email: 'l@example.test' };
  cloud.diet_profiles.set(user.id, { user_id: user.id, settings: { displayName: 'L', startWeight: 90, updatedAt: '2026-11-01T00:00:00.000Z' }, updated_at: '2026-11-01T00:00:00.000Z' });
  const d = new Date(Date.parse(TODAY) - 7 * 86400e3).toISOString().slice(0, 10);
  const prev = { date: d, updatedAt: `${d}T12:00:00.000Z`, workoutSessions: [{ id: 'learn0', status: 'finished', store: 'honten', part: 'chest', startedAt: `${d}T09:00:00Z`, finishedAt: `${d}T10:00:00Z`, exercises: [{ name: 'チェストプレス', sets: [{ type: 'main', weight: 50, reps: 10, done: true }, { type: 'main', weight: 50, reps: 10, done: true }] }] }] };
  cloud.diet_records.set(`${user.id}|${d}`, { user_id: user.id, record_date: d, record: prev, updated_at: prev.updatedAt });
  ai.mode = 'error';
  const { context, page } = await newDevice({ user });
  await page.goto(BASE); await ready(page, user.id);
  await page.click('#trainRoot [data-act="store"][data-v="honten"]'); await page.click('#trainRoot [data-act="part"][data-v="chest"]');
  await page.click('#trainRoot [data-act="start"]'); await page.locator('.lv-live-head').waitFor();
  const cp = page.locator('.lv-ex', { hasText: 'チェストプレス' });
  check('AI失敗時も前回実績のメニューで開始できる', (await cp.count()) === 1);
  const rows = cp.locator('tr[data-si]');
  for (let i = 0; i < 2; i++) { await rows.nth(i).locator('[data-f="weight"]').fill('60'); await rows.nth(i).locator('[data-act="done"]').click(); }
  await page.click('[data-act="finish"]'); await page.click('[data-act="save"]'); await page.locator('.lv-stats').waitFor();
  await page.evaluate(() => { WorkoutUI._ui.part = 'chest'; WorkoutUI._ui.store = 'honten'; WorkoutUI._ui.plan = null; });
  const next = await page.evaluate(() => { const p = WorkoutEngine.planSession({ store: 'honten', part: 'chest', records: recs(), today: today() }); return p.exercises.find(e => e.name === 'チェストプレス').sets.map(s => s.weight); });
  check('次回メニューは予定50kgではなく実績60kgを参照', next.every(w => w === 60), next.join(','));
  ai.mode = 'ok';
  await context.close();
}
{
  // AIの状態表示・勝手に置き換えない・作り直しボタン（報告：更新中か分からない／店舗を変えても出ない）
  ai.mode = 'ok'; ai.delay = 2500;
  const { context, page } = await newDevice();
  await page.goto(BASE); await ready(page);
  await page.click('#trainRoot [data-act="store"][data-v="honten"]'); // 前のテストの最終店舗に左右されないよう本店から始める
  await page.click('#trainRoot [data-act="part"][data-v="chest"]');
  const bar = page.locator('#trainRoot .lv-bar [data-lv-status]');
  await page.waitForFunction(() => /作成中/.test(document.querySelector('#trainRoot .lv-bar [data-lv-status]').textContent), null, { timeout: 5000 }).catch(() => {});
  const loadingText = await bar.innerText();
  check('AI作成中は画面下（開始ボタンの上）に「作成中・経過秒・目安」を常に表示', /作成中… \d+秒（目安 約\d+秒/.test(loadingText) && await bar.isVisible(), loadingText);
  await page.waitForFunction(() => WorkoutUI._ui.plan && WorkoutUI._ui.plan.source === 'ai', null, { timeout: 8000 }).catch(() => {});
  const doneText = await bar.innerText();
  check('AI完成後は「AIコーチ作成：日時」と「AIで作り直す」ボタンを表示', /AIコーチ作成：\d+\/\d+ \d+:\d+/.test(doneText) && (await page.locator('#trainRoot .lv-bar [data-act="airedo"]').count()) === 1, doneText);
  // 店舗を変える→仮メニューを編集→AIが完成しても勝手に置き換えない（AI作成中に編集する）
  let releasePlan; ai.hold = new Promise(resolve => { releasePlan = resolve; }); ai.delay = 100;
  // 前提をそろえる：塩田店・胸の保存済みメニューを消してから切り替える（端末と仮想クラウドの両方）
  { const prof = cloud.diet_profiles.get(USER.id); if (prof && prof.settings.workoutCoach && prof.settings.workoutCoach.plans) delete prof.settings.workoutCoach.plans['shioda:chest']; }
  await page.evaluate(() => { const k = 'shinDiet:e2e-owner:settings'; const s = JSON.parse(localStorage.getItem(k) || '{}'); if (s.workoutCoach && s.workoutCoach.plans) delete s.workoutCoach.plans['shioda:chest']; localStorage.setItem(k, JSON.stringify(s)); });
  await page.click('#trainRoot [data-act="store"][data-v="shioda"]');
  {
    const cards = await page.locator('#trainRoot .lv-ex').allInnerTexts(), cp = cards.find(t => /チェストプレス/.test(t) && !/インクライン/.test(t.split('\n')[0])) || '';
    check('この店舗の記録がない種目でも「未実施」と断定せず、他店舗の実績を参考表示', !cards.some(t => /未実施/.test(t)) && (!cp || /アプリにこの店舗の記録なし|前回：/.test(cp)) && !(/参考：|プロンプトの記載/.test(cp) && /記録はまだありません/.test(cp)) && (!cp || /参考：本店|前回実績（塩田店）：\d/.test(cp)), cp.split('\n').slice(0, 3).join(' | '));
  }
  check('店舗を変えると、その店舗のメニューに切り替わる', await page.evaluate(() => WorkoutUI._ui.plan.store === 'shioda') && /塩田店・胸/.test(await page.locator('#lvPlanSummary').innerText()));
  await page.waitForFunction(() => ['queued', 'loading'].includes((WorkoutUI._ui.aiState['shioda:chest:base'] || {}).state), null, { timeout: 3000 }).catch(() => {});
  const atSwitch = await page.evaluate(() => ({ src: WorkoutUI._ui.plan.source, st: (WorkoutUI._ui.aiState['shioda:chest:base'] || {}).state || '' }));
  const w = page.locator('#trainRoot .lv-ex').first().locator('tr[data-si]').last().locator('[data-f="weight"]');
  await w.fill('77'); await w.dispatchEvent('change'); releasePlan(); ai.hold = null;
  await page.waitForFunction(() => Object.keys(WorkoutUI._ui.aiPending).length > 0 || (WorkoutUI._ui.aiState['shioda:chest:base'] || {}).state === 'done', null, { timeout: 12000 }).catch(() => {});
  const kept = await page.evaluate(() => ({ src: WorkoutUI._ui.plan.source, edited: !!WorkoutUI._ui.plan.edited, pending: Object.keys(WorkoutUI._ui.aiPending) }));
  const pendText = await bar.innerText();
  check('編集したメニューはAIが完成しても勝手に置き換えず、「切り替える／今のまま」を選べる', kept.edited && kept.src === 'local' && kept.pending.includes('shioda:chest') && /新しいメニューができました/.test(pendText), JSON.stringify({ atSwitch, ...kept }));
  ai.delay = 2500;
  await page.click('#trainRoot .lv-bar [data-act="aiswitch"]');
  check('「AIのメニューに切り替える」で切り替わる', await page.evaluate(() => WorkoutUI._ui.plan.source === 'ai' && !WorkoutUI._ui.plan.edited));
  // 作り直し：押すと作成中になり、完成したら置き換わる
  const before = await page.evaluate(() => WorkoutUI._ui.plan.createdAt);
  await page.click('#trainRoot .lv-bar [data-act="airedo"]');
  const redoText = await bar.innerText();
  await page.waitForFunction(b => WorkoutUI._ui.plan.source === 'ai' && WorkoutUI._ui.plan.createdAt !== b, before, { timeout: 9000 }).catch(() => {});
  check('「AIで作り直す」で作成中を表示し、完成したら新しいメニューに更新', /作成中/.test(redoText) && await page.evaluate(b => WorkoutUI._ui.plan.createdAt !== b, before), redoText.slice(0, 60));
  await page.screenshot({ path: join(OUT, 'v23-ai-status.png') });
  // 報告の再現：75分を選んでもAIが短いメニュー（3種目）を返す → 予定時間に合わせて種目を追加する
  ai.mode = 'short'; ai.delay = 300;
  await page.click('#trainRoot [data-act="minutes"][data-v="75"]');
  await page.click('#trainRoot .lv-bar [data-act="airedo"]');
  await page.waitForFunction(() => WorkoutUI._ui.plan.source === 'ai' && (WorkoutUI._ui.plan.fixes || []).some(f => /予定75分/.test(f)), null, { timeout: 8000 }).catch(() => {});
  const fitted = await page.evaluate(() => ({ n: WorkoutUI._ui.plan.exercises.length, est: WorkoutEngine.planStats(WorkoutUI._ui.plan).est, src: WorkoutUI._ui.plan.source, fix: (WorkoutUI._ui.plan.fixes || []).join(' ') }));
  check('AIが短いメニュー（3種目）を返しても、前回の構成の種目を戻す（セットの水増しなし）', fitted.src === 'ai' && fitted.n >= 5 && /前回の構成の種目のためメニューに戻しました/.test(fitted.fix), JSON.stringify(fitted).slice(0, 200));
  check('破損したAI種目を除外し補足を表示', fitted.fix.includes('特定できない') && !(await page.locator('.lv-ex-title').allTextContents()).some(t => /「6|123/.test(t)));
  check('上の集計も75分のメニューを表示', /／予定75分/.test(await page.locator('#lvPlanSummary').innerText()) && new RegExp(`見積もり約${fitted.est}分`).test(await page.locator('#lvPlanSummary').innerText()), await page.locator('#lvPlanSummary').innerText());
  ai.mode = 'ok';
  ai.delay = 300;
  await context.close();
}
{
  // プレートの刻み（12/10）：AIの細かい刻み・関係ない評価を保存しない、考え中の表示、設定、誤って保存された好みの除去
  const { context, page } = await newDevice();
  await page.goto(BASE); await ready(page);
  await page.evaluate(() => { const k = 'shinDiet:e2e-owner:settings'; const s = JSON.parse(localStorage.getItem(k) || '{}'); s.workoutCoach = s.workoutCoach || {}; s.workoutCoach.prefs = { ...(s.workoutCoach.prefs || {}), notes: ['プレートを使う種目は5kg刻みを避け、2.5kg刻みを優先する', '朝は有酸素'] }; s.updatedAt = new Date().toISOString(); localStorage.setItem(k, JSON.stringify(s)); WorkoutUI.onDataChanged(); });
  const notesAfter = await page.evaluate(() => JSON.parse(localStorage.getItem('shinDiet:e2e-owner:settings')).workoutCoach);
  check('AIが誤って保存した「2.5kg刻みを優先」を外す（他の好みは残し、外した内容は記録）', !notesAfter.prefs.notes.some(n => /2\.5kg刻み/.test(n)) && notesAfter.prefs.notes.includes('朝は有酸素') && notesAfter.removedNotes.some(r => /2\.5kg刻み/.test(r.text)), JSON.stringify(notesAfter.prefs.notes));
  await page.click('#trainRoot [data-act="store"][data-v="shioda"]'); await page.click('#trainRoot [data-act="part"][data-v="legs"]'); await page.locator('#trainRoot .lv-ex').first().waitFor();
  await tab(page, 'AIコーチ');
  ai.delay = 1500;
  const ratingsBefore = await page.evaluate(() => (JSON.parse(localStorage.getItem('shinDiet:e2e-owner:settings')).workoutCoach.ratings || []).length);
  await page.locator('#lvChatInput').fill('プレートを使う種目で5kg刻みはやめてくれ！レッグプレスのこと'); await page.click('[data-act="send"]');
  await page.waitForTimeout(500);
  const thinking = await page.locator('#lvThinking').innerText().catch(() => '');
  check('送信するとすぐ「AIコーチが考えています…○秒（受け取りました：…）」を表示', /AIコーチが考えています… \d+秒（受け取りました：「プレートを使う種目で/.test(thinking), thinking.slice(0, 60));
  await page.waitForFunction(() => !document.getElementById('lvThinking'), null, { timeout: 8000 }).catch(() => {});
  const log = await page.locator('#lvChatLog').innerText();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('shinDiet:e2e-owner:settings')).workoutCoach);
  const prop = await page.locator('.lv-proposal').innerText().catch(() => '');
  check('発言に出ていない種目（レッグカール）の評価と「2.5kg刻み」の好みは保存しない', !(saved.ratings || []).some(r => r.exercise === 'レッグカール' && r.aspect === 'effect' && r.value === 'good' && !r.note) && !((saved.prefs || {}).notes || []).some(n => /2\.5kg刻み/.test(n)) && /重量の刻みは設定で決めています。今の設定：プレート式・バーベルは10kg刻み/.test(log), log.split('\n').slice(-3).join(' ').slice(0, 160));
  check('AIの変更案のレッグプレス172.5kgはプレートの刻み（10kg）に合わせて170kg', /レッグプレス：[^\n]*170×12/.test(prop) && !/172\.5/.test(prop), prop.replace(/\s+/g, ' ').slice(0, 120));
  ai.delay = 300;
  await tab(page, '設定');
  const sel = page.locator('[data-pf="plateStep"]');
  check('設定に「プレート式・バーベルの重量の刻み」（初期10kg）', (await sel.count()) === 1 && (await sel.inputValue()) === '10');
  await context.close();
}
{
  // 自己ベスト・推定1RM・フォーム動画、自己ベスト更新の通知と結果画面・履歴の一覧
  const { context, page } = await newDevice();
  await page.goto(BASE); await ready(page);
  await page.click('#trainRoot [data-act="store"][data-v="honten"]'); await page.click('#trainRoot [data-act="part"][data-v="chest"]'); await page.locator('#trainRoot .lv-ex').first().waitFor();
  await page.locator('.training-notes').evaluateAll(nodes=>nodes.forEach(n=>n.open=true));
  await page.waitForFunction(() => /自己ベスト \d/.test(document.querySelector('#trainRoot').innerText), null, { timeout: 10000 }).catch(() => {});
  const cp = page.locator('#trainRoot .lv-ex', { hasText: 'チェストプレス' }).filter({ hasNotText: 'インクライン' }).first();
  const bestLine = await cp.locator('.lv-best').innerText();
  const href = await cp.locator('.lv-best a').getAttribute('href');
  check('各種目に自己ベスト・推定1RM・フォーム動画のリンクを表示', /自己ベスト 89×10（11月24日）｜推定1RM \d+(\.5)?kg/.test(bestLine) && /^https:\/\/www\.youtube\.com\/results\?search_query=/.test(href) && /チェストプレス/.test(decodeURIComponent(href)), bestLine);
  await page.waitForFunction(() => /研究：Chaves 2020/.test(document.querySelector('#trainRoot').innerText), null, { timeout: 8000 }).catch(() => {});
  const incl = await page.locator('#trainRoot .lv-evd').allInnerTexts().catch(() => []);
  check('種目の欄に研究の根拠を表示（例：インクラインDBプレス 根拠B）', incl.some(t => /📚 根拠B：インクラインは、フラットより胸の上側/.test(t) && /研究：Chaves 2020/.test(t)), incl.slice(0, 2).join(' / ').slice(0, 120));
  await page.click('#trainRoot [data-act="start"]'); await page.locator('.lv-live-head').waitFor();
  const cpl = page.locator('#trainRoot .lv-ex', { hasText: 'チェストプレス' }).filter({ hasNotText: 'インクライン' }).first();
  const mainRow = cpl.locator('tr[data-si]').filter({ hasText: '本1' }).first();
  await mainRow.locator('[data-f="weight"]').fill('100'); await mainRow.locator('[data-f="reps"]').fill('12');
  await mainRow.locator('[data-act="done"]').click();
  const toastText = await page.locator('#lvToast').innerText().catch(() => '');
  check('自己ベストを超えたセットは、その場で「自己ベスト更新」を通知', /自己ベスト更新！ 最高重量 89kg → 100kg/.test(toastText), toastText);
  await page.click('[data-act="finish"]'); await page.click('[data-act="ffatigue"][data-v="2"]'); await page.click('[data-act="save"]');
  await page.locator('.lv-stats').waitFor({ timeout: 6000 }).catch(() => {});
  const result = await page.locator('#trainRoot').innerText();
  check('終了後の結果に「自己ベスト更新」を表示', /🏆 自己ベスト更新/.test(result) && /チェストプレス：最高重量 89kg → 100kg/.test(result), (result.match(/🏆[^\n]*\n[^\n]*/) || [''])[0]);
  await tab(page, '履歴');
  const hist = await page.locator('#historyRoot').innerText();
  const rv = await page.locator('#historyRoot').innerText();
  await page.waitForFunction(() => /研究：Chaves 2020/.test(document.getElementById('historyRoot').innerText), null, { timeout: 8000 }).catch(() => {});
  const evTxt = await page.locator('.lv-card', { hasText: '種目の根拠（研究）' }).innerText();
  check('履歴に種目の根拠（研究）：根拠A/B/比較で劣る・研究へのリンク・研究のない種目には付けない', /オーバーヘッドエクステンション（腕）\s*根拠A/.test(evTxt) && /ケーブルプレスダウン（腕）\s*比較で劣る/.test(evTxt) && /研究：Maeo 2023/.test(evTxt) && /研究：Andersen 2014/.test(evTxt) && /研究：Larsen 2025/.test(evTxt) && !/ニュートラルグリッププルダウン/.test(evTxt), evTxt.split('\n').slice(1, 4).join(' | '));
  check('振り返り：直近30日の自己ベスト・推定1RMの推移・部位別の週間セット数（積み上げ棒と凡例）', /直近30日の自己ベスト更新/.test(rv) && /🏆 チェストプレス/.test(rv) && /種目ごとの推定1RMの推移/.test(rv) && /部位別の週間セット数（本セット・8週）/.test(rv) && (await page.locator('#historyRoot svg.lv-spark').count()) >= 1 && /週平均/.test(rv), (rv.match(/🏆 チェストプレス[^\n]*/) || [''])[0]);
  await page.locator('.lv-card', { hasText: '直近30日の自己ベスト更新' }).screenshot({ path: join(OUT, 'v25-review-pr.png') }).catch(() => {}); // 目視確認用の画像。画面の再描画と重なっても止めない
  await page.locator('.lv-card', { hasText: '種目ごとの推定1RMの推移' }).screenshot({ path: join(OUT, 'v25-review-trend.png') }).catch(() => {}); // 目視確認用の画像。画面の再描画と重なっても止めない
  await page.locator('.lv-card', { hasText: '部位別の週間セット数（本セット・8週）' }).screenshot({ path: join(OUT, 'v25-review-weekly.png') }).catch(() => {}); // 目視確認用の画像。画面の再描画と重なっても止めない
  const mapCard = page.locator('.lv-card', { hasText: '部位別の刺激（直近4週の週平均セット数）' });
  check('筋肉マップ（前・後ろ、直近4週の週平均セット数で塗り分け・凡例と数値）', (await mapCard.locator('svg.lv-map').count()) === 1 && (await mapCard.locator('svg.lv-map title').count()) >= 10 && /胸 \d/.test(await mapCard.innerText()) && /10以上/.test(await mapCard.innerText()));
  await mapCard.screenshot({ path: join(OUT, 'v25-muscle-map.png') }).catch(() => {}); // 目視確認用の画像。画面の再描画と重なっても止めない
  check('履歴に自己ベスト・推定1RMの一覧（今日の更新を反映）', /自己ベスト・推定1RM/.test(hist) && /チェストプレス（本店・胸）/.test(hist) && /最高 100×12/.test(hist), (hist.match(/チェストプレス（本店[^\n]*\n[^\n]*/) || [''])[0]);
  await context.close();
}
{
  // ダークモードで入力中の文字が見える／声で伝える（録音→文字→送信）
  const context = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block', locale: 'ja-JP', timezoneId: 'Asia/Tokyo', colorScheme: 'dark' });
  await routeAll(context);
  await context.addInitScript(([u, key]) => { if (!sessionStorage.getItem('e2eInit')) { sessionStorage.setItem('e2eInit', '1'); localStorage.setItem('e2eAuthUser', JSON.stringify(u)); localStorage.setItem(key, JSON.stringify({ version: '1', acceptedAt: new Date().toISOString() })); }
    // マイクと録音の代わり（実機のマイクは使えないため）
    navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [{ stop() {} }] });
    window.MediaRecorder = class { constructor() { this.mimeType = 'audio/mp4'; } static isTypeSupported(t) { return t === 'audio/mp4'; } start() { setTimeout(() => this.ondataavailable && this.ondataavailable({ data: new Blob([new Uint8Array(4000)], { type: 'audio/mp4' }) }), 50); } stop() { setTimeout(() => this.onstop && this.onstop(), 20); } };
  }, [USER, `shinDiet:${USER.id}:aiconsent`]);
  const page = await context.newPage();
  page.on('pageerror', e => check('JSエラーが発生しない', false, e.message));
  await page.goto(BASE); await ready(page);
  await tab(page, 'AIコーチ');
  await page.locator('#lvChatInput').click(); await page.locator('#lvChatInput').fill('ひっぷ');
  const col = await page.evaluate(() => { const el = document.getElementById('lvChatInput'), cs = getComputedStyle(el); const rgb = v => (v.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number); const L = c => { const [r, g, b] = rgb(c).map(x => { x /= 255; return x <= .03928 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
    const fg = cs.webkitTextFillColor && cs.webkitTextFillColor !== 'currentcolor' ? cs.webkitTextFillColor : cs.color, a = L(fg), b = L(cs.backgroundColor); return { fg, bg: cs.backgroundColor, ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) }; });
  check('ダークモードで入力中の文字がはっきり見える（コントラスト4.5以上）', col.ratio >= 4.5, JSON.stringify(col));
  await page.locator('#lvChatInput').fill('');
  const before = ai.calls.length;
  await page.click('[data-act="voice"]'); await page.waitForTimeout(300); await page.click('[data-act="voice"]');
  await page.waitForFunction(() => /聞き取った内容/.test((document.getElementById('lvVoiceState') || {}).textContent || ''), null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(800);
  const kinds = ai.calls.slice(before).map(c => c.kind);
  check('「声で伝える」で録音→文字にして、そのままAIコーチへ送信', kinds.includes('voice_transcribe') && kinds.includes('workout_chat') && /レッグエクステンションを多めにしたい/.test(await page.locator('#aicoach').innerText()), kinds.join(','));
  await context.close();
}
{
  // コーチからの提案（研究の根拠がある、まだやっていない種目）と、設定の保存で記録が消えないこと
  const { context, page } = await newDevice();
  await page.goto(BASE); await ready(page);
  await page.evaluate(() => { const k = 'shinDiet:e2e-owner:records'; const r = JSON.parse(localStorage.getItem(k) || '[]');
    ['2026-11-01', '2026-11-08'].forEach(d => r.push({ date: d, updatedAt: new Date().toISOString(), workoutSessions: [{ id: 'arm-' + d, status: 'finished', store: 'shioda', part: 'arms', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:00:00Z', exercises: [{ name: 'ケーブルプレスダウン', sets: [{ type: 'main', weight: 40, reps: 12, done: true }] }, { name: 'EZバーカール', sets: [{ type: 'main', weight: 30, reps: 10, done: true }] }] }] }));
    localStorage.setItem(k, JSON.stringify(r));
    const sk = 'shinDiet:e2e-owner:settings', st = JSON.parse(localStorage.getItem(sk) || '{}'); st.workoutCoach = { ...(st.workoutCoach || {}), removedNotes: [{ text: '保持テスト', removedAt: '2026-12-01T00:00:00Z' }] }; localStorage.setItem(sk, JSON.stringify(st)); });
  await page.click('#trainRoot [data-act="store"][data-v="shioda"]'); await page.click('#trainRoot [data-act="part"][data-v="arms"]'); await page.locator('#trainRoot .lv-ex').first().waitFor();
  const kept = await page.evaluate(() => (JSON.parse(localStorage.getItem('shinDiet:e2e-owner:settings')).workoutCoach.removedNotes || []).some(r => r.text === '保持テスト'));
  check('設定を保存しても、整形対象外の記録（外した好みなど）が消えない', kept);
  const sgCard = page.locator('#trainRoot .lv-suggest');
  const sgText = (await sgCard.count()) ? await sgCard.innerText() : '';
  check('コーチからの提案：研究の根拠がある未実施の種目（オーバーヘッドエクステンション 根拠A・プレスダウンとの入れ替え）', /コーチからの提案（新しい刺激）/.test(sgText) && /オーバーヘッドエクステンション\s*根拠A/.test(sgText) && /「ケーブルプレスダウン」と入れ替える/.test(sgText) && /約1\.4倍/.test(sgText), sgText.replace(/\s+/g, ' ').slice(0, 140));
  await sgCard.locator('[data-act="sgadd"][data-v="オーバーヘッドエクステンション"]').first().click(); await page.waitForTimeout(400);
  const names = await page.evaluate(() => WorkoutUI._ui.plan.exercises.map(e => e.name));
  await page.reload(); await ready(page);
  const names2 = await page.locator('#trainRoot .lv-ex-title').allInnerTexts();
  check('提案の「入れ替える」で入れ替わり、再読み込み後も維持', names.includes('オーバーヘッドエクステンション') && !names.includes('ケーブルプレスダウン') && names2.some(t => t.includes('オーバーヘッドエクステンション')) && !names2.some(t => t.includes('ケーブルプレスダウン')), names.join('/'));
  await context.close();
}
{
  // 停滞したら入れ替え候補を出し、押した時だけ入れ替える（再読み込みでも戻らない）
  const { context, page } = await newDevice();
  await page.goto(BASE); await ready(page);
  await page.evaluate(() => { const k = 'shinDiet:e2e-owner:records'; const r = JSON.parse(localStorage.getItem(k) || '[]');
    ['2026-10-01', '2026-10-08', '2026-10-15', '2026-10-22', '2026-10-29'].forEach((d, i) => r.push({ date: d, updatedAt: new Date().toISOString(), workoutSessions: [{ id: 'stall-' + d, status: 'finished', store: 'shioda', part: 'arms', startedAt: d + 'T08:00:00Z', finishedAt: d + 'T09:00:00Z',
      exercises: [{ name: 'EZバーカール', sets: [{ type: 'main', weight: 30, reps: 10, done: true }, { type: 'main', weight: 30, reps: [11, 10, 10, 9, 10][i], done: true }] }] }] }));
    localStorage.setItem(k, JSON.stringify(r)); });
  await page.click('#trainRoot [data-act="store"][data-v="shioda"]'); await page.click('#trainRoot [data-act="part"][data-v="arms"]'); await page.locator('#trainRoot .lv-ex').first().waitFor();
  const ez = page.locator('#trainRoot .lv-ex', { hasText: 'EZバーカール' }).first();
  await ez.locator('.training-notes summary').first().click();
  const stallText = (await ez.locator('.lv-stall').count()) ? await ez.locator('.lv-stall').innerText() : '';
  check('停滞（最近3回更新なし）の種目に、理由と同じ動きの入れ替え候補を表示（自動では入れ替えない）', /停滞：最近3回、推定1RMの更新なし/.test(stallText) && /入れ替える/.test(stallText) && /維持も成果/.test(stallText) && await page.evaluate(() => WorkoutUI._ui.plan.exercises.some(e => e.name === 'EZバーカール')), stallText.replace(/\s+/g, ' ').slice(0, 140));
  const alt = await ez.locator('[data-act="swapex"]').first().getAttribute('data-v');
  await ez.locator('[data-act="swapex"]').first().click(); await page.waitForTimeout(500);
  const afterSwap = await page.evaluate(() => WorkoutUI._ui.plan.exercises.map(e => e.name));
  await page.reload(); await ready(page);
  const afterReload = await page.locator('#trainRoot .lv-ex-title').allInnerTexts();
  check('「入れ替える」で入れ替わり、再読み込み後も元の種目は戻らない', afterSwap.includes(alt) && !afterSwap.includes('EZバーカール') && afterReload.some(t => t.includes(alt)) && !afterReload.some(t => t.includes('EZバーカール')), `${alt} / ${afterReload.length}種目`);
  await context.close();
}
{
  // 報告の再現：前回記録のある自重種目（自重ディップス）を含む腕トレを「保存して終了」できる
  const { context, page } = await newDevice();
  await page.goto(BASE); await ready(page);
  await page.evaluate(() => { const k = 'shinDiet:e2e-owner:records'; const r = JSON.parse(localStorage.getItem(k) || '[]');
    r.push({ date: '2026-11-01', updatedAt: new Date().toISOString(), workoutSessions: [{ id: 'dip-prev', status: 'finished', store: 'shioda', part: 'arms', startedAt: '2026-11-01T08:00:00Z', finishedAt: '2026-11-01T09:00:00Z', exercises: [{ name: '自重ディップス', sets: [{ type: 'main', weight: null, reps: 12, done: true }, { type: 'main', weight: null, reps: 12, done: true }] }] }] });
    localStorage.setItem(k, JSON.stringify(r)); });
  await page.click('#trainRoot [data-act="store"][data-v="shioda"]'); await page.click('#trainRoot [data-act="part"][data-v="arms"]'); await page.locator('#trainRoot .lv-ex').first().waitFor();
  await page.click('#trainRoot [data-act="start"]'); await page.locator('.lv-live-head').waitFor();
  await page.evaluate(() => { const k = 'shinDiet:e2e-owner:workoutactive'; const s = JSON.parse(localStorage.getItem(k));
    s.exercises.push({ id: 'dip', name: '自重ディップス', part: 'arms', equip: 'bodyweight', restSec: 90, reason: '', last: '', isNew: false, sets: [{ id: 'd1', type: 'main', plannedWeight: null, plannedReps: 12, weight: null, reps: 12, done: true }, { id: 'd2', type: 'main', plannedWeight: null, plannedReps: 12, weight: null, reps: 13, done: true }] });
    s.exercises.forEach(e => e.sets.forEach(x => { x.done = true; x.doneAt = new Date().toISOString(); if (x.weight === null && e.equip !== 'bodyweight') x.weight = 20; }));
    localStorage.setItem(k, JSON.stringify(s)); WorkoutUI.render(); });
  await page.click('[data-act="finish"]'); await page.click('[data-act="ffatigue"][data-v="1"]'); await page.click('[data-act="save"]');
  await page.locator('.lv-stats').waitFor({ timeout: 5000 }).catch(() => {});
  const dipRow = (await page.locator('.lv-cmp', { hasText: '自重ディップス' }).allInnerTexts()).join(' ');
  check('前回記録のある自重種目（自重ディップス）を含んでも「保存して終了」で保存できる', (await page.locator('.lv-stats').count()) === 1 && !(await page.evaluate(() => localStorage.getItem('shinDiet:e2e-owner:workoutactive'))) && /更新/.test(dipRow) && /自重で12回 → 13回/.test(dipRow), dipRow.replace(/\s+/g, ' ').slice(0, 120));
  await context.close();
}
{
  // エラー耐性：AI遅延・AI出力不正・クラウド同期失敗・履歴不足
  ai.mode = 'slow';
  const user = { id: 'e2e-new', email: 'n@example.test' };
  const { context, page } = await newDevice({ user });
  await page.goto(BASE); await ready(page, user.id);
  await page.click('#trainRoot [data-act="part"][data-v="back"]');
  const st = Date.now(); await page.click('#trainRoot [data-act="start"]'); await page.locator('.lv-live-head').waitFor({ timeout: 3000 });
  check('AI応答が遅くても待たずに開始（履歴なし）', Date.now() - st < 3000);
  check('履歴不足でも準備/本セットのメニュー', (await page.locator('.lv-ex').count()) >= 3);
  await page.click('[data-act="finish"]'); await page.click('[data-act="discard"]');
  await context.close();
  ai.mode = 'invalid';
  const d2 = await newDevice();
  await d2.page.goto(BASE); await ready(d2.page);
  await d2.page.click('#trainRoot [data-act="part"][data-v="arms"]');
  await d2.page.waitForFunction(() => /AIに接続できませんでした|検証できなかった/.test(document.querySelector('#trainRoot [data-lv-status]').textContent), null, { timeout: 8000 }).catch(() => {});
  const stText = await d2.page.locator('#trainRoot [data-lv-status]').first().innerText();
  check('AI出力が不正でも検証して前回実績のメニューを維持（無期限待機なし）', /検証できなかった/.test(stText) && await d2.page.evaluate(() => WorkoutUI._ui.plan.source === 'local'), stText);
  ai.mode = 'ok'; cloud.fail = true;
  await d2.page.click('#trainRoot [data-act="start"]'); await d2.page.locator('.lv-live-head').waitFor();
  await d2.page.locator('.lv-ex').first().locator('tr[data-si]').first().locator('[data-act="done"]').click();
  await d2.page.evaluate(() => syncNow(true)); await d2.page.waitForTimeout(800);
  check('クラウド同期が失敗しても記録は続けられる', (await ls(d2.page, K.active)).exercises[0].sets[0].done && /同期失敗|同期待ち|再試行/.test(await d2.page.evaluate(() => document.getElementById('cloudState').textContent + document.getElementById('lvSaved').textContent)));
  cloud.fail = false;
  await d2.page.click('[data-act="finish"]'); await d2.page.click('[data-act="discard"]');
  await d2.context.close();
}
{
  // オフライン起動（Service Worker）
  const { context, page } = await newDevice({ sw: true });
  await page.goto(BASE); await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 }).catch(() => {});
  await page.reload(); await ready(page);
  await page.click('#trainRoot [data-act="part"][data-v="back"]');
  await page.click('#trainRoot [data-act="start"]'); await page.locator('.lv-live-head').waitFor();
  await page.locator('.lv-ex').first().locator('tr[data-si]').first().locator('[data-act="done"]').click();
  await context.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.locator('.lv-live-head').waitFor({ timeout: 15000 }).catch(() => {});
  check('オフラインで再起動しても実施中の記録を復元', (await page.locator('.lv-ex tr.done').count()) === 1);
  await page.screenshot({ path: join(OUT, 'v23-offline.png') });
  await context.close();
}

{
  cloud.diet_records.clear(); cloud.diet_profiles.clear(); ai.mode="ok"; seedCloud();
  const {page,context}=await newDevice();
  await page.emulateMedia({colorScheme:'dark'});
  await page.goto(BASE); await ready(page);
  await page.click('[data-act=part][data-v=arms]');
  await page.waitForTimeout(2000);
  await page.click('[data-act=calendar]');
  await page.click('[data-jump="21"]');
  check('4週目の予定を表示',await page.locator('dialog[open] [data-jump="27"]').count()===1);
  await page.screenshot({path:join(OUT,'four-weeks.png'),scale:'css'});
  await page.click('dialog[open] [data-jump="22"]');
  const before=await page.locator('dialog[open] h3').innerText();
  await page.click('dialog[open] [data-off]');
  check('休養日を切替',before!==await page.locator('dialog[open] h3').innerText());
  await page.click('dialog[open] [data-close]');
  await page.click('[data-act=part][data-v=arms]');
  await page.locator('[data-act=guide]').first().click();
  check('動作解説を表示',await page.locator('dialog[open] .nova-guide').count()===1);
  await page.click('dialog[open] [data-close]');
  for(const view of ['stats','map','list']){
    await page.click('[data-act=studio][data-v='+view+']');
    const sheet=page.locator('dialog.studio[open]');
    check(view+'の表示',await sheet.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
    await page.screenshot({path:join(OUT,view+'.png'),scale:'css'});
    if(view==='stats') await page.click('[data-day="0"]');
    if(view==='list'){
      page._promptAnswer='腕テスト';
      await page.click('[data-save]');
      await page.click('dialog[open] [data-index="0"]');
      await page.click('[data-use]');
    }else await page.click('dialog[open] [data-close]');
  }
  await page.click('#trainRoot [data-act=start]');
  await page.locator('[data-act=effort]').first().click({timeout:4000});
  await page.click('[data-rpe="8"]');
  await page.screenshot({path:join(OUT,'effort.png'),scale:'css'});
  await page.click('[data-commit]');
  await page.reload(); await ready(page);
  check('再起動後も強度が残る',(await page.locator('[data-act=effort]').first().innerText()).includes('RPE 8'));
  await context.close();
}

await browser.close(); if (server) server.close();
writeFileSync(join(OUT, 'timings.json'), JSON.stringify(timings, null, 2));
console.log('timings(ms):', JSON.stringify(timings));
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
