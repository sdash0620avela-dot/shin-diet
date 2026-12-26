/* AI Life Navi 筋トレコーチ：画面・保存・AI連携 v23
 * 画面：ホーム（今日のトレーニング）／筋トレ（セット単位の実行）／履歴（検索・分析・グラフ）／AIコーチ（会話・変更提案）／設定（本人の管理条件）
 * 依存：index.html の recs/setRecs/sets/writeSettings/storageKey/cloudClient/cloudUser/MEAL_ANALYSIS_API/fetchWithTimeout/
 *       ensureAiConsent/aiConsentRecord/appNowIso/today/readDraft/draftKey/removeDeletedRecord/syncNow/update/show/openRecordMode
 */
(function () {
  'use strict';
  const E = window.WorkoutEngine, Seed = window.HistorySeed || { CONFIRMED_SESSIONS: [] };
  const $ = id => document.getElementById(id);
  const h = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const readSettings = () => sets();
  const TIMEOUT = { plan: 60000, chat: 60000, review: 45000 };
  const ui = { store: '', part: '', minutes: 0, fatigue: null, pain: '', plan: null, aiState: {}, aiPending: {}, chat: [], proposal: null, finishing: false, saving: false, result: null,
    hist: { store: '', part: '', q: '', period: '90', open: '' }, graphEx: '', queuedKey: '', autoOpened: false, renderedFor: '' };
  let tick = null, mirrorTimer = null;

  /* ---------- 保存領域 ---------- */
  function isOwner(s = readSettings()) { return Math.abs((+s.startWeight || 0) - 127.4) < 0.05 || /慎/.test(String(s.displayName || '')); }
  const c0 = () => coach();
  function coach(s = readSettings()) {
    const c = s.workoutCoach && typeof s.workoutCoach === 'object' ? s.workoutCoach : {};
    const owner = isOwner(s);
    if(Array.isArray(c.savedDiscoveries))for(const row of c.savedDiscoveries)window.ExerciseSearch?.registerWeb(row);
    const profile = c.profile ? E.profileNormalized(c.profile) : owner ? E.profileNormalized(null) : { ...E.profileNormalized(null), age: null, heightCm: null, startWeight: +s.startWeight || null, goalWeight: +s.goalWeight || null, injuries: [], excluded: [], cautions: [] };
    const prefsN = E.prefsNormalized(c.prefs); E.setConfig(prefsN); // プレートの刻みなど、本人の設定を計算に反映
    // 保存済みの項目は全部引き継ぐ（removedNotes・swaps・suggestSkip など、ここで整形しない項目も消さない）
    return { ...c, prefs: prefsN, profile, ratings: Array.isArray(c.ratings) ? c.ratings : owner ? E.DEFAULT_RATINGS.slice() : [], plans: c.plans && typeof c.plans === 'object' ? c.plans : {},
      active: c.active || null, activeClearedAt: c.activeClearedAt || '', lastStore: c.lastStore || '', updatedAt: c.updatedAt || '', imports: Array.isArray(c.imports) ? c.imports : [], brief: String(c.brief || ''), finishedIds: Array.isArray(c.finishedIds) ? c.finishedIds : [], today: c.today || null };
  }
  function writeCoach(mutator) {
    const s = readSettings(), c = coach(s);
    mutator(c);
    c.updatedAt = appNowIso();
    writeSettings({ ...s, workoutCoach: c, updatedAt: appNowIso() });
    return c;
  }
  const activeKey = () => storageKey('WorkoutActive');
  function readActive() {
    let local = null;
    try { local = JSON.parse(localStorage.getItem(activeKey()) || 'null'); } catch (e) { local = null; }
    const c = coach(), cloud = c.active, t = x => Date.parse(x && x.updatedAt || '') || 0;
    if (local && c.activeClearedAt && Date.parse(c.activeClearedAt) >= t(local)) { localStorage.removeItem(activeKey()); local = null; }
    if (local && c.finishedIds.includes(local.id)) { localStorage.removeItem(activeKey()); local = null; }
    const chosen = t(cloud) > t(local) ? cloud : local;
    return chosen && chosen.status === 'active' && !c.finishedIds.includes(chosen.id) ? chosen : null;
  }
  function saveActive(session, mirrorNow = false) {
    session.updatedAt = appNowIso();
    localStorage.setItem(activeKey(), JSON.stringify(session)); // 操作ごとに端末へ即時保存
    clearTimeout(mirrorTimer);
    const mirror = () => writeCoach(c => { c.active = JSON.parse(localStorage.getItem(activeKey()) || 'null'); });
    if (mirrorNow) mirror(); else mirrorTimer = setTimeout(mirror, 4000); // クラウドへは非同期で間引いて同期
    renderSaveState(session);
  }
  function clearActive(finishedId) {
    clearTimeout(mirrorTimer);
    localStorage.removeItem(activeKey());
    writeCoach(c => { c.active = null; c.activeClearedAt = appNowIso(); if (finishedId) c.finishedIds = [...c.finishedIds, finishedId].slice(-200); });
    if (typeof syncNow === 'function' && cloudUser && navigator.onLine !== false) setTimeout(() => syncNow(true), 0);
  }
  function analysis() { const c = coach(); return E.analyze(recs(), today(), { ...c.prefs, imports: c.imports }); }
  const planKey = (store, part) => `${store}:${part}`;

  /* ---------- メニューの準備（保存済み→即時、なければ前回実績から即時作成し、AIは裏で） ---------- */
  function defaults() {
    const c = coach(), a = analysis();
    const store = E.normalizeStore(ui.store || (c.today && c.today.date === today() && c.today.store) || c.lastStore) || 'honten';
    // 部位は本人が選ぶ（今日選んだ部位は日付つきで保存し、日付が変わったら未選択に戻す）
    const t = c.today && c.today.date === today() ? c.today : null;
    const part = E.PARTS[ui.part] ? ui.part : t && E.PARTS[t.part] ? t.part : '';
    const minutes = ui.minutes || c.prefs.defaultMinutes || 60;
    return { c, a, store, part, minutes };
  }
  function validCached(c, a, store, part) {
    const p = c.plans[planKey(store, part)];
    if (!p || (p.onlyDate && p.onlyDate!==today()) || p.refreshRequired || p.version !== 2 || p.engineVersion !== E.ENGINE_VERSION || !Array.isArray(p.exercises) || !p.exercises.length) return null; // 古い版で作ったメニューは使わない
    if (Date.now() - Date.parse(p.createdAt || 0) > 3 * 86400000) return null; // 3日より前に作ったメニューは作り直す
    // 参照した履歴のバージョンが今と違う（その後に筋トレした）メニューは古いので使わない
    if ((p.basedOnSessions !== a.totalSessions && !(p.edited && p.basedOnSessions > a.totalSessions)) || (p.basedOnLastDate || null) !== (a.lastSession ? a.lastSession.date : null)) return null;
    return p;
  }
  function localPlan(d) { return E.planSession({ store: d.store, part: d.part, minutes: d.minutes, analysis: d.a, prefs: d.c.prefs, profile: d.c.profile, ratings: d.c.ratings, today: today(), fatigue: ui.fatigue, pain: ui.pain }); }
  function resolvePlan() {
    const d = defaults();
    ui.store = d.store; ui.part = d.part; ui.minutes = d.minutes;
    const dayInput = (ui.fatigue && ui.fatigue >= 4) || ui.pain.trim();
    const cached = !dayInput && validCached(d.c, d.a, d.store, d.part);
    if (!d.part) { ui.plan = null; ui.planKey = ''; return null; }
    ui.plan = cached ? E.fitPlanToTime(cached, d.minutes, d.a, { prefs: d.c.prefs, profile: d.c.profile, ratings: d.c.ratings }) : localPlan(d); // 時間に合わせて種目を増減（セットの水増しはしない）
    applyChoices(ui.plan,d.a,d.c,ui.pain,ui.fatigue);
    if(!ui.plan.edited && ui.plan.source!=='chat' && ui.plan.source!=='import') ui.plan.exercises=E.orderForFlow(ui.plan.exercises,d.store,d.c.prefs);
    const key = planKey(ui.plan.store, ui.plan.part) + ':' + (dayInput ? 'day' : 'base');
    if (ui.queuedKey && ui.queuedKey !== key) { clearTimeout(resolvePlan.t); if (ui.aiState[ui.queuedKey] && ui.aiState[ui.queuedKey].state === 'queued') delete ui.aiState[ui.queuedKey]; ui.queuedKey = ''; }
    if (ui.plan.source === 'local') {
      if (!canAutoAi()) { if (!ui.aiState[key]) ui.aiState[key] = { state: cloudUser ? 'consent' : 'login' }; }
      else if (!ui.aiState[key]) {
        ui.aiState[key] = { state: 'queued' }; ui.queuedKey = key;
        resolvePlan.t = setTimeout(() => { ui.queuedKey = ''; if (ui.aiState[key] && ui.aiState[key].state === 'queued') delete ui.aiState[key]; const cur = ui.plan; if (cur && cur.source === 'local' && planKey(cur.store, cur.part) === planKey(d.store, d.part)) aiPlan(false, cur, key); }, 1000);
      }
    }
    ui.planKey = key;
    return ui.plan;
  }

  /* ---------- AI通信（タイムアウト付き・無期限待機なし） ---------- */
  async function aiPost(payload, timeoutMs) {
    if (!cloudClient || !cloudUser) throw new Error('AIの利用にはログインが必要です');
    if (navigator.onLine === false) throw new Error('オフラインです');
    const { data, error } = await cloudClient.auth.getSession();
    if (error || !data.session?.access_token) throw new Error('ログイン状態を確認できません');
    const started = Date.now();
    const response = await fetchWithTimeout(MEAL_ANALYSIS_API, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${data.session.access_token}` }, body: JSON.stringify(payload) }, timeoutMs);
    const body = await response.json().catch(() => ({}));
    body._ms = Date.now() - started;
    if (!response.ok) throw new Error(body.error || `AI通信エラー（${response.status}）`);
    return body;
  }
  function canAutoAi() { return !!(cloudClient && cloudUser && typeof aiConsentRecord === 'function' && aiConsentRecord() && navigator.onLine !== false); }
  function contextFor(store, part) { const c = coach(), a = analysis(); return E.aiContext(a, store, part, c.prefs, c.profile, c.ratings); }
  async function aiPlan(userInitiated, target, key) {
    key = key || ui.planKey;
    if (!target || (ui.aiState[key] && ui.aiState[key].state === 'loading')) return;
    if (!userInitiated && ui.aiState[key] && ['done', 'error'].includes(ui.aiState[key].state)) return;
    if (userInitiated && !ensureAiConsent()) return;
    ui.aiState[key] = { state: 'loading', startedAt: Date.now(), user: !!userInitiated };
    renderStatus();
    const st = setInterval(() => { if (!ui.aiState[key] || ui.aiState[key].state !== 'loading') { clearInterval(st); return; } renderStatus(); }, 1000);
    const c = coach(), a = analysis(), s = readSettings();
    try {
      const body = await aiPost({ kind: 'workout_plan', store: target.store, part: target.part, minutes: target.minutes, fatigue: ui.fatigue, pain: ui.pain, healthNotes: s.healthNotes || '', brief: c.brief,
        context: E.aiContext(a, target.store, target.part, c.prefs, c.profile, c.ratings), baseline: target.exercises.map(e => ({ name: e.name, sets: e.sets, restSec: e.restSec, reason: e.reason })) }, TIMEOUT.plan);
      const checked = E.validatePlan(body, target, a, c.prefs, c.profile, c.ratings, { brief: c.brief });
      if (!checked) throw new Error('AIの出力を検証できなかったため、前回実績からのメニューを使います');
      // AIのメニューも予定時間に合わせる（短すぎる時は別の種目を追加、セットの水増しはしない）
      const aiEst = E.planStats(checked).est;
      const plan = E.fitPlanToTime({ ...checked, edited: false, minutes: 0 }, target.minutes, a, { prefs: c.prefs, profile: c.profile, ratings: c.ratings });
      applyChoices(plan,a,coach(),ui.pain,ui.fatigue);
      const fitEst = E.planStats(plan).est;
      if (fitEst !== aiEst) plan.fixes = [...(plan.fixes || []), `AIのメニューは約${aiEst}分で予定${target.minutes}分と合わなかったため、${fitEst > aiEst ? '別の種目を追加して' : '調整して'}約${fitEst}分にしました`];
      plan.edited = false; plan.aiModel = body.model || ''; plan.aiMs = body._ms; plan.basedOnSessions = a.totalSessions; plan.basedOnLastDate = a.lastSession ? a.lastSession.date : null; plan.minutes = target.minutes;
      rememberAiMs(body._ms);
      const k2 = planKey(plan.store, plan.part), saved = coach().plans[k2];
      // 本人が編集・相談で変えたメニューは、本人が頼んだとき以外は勝手に置き換えない
      const keepMine = !userInitiated && ((saved && (saved.edited || saved.source === 'chat' || saved.source === 'import')) || (ui.plan && planKey(ui.plan.store, ui.plan.part) === k2 && (ui.plan.edited || ui.plan.source !== 'local')));
      ui.aiState[key] = { state: 'done', ms: body._ms, at: Date.now() };
      if (keepMine) { ui.aiPending[k2] = plan; renderStatus(); return; }
      if (key.endsWith(':base') || userInitiated) writeCoach(cc => { cc.plans[k2] = plan; });
      delete ui.aiPending[k2];
      if (!readActive() && ui.plan && planKey(ui.plan.store, ui.plan.part) === k2) { ui.plan = plan; renderAll(); toast(`AIコーチのメニューに更新しました（${E.storeLabel(plan.store)}・${E.PARTS[plan.part]}）`); } else renderStatus();
    } catch (error) {
      ui.aiState[key] = { state: 'error', message: error.message || 'AIの作成に失敗しました' };
      renderStatus();
    }
  }
  // 終了後：次回メニューを事前生成（次の部位×両店舗、今回の部位×両店舗）。プログラム版を即保存し、AIは次の部位だけ順に作成
  async function pregenerate(doneStore, donePart) {
    const c = coach(), a = analysis(), nextPart = E.recommendPart(a, c.profile, today());
    const targets = [[nextPart, 'honten'], [nextPart, 'shioda'], [donePart, 'honten'], [donePart, 'shioda']].filter((t, i, arr) => arr.findIndex(x => x[0] === t[0] && x[1] === t[1]) === i);
    const minutes = c.prefs.defaultMinutes || 60;
    writeCoach(cc => { targets.forEach(([part, store]) => { const p = E.planSession({ store, part, minutes, analysis: a, prefs: c.prefs, profile: c.profile, ratings: c.ratings, today: today() }); cc.plans[planKey(store, part)] = applyChoices(p,a,c); }); cc.lastStore = doneStore; });
    if (!canAutoAi()) return;
    for (const store of [doneStore, doneStore === 'honten' ? 'shioda' : 'honten']) {
      const base = coach().plans[planKey(store, nextPart)];
      if (base) await aiPlan(false, base, planKey(store, nextPart) + ':base').catch(() => {});
    }
  }

  /* ---------- セッション ---------- */
  function startSession() {
    if (ui.starting) return; ui.starting = true; setTimeout(() => { ui.starting = false; }, 1500); // 連打防止
    if (readActive()) return;
    const plan = ui.plan || resolvePlan();
    if (!plan.exercises.length) { toast('種目がありません。種目を追加してください。'); return; }
    const session = E.newSession(plan, today(), appNowIso(), { fatigue: ui.fatigue, pain: ui.pain });
    session.oneOff=plan.oneOff||[];
    saveActive(session, true);
    writeCoach(c => { c.lastStore = plan.store; c.active = session; });
    ui.result = null; ui.finishing = false; ui.editMode = false;
    ui.autoOpened = true; // 実施中の画面はもう表示している（起動時の自動表示で作り直さない）
    renderAll(false); // 同じ画面のまま、完了チェックが使える状態にする
    focusCurrentSet();
  }
  function mutate(fn, rerender = false) {
    const s = readActive(); if (!s) return null;
    fn(s); saveActive(s);
    if (rerender) renderAll(true); else renderProgress(s);
    return s;
  }
  const blankSet = (live, type, weight, reps) => live ? { id: Math.random().toString(36).slice(2), type, plannedWeight: null, plannedReps: null, weight, reps, done: false, doneAt: null, rir: null, memo: '', side: '' } : { type, weight, reps };
  function savePlanEdit(immediate) {
    const a = analysis(), p = ui.plan; if (!p) return;
    p.edited = true; p.minutes = p.minutes || ui.minutes; p.summary = E.planStats(p, p.minutes).text; p.estMinutes = E.planStats(p).est; p.basedOnSessions = a.totalSessions; p.basedOnLastDate = a.lastSession ? a.lastSession.date : null;
    const write = () => writeCoach(c => { c.plans[planKey(p.store, p.part)] = JSON.parse(JSON.stringify(p)); });
    clearTimeout(savePlanEdit.t);
    if (immediate) write(); else savePlanEdit.t = setTimeout(write, 800); // 削除・並べ替えは即保存、数値入力は少し待って保存
  }
  // 開始前は計画を、開始後は実施中セッションを同じ操作で編集する
  function edit(fn, rerender = true) {
    const active = readActive();
    if (active) return mutate(s => fn(s, true), rerender);
    if (!ui.plan) return null;
    fn(ui.plan, false); savePlanEdit(rerender);
    if (rerender) renderAll(true); else { const el = $('lvPlanSummary'); if (el) el.textContent = planLine(ui.plan); }
    return ui.plan;
  }
  function persistFinished(session) {
    const all = recs(), existing = all.find(r => r.date === session.date) || { date: session.date };
    if ((existing.workoutSessions || []).some(x => x.id === session.id && x.status === 'finished')) return false; // 二重保存防止
    const sessions = (Array.isArray(existing.workoutSessions) ? existing.workoutSessions : []).filter(x => x.id !== session.id).concat([session]);
    const finished = sessions.filter(x => x.status === 'finished').map(x => E.sessionRecordFields(x));
    const fields = finished.length > 1 ? { ...finished[finished.length - 1], workoutMinutes: finished.reduce((a, f) => a + f.workoutMinutes, 0), workoutExercises: finished.flatMap(f => f.workoutExercises), strength: finished.map(f => f.strength).join('\n') } : finished[0];
    fields.workoutExercisesJson = JSON.stringify(fields.workoutExercises);
    const kcal = session.summary && session.summary.calories ? session.summary.calories.extra : 0;
    const record = { ...existing, ...fields, restDay: false, workoutSessions: sessions, workoutPlan: E.planText({ summary: `${E.storeLabel(session.store)}・${E.PARTS[session.part] || ''}`, exercises: session.exercises.map(e => ({ name: e.name, restSec: e.restSec, sets: e.sets.map(s => ({ type: s.type, weight: s.plannedWeight, reps: s.plannedReps })) })) }),
      strengthCalories: kcal, strengthCalorieSource: 'estimated', exerciseTotal: (+existing.cardioCalories || 0) + (+existing.accessoryCalories || 0) + kcal, updatedAt: appNowIso() };
    if (session.fatigue) record.fatigue = session.fatigue;
    delete record.completedSets; delete record.plannedSets;
    const rest = all.filter(r => r.date !== session.date); rest.push(record); rest.sort((x, y) => x.date.localeCompare(y.date));
    removeDeletedRecord(session.date); setRecs(rest);
    const draft = readDraft(session.date);
    if (draft) { ['workoutPlace', 'workoutPart', 'workoutMinutes', 'workoutCompletion', 'workoutFeedback', 'workoutExercises', 'workoutExercisesJson', 'strength', 'strengthIntensity', 'workoutPlan'].forEach(k => { draft.record[k] = record[k]; }); draft.record.restDay = false; localStorage.setItem(draftKey(session.date), JSON.stringify(draft)); }
    return true;
  }
  async function finishSession(mode) {
    const s = readActive(); if (!s) return;
    if (mode === 'discard') { if (!confirm('この筋トレを記録せずに破棄しますか？')) return; clearActive(); ui.finishing = false; renderAll(); return; }
    if (ui.saving) return; ui.saving = true; // 終了ボタンの連打防止
    try {
      const before = analysis(), body = before.body ? before.body.weight : (coach().profile.startWeight || null);
      s.finishedAt = appNowIso(); s.status = 'finished';
      s.fatigue = ui.finishFatigue ?? s.fatigue; s.pain = ($('lvPain') || {}).value ?? s.pain; s.feedback = { ...(s.feedback || {}), note: ($('lvNote') || {}).value || '' };
      s.summary = E.summarizeSession(s, body);
      // 比較で問題が起きても、記録の保存は止めない
      try { s.comparison = E.compareSession(s, before); } catch (err) { s.comparison = []; console.error('比較の計算に失敗', err); }
      try { s.prs = s.exercises.map(ex => { const b = E.bestsFor(before, s.store, ex.name); const hits = ex.sets.filter(x => x.done && x.type !== 'warmup').map(x => E.prCheck(b, x.weight, x.reps)).filter(Boolean); return hits.length ? { exercise: ex.name, items: [...new Set(hits.flat())] } : null; }).filter(Boolean); } catch (err) { s.prs = []; }
      if (!s.summary.totalSets && !confirm('完了したセットがありません。中止として記録しますか？')) { s.status = 'active'; s.finishedAt = null; return; }
      try { persistFinished(s); } catch (err) { s.status = 'active'; s.finishedAt = null; toast('保存できませんでした（端末の保存領域）。記録は実施中のまま残っています。'); console.error(err); return; }
      clearActive(s.id);
      stopRest();
      ui.finishing = false; ui.part = ''; ui.plan = null; ui.fatigue = null; ui.pain = '';
      ui.result = { session: s, review: E.localReview(s.summary, s.comparison), reviewSource: 'local', nextTargets: null };
      if (typeof update === 'function') update();
      renderAll();
      window.scrollTo({ top: 0, behavior: 'instant' });
      pregenerate(s.store, s.part);
      if (canAutoAi()) {
        aiPost({ kind: 'workout_review', summary: s.summary, comparison: s.comparison, session: s.exercises.map(e => ({ name: e.name, sets: e.sets.filter(x => x.done).map(x => `${x.type === 'warmup' ? '準' : '本'}${x.weight ?? '自重'}×${x.reps}`) })), context: contextFor(s.store, s.part), brief: coach().brief }, TIMEOUT.review)
          .then(body => { if (ui.result && ui.result.session.id === s.id) { ui.result.review = String(body.evaluation || ui.result.review); ui.result.reviewSource = 'ai'; ui.result.nextTargets = Array.isArray(body.nextTargets) ? body.nextTargets : null; renderAll(); } })
          .catch(() => {});
      }
    } finally { ui.saving = false; }
  }

  /* ---------- レストタイマー（実時刻で計算） ---------- */
  const restKey = () => storageKey('WorkoutRest');
  function readRest() { try { return JSON.parse(localStorage.getItem(restKey()) || 'null'); } catch (e) { return null; } }
  function startRest(sec) { if (coach().profile.restTimer === false) return; localStorage.setItem(restKey(), JSON.stringify({ endAt: Date.now() + sec * 1000, total: sec, pausedLeft: null })); renderRest(); }
  function stopRest() { localStorage.removeItem(restKey()); renderRest(); }
  function restLeft(r) { if (!r) return 0; return r.pausedLeft !== null && r.pausedLeft !== undefined ? r.pausedLeft : Math.max(0, Math.ceil((r.endAt - Date.now()) / 1000)); }
  function renderRest() {
    const el = $('lvRest'); if (!el) return;
    const r = readRest(), left = restLeft(r);
    if (!r || left <= 0) { el.innerHTML = ''; el.classList.remove('on'); if (r && left <= 0 && r.pausedLeft == null) { localStorage.removeItem(restKey()); notifyRest(); } return; }
    el.classList.add('on');
    el.innerHTML = `<span class="lv-rest-time">休憩 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}</span><button type="button" data-act="restpause">${r.pausedLeft != null ? '再開' : '一時停止'}</button><button type="button" data-act="restminus" aria-label="30秒短縮">−30</button><button type="button" data-act="restplus">+30秒</button><button type="button" data-act="restskip">スキップ</button>`;
  }

  /* ---------- 描画共通 ---------- */
  function toast(msg) { const el = $('lvToast'); if (!el) return; el.textContent = msg; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 3000); }
  const fmtTime = iso => { const d = new Date(iso); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const md = date => { const [, m, d] = String(date).split('-'); return `${+m}月${+d}日`; };
  const wLabel = (w, equip) => w === null || w === undefined || w === '' ? (equip === 'bodyweight' ? '自重' : '未定') : `${w}`;
  function planLine(p) {
    const st = E.planStats(p, ui.minutes);
    return st.text + (st.over > 5 ? `。予定より約${st.over}分長くなります（本人が編集したセット・種目は自動で削りません）` : st.over < -10 ? `。予定より約${-st.over}分短いメニューです${p.edited ? '' : '（あなたが続けている種目と、その種目の過去のセット数で作っています。足りない分は「コーチからの提案」か「編集」→種目を追加で足せます）'}` : '');
  }
  function sourceBadge(p) {
    if (!p) return '';
    if (p.edited) return `<span class="lv-badge ai">${p.source === 'ai' ? 'AIコーチ作成・' : ''}編集済み</span>`;
    if (p.source === 'ai') return '<span class="lv-badge ai">AIコーチ作成</span>';
    if (p.source === 'chat') return '<span class="lv-badge ai">相談で変更</span>';
    if (p.source === 'import') return '<span class="lv-badge ai">取り込み</span>';
    return '<span class="lv-badge">前回実績から作成</span>';
  }
  function aiMsList() { try { return JSON.parse(localStorage.getItem('lvAiPlanMs') || '[]'); } catch (e) { return []; } }
  function rememberAiMs(ms) { if (!ms) return; try { localStorage.setItem('lvAiPlanMs', JSON.stringify([...aiMsList(), ms].slice(-5))); } catch (e) {} }
  function aiEtaSec() { const l = aiMsList(); return l.length ? Math.max(5, Math.round(l.reduce((a, b) => a + b, 0) / l.length / 1000)) : 30; }
  const hm = iso => { const d = new Date(iso); return isNaN(d) ? '' : `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
  // メニューの出どころとAIの状態を、常に1行で表示する（「更新中なのか・何を見ているのか」が分かるように）
  function statusText() {
    const p = ui.plan; if (!p || readActive()) return '';
    const st = ui.aiState[ui.planKey] || {}, k = planKey(p.store, p.part), where = `${E.storeLabel(p.store)}・${E.PARTS[p.part] || ''}`;
    const redo = canAutoAi() || cloudUser ? ` <button type="button" class="lv-link" data-act="airedo">AIで作り直す</button>` : '';
    if (st.state === 'loading') { const sec = Math.round((Date.now() - st.startedAt) / 1000), eta = aiEtaSec();
      return `<span class="lv-spin" aria-hidden="true"></span>AIコーチが${h(where)}のメニューを作成中… ${sec}秒（目安 約${eta}秒・最大60秒）。${st.user ? '完成したら自動で切り替えます。' : '今は前回実績からの仮メニューです。完成したら自動で切り替えます。'}このまま開始もできます。`; }
    if (st.state === 'queued') return `<span class="lv-spin" aria-hidden="true"></span>まもなくAIコーチが${h(where)}のメニューを作成します（今は前回実績からの仮メニュー）`;
    if (ui.aiPending[k]) return `AIコーチの新しいメニューができました（今の表示はあなたが編集・相談で変えたメニュー）。 <button type="button" class="lv-link" data-act="aiswitch">AIのメニューに切り替える</button> <button type="button" class="lv-link" data-act="aikeep">今のままにする</button>`;
    if (st.state === 'error') return `AIに接続できませんでした：${h(st.message)}。今は前回実績からのメニューです。 <button type="button" class="lv-link" data-act="airedo">もう一度AIに作ってもらう</button>`;
    if (p.edited) return `あなたが編集したメニュー（${h(where)}）。${redo}`;
    if (p.source === 'ai') return `AIコーチ作成：${hm(p.createdAt)}（${st.state === 'done' ? 'たった今作成' : '保存済み'}）。${redo}`;
    if (p.source === 'chat') return `AIコーチとの相談で変更したメニュー。${redo}`;
    if (p.source === 'import') return `貼り付けたメニュー。${redo}`;
    if (st.state === 'consent') return `前回実績から自動作成。 <button type="button" class="lv-link" data-act="airedo">AIコーチに作ってもらう</button>`;
    if (st.state === 'login') return '前回実績から自動作成（設定からログインするとAIコーチが作成します）';
    return `前回実績から自動作成。${redo}`;
  }
  function renderStatus() { document.querySelectorAll('[data-lv-status]').forEach(el => { el.innerHTML = statusText(); }); }
  function signature() { let id = ''; try { id = activeStorageId; } catch (e) {} return `${id}|${recs().length}|${coach().updatedAt}`; }
  function keepInputs(fn) {
    const ids = ['lvPainInput', 'lvChatInput', 'lvPain', 'lvNote', 'lvAddName', 'lvHistQ'];
    const kept = ids.map(id => [id, $(id) && $(id).value, document.activeElement && document.activeElement.id === id]).filter(([, v]) => v);
    const notes = () => Array.from(document.querySelectorAll('#trainRoot .training-notes'));
    const title = el => el.closest('.lv-ex').querySelector('.lv-ex-title').textContent;
    const opened = new Set(notes().filter(el => el.open).map(title));
    const y = window.scrollY; fn();
    for (const el of notes()) if (opened.has(title(el))) el.open = true;
    kept.forEach(([id, v, f]) => { const el = $(id); if (el) { el.value = v; if (f) el.focus(); } });
    if(window.scrollY!==y) window.scrollTo({top:y,behavior:"instant"});
  }
  function renderAll(keepScroll) {
    ui.renderedFor = signature();
    const go = () => { renderHome(); renderTrain(); if ($('history') && $('history').classList.contains('active')) renderHistory(); if ($('aicoach') && $('aicoach').classList.contains('active')) renderCoach(); };
    if (keepScroll !== false) keepInputs(go); else go();
  }

  /* ---------- ホーム（今日の部位と前回情報） ---------- */
  function selectorsHtml() {
    return `${studioMenu()}<div class="lv-card setup"><div class="lv-row-label">店舗</div><div class="lv-seg" role="group" aria-label="店舗">${Object.values(E.STORES).map(s => `<button type="button" class="${s.id === ui.store ? 'on' : ''}" data-act="store" data-v="${s.id}" aria-pressed="${s.id === ui.store}">${s.label}</button>`).join('')}</div>
      <div class="lv-row-label">今日の部位を選択</div><div class="lv-chips five">${Object.entries(E.PARTS).map(([k, v]) => `<button type="button" class="${k === ui.part ? 'on' : ''}" data-act="part" data-v="${k}" aria-pressed="${k === ui.part}">${v}</button>`).join('')}</div>
      <div class="lv-row-label">予定時間</div><div class="lv-chips four">${[45, 60, 75, 90].map(m => `<button type="button" class="${m === ui.minutes ? 'on' : ''}" data-act="minutes" data-v="${m}">${m}分</button>`).join('')}</div>
      <div class="lv-row-label">疲労度</div><div class="lv-chips five">${[1, 2, 3, 4, 5].map(n => `<button type="button" class="${n === ui.fatigue ? 'on' : ''}" data-act="fatigue" data-v="${n}">${n}</button>`).join('')}</div>
      <div class="lv-row-label">痛み・体調（任意）</div><input id="lvPainInput" placeholder="例：右肩2/10、寝不足" value="${h(ui.pain)}"></div>`;
  }
  function parkedHtml() {
    const c = coach();
    return (c.parked || []).filter(x => !c.finishedIds.includes(x.id)).map(x =>
      `<button type="button" data-act="unpark" data-v="${h(x.id)}">${h(x.date)} ${h(E.PARTS[x.part])} ${fmtTime(x.startedAt)} を再開</button>`).join('');
  }
  // 同じ店舗・種目・重量表記のみ比較。体重はトレーニング日以前の直近7日から取得。
  function growth(days=30){
    const start=Date.parse(today())-(days-1)*DAY;
    const weights=recs().filter(r=>!r._deleted&&+r.weight>0&&Number.isFinite(+r.weight)).sort((a,b)=>b.date.localeCompare(a.date));
    const mass=d=>Number(weights.find(r=>r.date<=d&&Date.parse(d)-Date.parse(r.date)<7*DAY)?.weight)||null;
    const groups=new Map();
    for(const s of analysis().sessions){
      if(!s.store||s.date>today()||Date.parse(s.date)<start)continue;
      for(const e of s.exercises){
        if(e.equip==='bodyweight')continue;
        const best=Math.max(0,...e.sets.filter(x=>x.type==='main'&&x.reps>0&&x.reps<=20&&x.weight>0).map(x=>x.weight*(1+x.reps/30)));
        if(!best)continue;
        const k=JSON.stringify([s.store,e.name,e.equip]);
        if(!groups.has(k))groups.set(k,{part:s.part,name:e.name,store:s.store,pts:new Map()});
        const pts=groups.get(k).pts;
        pts.set(s.date,Math.max(pts.get(s.date)||0,best));
      }
    }
    const rows=[];
    for(const g of groups.values()){
      const pts=[...g.pts].sort(([a],[b])=>a.localeCompare(b));
      if(pts.length<2)continue;
      const [d0,v0]=pts[0],[d1,v1]=pts.at(-1);
      rows.push({...g,d0,v0,d1,v1,change:100*(v1/v0-1),gap:Math.max(...pts.map(p=>p[1]))-v1,pts});
    }
    rows.sort((a,b)=>b.change-a.change);
    const fmt=v=>Number(v.toFixed(1)),pct=v=>(v>0?'+':'')+fmt(v)+'%';
    const rank=Object.entries(E.PARTS).map(([k,label])=>{
      const matches=rows.filter(r=>r.part===k);
      return {label,n:matches.length,v:matches.reduce((a,r)=>a+r.change,0)/matches.length};
    }).filter(x=>x.n).sort((a,b)=>b.v-a.v);
    const closest=rows.filter(r=>r.gap/r.v1<.05).sort((a,b)=>a.gap/a.v1-b.gap/b.v1||b.d1.localeCompare(a.d1))[0];
    sheet('成長と体重','<div class="st-types">'+[30,90,180].map(n=>'<button data-period="'+n+'" aria-pressed="'+(days===n)+'">'+n+'日</button>').join('')+'</div>'+
      (rows.length?'<p>部位別の伸び ・ 比較できる種目の平均</p>'+rank.map((x,i)=>'<div class="st-row"><b>'+(i+1)+'　'+x.label+'</b><span>'+x.n+'件　'+pct(x.v)+'</span></div>').join('')+
      (closest?'<p>期間最高に近い種目　<b>'+h(closest.name)+'</b>（'+h(E.storeLabel(closest.store))+'）</p>':'')+
      rows.map(r=>{
        const paired=r.pts.filter(([d])=>mass(d));
        const [a,u]=paired[0]||[],[b,v]=paired.at(-1)||[];
        const wa=a&&mass(a),wb=b&&mass(b);
        const min=Math.min(...r.pts.map(p=>p[1])),max=Math.max(...r.pts.map(p=>p[1]));
        const line=r.pts.map((p,i)=>(4+272*i/(r.pts.length-1))+','+(max===min?26:47-41*(p[1]-min)/(max-min))).join(' ');
        return '<section class="gain"><b>'+h(r.name)+' ・ '+h(E.storeLabel(r.store))+'</b><p>'+md(r.d0)+' → '+md(r.d1)+'　'+pct(r.change)+'</p><svg viewBox="0 0 280 54" width="100%" aria-label="推定1RMの推移"><polyline fill="none" stroke="#5194ff" stroke-width="3" points="'+line+'"/></svg>推定1RM　'+fmt(r.v0)+' → '+fmt(r.v1)+' kg<p>'+
        (paired.length>=2?md(a)+' → '+md(b)+'<br>体重　'+wa+' → '+wb+' kg<br>体重比　'+(u/wa).toFixed(2)+' → '+(v/wb).toFixed(2)+' 倍'+(wb<wa&&v>=u?'<br>減量中も推定筋力を維持・向上':''):'体重比は対応する計測が不足')+'</p></section>';
      }).join(''):'<p>この期間は比較できる記録がありません。期間を広げると過去の記録も確認できます。</p>')+
      '<p>同じ店舗・種目・重量表記で2日以上ある本セット（1〜20回）の各日最高を比較。体重は当日を含む直近7日。推定1RMの変化だけでは筋肥大は判定できません。</p>',(b,d)=>{d.close();growth(+b.dataset.period)});
  }
  function pulse(sessions){
    const month=today().slice(0,7),logs=sessions.filter(s=>s.date.startsWith(month)&&s.date<=today());
    const vol=volumeOf(logs.flatMap(s=>s.exercises.flatMap(e=>e.sets.filter(x=>x.type==='main'))));
    const ids=new Set(logs.map(s=>s.id).filter(Boolean));
    const kcal=recs().filter(r=>!r._deleted&&r.date?.startsWith(month)).flatMap(r=>r.workoutSessions||[]).filter(s=>ids.has(s.id)&&s.status==='finished').map(s=>s.summary?.calories?.extra).filter(Number.isFinite);
    return '<div class="pulse"><button data-act="studio" data-v="map" aria-label="部位別の記録">'+recoverySheet(true,sessions)+'</button><button data-act="growth"><small>今月の実績　／　'+logs.length+'回</small><b>'+kgText(vol)+'</b><small>本セット総重量</small><small>推定活動 '+(kcal.length?Math.round(kcal.reduce((a,b)=>a+b,0))+' kcal'+(kcal.length<logs.length?'（一部）':''):'未集計')+'</small><strong>成長と体重　›</strong></button></div>';
  }
  function previous(e,store,sets,a){
    const prev=[...a.sessions].reverse().filter(s=>s.store===store).flatMap(s=>s.exercises).find(t=>t.name===E.canonicalName(e.name)&&t.equip===e.equip);
    const x=sets.at(-1),i=sets.filter(q=>q.type===x.type).length-1;
    const t=prev?.sets.filter(q=>q.type===x.type)[i];
    return t?'前回 '+(t.weight!=null?t.weight+'kg':e.equip==='bodyweight'?'自重':'重量未記録')+' × '+t.reps+'回':'';
  }
  let bell;
  function enableBell(){
    try{
      const Audio=window.AudioContext||window.webkitAudioContext;
      if(!Audio)return;
      if(!bell)bell=new Audio();
      bell.resume().catch(()=>{});
    }catch{}
  }
  function notifyRest(){
    try{navigator.vibrate?.(180)}catch{}
    if(!bell||bell.state!=='running'||localStorage.getItem(storageKey('restSound'))!=='on')return;
    const tone=bell.createOscillator(),level=bell.createGain(),t=bell.currentTime;
    tone.frequency.value=740;level.gain.setValueAtTime(.08,t);level.gain.exponentialRampToValueAtTime(.001,t+.4);
    tone.connect(level).connect(bell.destination);tone.start(t);tone.stop(t+.41);
  }
  function showNext(s) {
    const box = $('lvFocus'); if (!box) return;
    document.querySelectorAll('#trainRoot tr.lv-current').forEach(row => row.classList.remove('lv-current'));
    const i = s.exercises.findIndex(e=>e.sets.some(x=>!x.done));
    if (i < 0) { delete box.dataset.key; box.textContent='全セット完了。終了して結果を確認できます。'; return; }
    const e=s.exercises[i], j=e.sets.findIndex(x=>!x.done), x=e.sets[j];
    document.querySelector(`#trainRoot [data-ei="${i}"] tr[data-si="${j}"]`)?.classList.add('lv-current');
    const count=e.sets.slice(0,j+1).filter(y=>y.type===x.type).length;
    const unit=E.EQUIP[e.equip]?.unit||'kg';
    const control=(field,label,value)=>`<div class="run-label">${h(label)}</div>
      <div class="run-step">
        <button data-act="step" data-field="${field}" data-v="-1" aria-label="${label}を減らす">−</button>
        <button data-act="number" data-field="${field}" aria-label="${label}を直接入力">${h(value??'未定')}</button>
        <button data-act="step" data-field="${field}" data-v="1" aria-label="${label}を増やす">＋</button>
      </div>`;
    const key=s.id+':'+e.name+':'+i+':'+j;
    if(box.dataset.key===key && box.querySelector('[data-act="quickdone"]')){
      for(const el of box.querySelectorAll('[data-act="number"]')) el.textContent=x[el.dataset.field]??'未定';
      return;
    }
    box.dataset.key=key;
    box.innerHTML=`<div class="run-tag">今のセット　／　${x.type==='main'?'本セット':'準備'} ${count} / ${e.sets.filter(y=>y.type===x.type).length}</div>
      <strong>${h(e.name)}</strong>
      <div class="run-goal">目標　${h(wLabel(x.plannedWeight,e.equip))}${x.plannedWeight!=null?' kg':''} × ${h(x.plannedReps??'—')}回</div>
      <small>${h(previous(e,s.store,e.sets.slice(0,j+1),historyForCards||analysis()))}</small>
      ${x.why ? '<div class="run-why">'+h(x.why)+'</div>' : ''}
      ${e.equip==='bodyweight'?'':control('weight','重量 '+unit+'（±2.5）',x.weight)}
      ${control('reps','回数',x.reps)}
      <button data-act="quickdone">✓　セット完了</button>
      <div class="live-tools"><button data-act="busy">器具が使用中</button><button data-act="sound">休憩音 ${localStorage.getItem(storageKey('restSound'))==='on'?'ON':'OFF'}</button></div>
      <button data-act="jump">全セットを確認・修正　↓</button>`;
  }
  function focusCurrentSet(){
    const focus=$('lvFocus');
    if(focus) window.scrollTo({top:Math.max(0,window.scrollY+focus.getBoundingClientRect().top-($('lvLiveHead')?.offsetHeight||0)-8),behavior:'instant'});
  }
  function currentRow(){
    const box=$('lvFocus');
    if(!box?.dataset.key) return null;
    const [i,j]=box.dataset.key.split(':').slice(-2).map(Number);
    const e=readActive()?.exercises[i];
    if(!e?.sets[j] || e.sets[j].done)return null;
    if(!$('trainRoot').querySelector(`[data-ei="${i}"] tr[data-si="${j}"]`)){
      mutate(s=>{s.exercises[i].collapsed=false;},true);
    }
    return $('trainRoot').querySelector(`[data-ei="${i}"] tr[data-si="${j}"]`);
  }
  function sheet(title,html,action){
    const d=document.createElement('dialog');
    d.className='studio';
    d.innerHTML='<header><strong>'+h(title)+'</strong><button aria-label="閉じる" data-close>×</button></header>'+html;
    d.onclick=ev=>{
      const b=ev.target.closest('button');
      if(!b)return;
      if(b.hasAttribute('data-close'))d.close();
      else action?.(b,d);
    };
    d.onclose=()=>d.remove();
    document.body.append(d);d.showModal();
    return d;
  }
  const volumeOf=sets=>sets.reduce((a,x)=>a+(Number(x.weight)||0)*(Number(x.reps)||0),0);
  const kgText=n=>n.toLocaleString('ja-JP',{maximumFractionDigits:2})+' kg';
  function studioMenu(){
    return '<div class="studio-menu"><button data-act="studio" data-v="stats"><i>▥</i>ボリューム</button><button data-act="studio" data-v="map"><i>◎</i>回復チェック</button><button data-act="studio" data-v="list"><i>≡</i>ルーティン</button></div>';
  }
  function progressSheet(offset=0){
    const sessions=analysis().sessions, day=86400000,now=Date.parse(today());
    const start=now-((new Date(now).getUTCDay()+6)%7+offset*7)*day;
    const week=t=>Array.from({length:7},(_,i)=>{
      const date=new Date(t+i*day).toISOString().slice(0,10);
      const rows=sessions.filter(s=>s.date===date);
      const sets=rows.flatMap(s=>s.exercises.flatMap(e=>e.sets.filter(x=>x.type==='main')));
      return {date,rows,sets,kg:volumeOf(sets)};
    });
    const days=week(start),prev=week(start-7*day),max=Math.max(1,...days.map(d=>d.kg));
    const time=arr=>arr.flatMap(d=>d.rows).reduce((v,r)=>v+(Number(r.minutes)||0),0);
    const meter=(label,val,max)=>'<p>'+label+'</p><div class="st-meter"><i style="width:'+Math.min(100,val*100/Math.max(1,max))+'%"></i></div>';
    const setsOf=arr=>arr.flatMap(d=>d.sets).length;
    const personal=Number(coach().weeklyTarget)||0;
    const goal=(personal?meter('本セット '+setsOf(days)+' / 目標 '+personal+'本',setsOf(days),personal):'')+'<button data-goal>'+(personal?'週間目標を変更':'週間目標を設定')+'</button>';
    const duration=goal+meter('選択週 '+time(days)+'分',time(days),Math.max(time(days),time(prev)))+meter('前週 '+time(prev)+'分',time(prev),Math.max(time(days),time(prev)));
    const sum=a=>a.reduce((v,d)=>v+d.kg,0),delta=sum(days)-sum(prev);
    sheet('週間ボリューム','<div class="st-row"><button data-shift="1">‹ 前週</button>'+md(days[0].date)+' – '+md(days[6].date)+'<button data-shift="-1" '+(!offset?'disabled':'')+'>翌週 ›</button></div><h2>'+kgText(sum(days))+'</h2>'+
      '<p>前週合計との差　'+(delta>0?'+':'')+kgText(delta)+'　／　本セット '+days.flatMap(d=>d.sets).length+'本</p>'+
      '<div class="st-chart">'+days.map((d,i)=>'<button data-day="'+i+'"><span style="height:'+Math.max(2,110*d.kg/max)+'px;opacity:'+(d.kg?1:.2)+'"></span>'+'月火水木金土日'[i]+'</button>').join('')+'</div><div id="stDay">曜日をタップして記録を見る</div>'+duration+'<p>本セットの記録重量 × 回数。片手・片側は記録値のまま。自重と重量未入力は重量集計から除外。</p>',(b,d)=>{
        if(b.hasAttribute('data-goal')){
          const val=prompt('1週間の本セット目標（0で解除）',String(personal));
          if(val===null||!/^\d{1,3}$/.test(val))return;
          writeCoach(c=>{c.weeklyTarget=Number(val)});d.close();progressSheet(offset);return;
        }
        if(b.dataset.shift){d.close();progressSheet(offset+Number(b.dataset.shift));return}
        const x=days[b.dataset.day];
        d.querySelector('#stDay').textContent=md(x.date)+'　'+(x.rows.map(r=>E.PARTS[r.part]).join('・')||'記録なし')+'　'+kgText(x.kg)+'　'+x.sets.length+'本';
      });
  }
  const DAY=86400000;
  const palette={chest:'#ff726c',back:'#498aff',shoulders:'#ae83ff',legs:'#f7a53b',arms:'#17bd99'};
  function cycle(){
    const {c,a}=defaults(),now=today(),start=Date.parse(now),log=a.sessions.filter(s=>s.date<=now);
    const order=(Array.isArray(c.profile.rotation)?c.profile.rotation:Object.keys(E.PARTS)).filter(k=>E.PARTS[k]);
    if(!order.length)order.push(...Object.keys(E.PARTS));
    let part=E.recommendPart(a,c.profile,now);
    const trained=new Set(log.map(s=>s.date));
    return Array.from({length:28},(_,i)=>{
      const date=new Date(start+i*DAY).toISOString().slice(0,10);
      const done=log.filter(s=>s.date===date);
      const past=Array.from({length:6},(_,j)=>new Date(start+(i-j-1)*DAY).toISOString().slice(0,10));
      const choice=c.calendar?.[date];
      const rest=!done.length&&(choice==='off'||(!choice&&past.every(d=>trained.has(d))));
      const key=done.at(-1)?.part||(rest?'':i===0&&ui.part?ui.part:part);
      if(!done.length&&key){trained.add(date);part=order[(order.indexOf(key)+1)%order.length]}
      return {date,key,done,rest};
    });
  }
  function dashboard(){
    const days=cycle(),first=days[0],part=ui.part||first.key;
    const sessions=analysis().sessions;
    const start=Date.parse(today())-((new Date(today()).getUTCDay()+6)%7)*DAY;
    const week=n=>sessions.filter(s=>Date.parse(s.date)>=start-n*7*DAY&&Date.parse(s.date)<start+(1-n)*7*DAY);
    const min=w=>w.reduce((v,s)=>v+(Number(s.minutes)||0),0);
    const minutes=min(week(0)),prior=min(week(1));
    const label=first.done.length?'今日の記録を見る':first.rest?'休養日を変更':'今日の'+E.PARTS[part]+'メニューを見る';
    return '<div class="nova">'+weekStrip(sessions)+'<button class="nova-go" data-act="'+(first.done.length?'todayLog':first.rest?'calendar':'prepareToday')+'" data-v="'+h(part)+'">'+label+'　→</button>'+
      '<button class="nova-link" data-act="calendar">4週間プラン　›</button>'+
      '<div class="nova-days">'+days.slice(0,7).map((d,i)=>'<button data-act="calendar" data-v="'+i+'" style="--tone:'+(palette[d.key]||'#9aa9c3')+'"><small>'+(i?Number(d.date.slice(-2)):'今日')+'</small><b>'+(d.done.length?'✓':E.PARTS[d.key]||'休')+'</b></button>').join('')+'</div>'+
      '<button class="nova-link" data-act="studio" data-v="stats">今週 '+minutes+' 分　<span>前週 '+prior+' 分　›</span></button>'+pulse(sessions)+'</div>';
  }
  function calendar(index=0){
    const days=cycle(),d=days[index]||days[0],week=Math.floor(index/7),cfg=defaults();
    const p=d.rest||d.done.length?null:!index&&ui.plan?ui.plan:E.planSession({store:cfg.store,part:d.key,analysis:cfg.a,prefs:cfg.c.prefs,profile:cfg.c.profile,ratings:cfg.c.ratings,minutes:cfg.minutes,today:d.date,pain:index?'':ui.pain,fatigue:index?2:ui.fatigue});
    const xs=d.done.length?d.done.flatMap(s=>s.exercises):p?.exercises||[];
    const nav=(i,t,on)=>'<button data-jump="'+i+'" aria-pressed="'+on+'">'+t+'</button>';
    sheet('4週間プラン','<div class="st-types">'+[0,1,2,3].map(i=>nav(i*7,i+1+'週目',i===week)).join('')+'</div>'+
      '<div class="nova-days">'+days.slice(week*7,week*7+7).map((x,j)=>nav(week*7+j,'<small>'+Number(x.date.slice(-2))+'</small><b>'+(x.done.length?'✓':E.PARTS[x.key]||'休')+'</b>',x===d)).join('')+'</div>'+
      '<h3>'+md(d.date)+' ・ '+(d.done.length?'実施済み '+d.done.map(s=>E.PARTS[s.part]).join(' / '):d.rest?'休養日':E.PARTS[d.key]+'　'+h(E.storeLabel(cfg.store)))+'</h3>'+
      (d.done.length?'':d.rest?'<p>分割順は次のトレーニング日に繰り越します。</p>':'<p>現在の履歴による予定。実績と当日の条件で更新します。</p>')+
      xs.map((e,i)=>'<button class="nova-ex" data-info="'+i+'">'+icon(e.name)+'<span>'+h(e.name)+'<small>'+e.sets.length+'セット　'+h(e.sets.filter(x=>x.type==='main').map(x=>(x.weight==null?e.equip==='bodyweight'?'自重':'未定':x.weight+'kg')+'×'+x.reps).join(' / '))+'</small></span></button>').join('')+
      (d.done.length?'':(!index&&!d.rest?'<button class="solid" data-today>今日のメニューに進む</button>':'')+'<button data-off>'+(d.rest?'トレーニング日に変更':'この日を休みにする')+'</button>'),(b,dlg)=>{
        if(b.dataset.info!=null){guide(xs[+b.dataset.info].name);return}
        dlg.close();
        if(b.dataset.jump!=null){calendar(+b.dataset.jump);return}
        if(d.date!==cycle()[index].date||readActive())return;
        if(b.hasAttribute('data-today')){$('trainRoot').querySelector('[data-act=part][data-v="'+d.key+'"]')?.click();return}
        writeCoach(c=>{c.calendar={...c.calendar,[d.date]:d.rest?'on':'off'}});
        renderAll();calendar(index);
      });
  }
  const motions=[
    [/プルダウン|懸垂|チンニング/,'上から引く','肩をすくめず、肘を下へ引きます。','M12 11H52M30 29L17 21 17 11M34 29L47 21 47 11'],
    [/ローイング|ロウ|ロー$|ロー（/,'水平に引く','上体を振らずに肘を後ろへ。戻すときもゆっくり。','M29 28L19 36 40 33H59M32 42H48L51 56'],
    [/レッグカール/,'膝を曲げる','膝とマシンの回転軸を合わせ、腰を浮かせずに曲げます。','M30 40H47L39 56M35 56H44'],
    [/レッグエクステンション|レッグプレス|スクワット/,'膝を伸ばす','膝とつま先の向きを揃え、反動を使わずに戻します。','M29 40H42L54 27M49 21L60 32'],
    [/カール/,'肘を曲げる','上体を振らず、肘を軸に曲げます。','M29 28L21 40 13 25M8 25H18M34 28L43 40 51 25M46 25H56'],
    [/プレスダウン|トライセプス|三頭|JM|オーバーヘッド.*EX/,'肘を伸ばす','肘の位置を安定させ、反動を使わずに伸ばします。','M28 28L20 36 18 47M36 28L44 36 46 47M15 47H49'],
    [/レイズ|フライ|ペック/,'腕を開く・閉じる','肩をすくめず、肘の角度を大きく変えずに動かします。','M28 28L16 30 6 26M36 28L48 30 58 26'],
    [/ショルダープレス|ミリタリー/,'上へ押す','腰を反らさず、痛みのない範囲で押します。','M28 28L13 28 13 15M36 28L51 28 51 15M8 15H18M46 15H56'],
    [/プレス|ベンチ/,'押す動作','手首を反らしすぎず、左右を揃えて押します。','M28 28L14 33 14 21M36 28L50 33 50 21M7 21H57']
  ];
  const motion=n=>motions.find(m=>m[0].test(n))||[null,'基本の確認','反動を使わず、戻す動作もコントロールします。','M28 28L17 42M36 28L47 42'];
  function icon(n){
    return '<svg class="nova-icon" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="31" fill="#457cf0" opacity=".13"/><circle cx="32" cy="19" r="5" fill="currentColor"/><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="currentColor" stroke-width="5" d="M32 29V41L24 55M32 41L40 55"/><path stroke="#518dfd" stroke-width="3.5" d="'+motion(n)[3]+'"/></g></svg>';
  }
  function guide(name){
    const [,title,cue]=motion(name);
    sheet(name,'<div class="nova-guide">'+icon(name)+'<b>'+title+'</b></div><p>'+cue+'</p><p>息を止めず、痛みが出たら中止してください。</p><a href="'+h(E.formVideoUrl(name))+'" target="_blank" rel="noopener">▶ この種目の動画を検索</a><p>図は動作分類のアイコンです。</p>');
  }
  function recoverySheet(compact=false,data){
    const logs=(data||analysis().sessions).filter(s=>s.date<=today());
    const muscles=[
      ['胸',/チェスト|ペック|ベンチプレス|インクライン.*プレス|ダンベルフライ|ケーブルクロス/],
      ['肩',/ショルダー|レイズ|リアデルト|フェイスプル/],
      ['僧帽筋',/シュラッグ|アップライトロー/],
      ['背中',/プルダウン|懸垂|チンニング|プルオーバー|ローイング|ロウ|ロー$|ロー（/],
      ['二頭筋',/^(?!.*(?:レッグ|リスト|リバース)).*カール/],
      ['三頭筋',/トライセプス|プレスダウン|ディップス|JM|オーバーヘッド.*EX/],
      ['前腕',/リストカール|リバース.*カール/],
      ['腹筋',/クランチ|レッグレイズ|プランク|アブローラー/],
      ['前もも',/レッグプレス|スクワット|レッグエクステンション|ランジ/],
      ['裏もも',/レッグカール|ルーマニアン/],
      ['内転筋',/アダクション|内転|インナーサイ/],
      ['臀部',/ヒップスラスト|アブダクション|グルート|キックバック.*ヒップ/],
      ['ふくらはぎ',/カーフ/]
    ];
    const rows=muscles.map(([label,re])=>{
      const dates=new Map();
      for(const s of logs){
        const count=s.exercises.filter(e=>re.test(e.name)&&!(label==='肩'&&/レッグレイズ/.test(e.name))).flatMap(e=>e.sets.filter(x=>x.type==='main')).length;
        if(count)dates.set(s.date,count+(dates.get(s.date)||0));
      }
      const ds=[...dates.keys()].sort().slice(-6),last=ds.at(-1);
      const days=last?(Date.parse(today())-Date.parse(last))/DAY:null;
      const intervals=ds.slice(1).map((v,i)=>(Date.parse(v)-Date.parse(ds[i]))/DAY).sort((a,b)=>a-b);
      const mid=Math.floor(intervals.length/2),interval=intervals.length>=3?(intervals[mid]+intervals[Math.floor((intervals.length-1)/2)])/2:null;
      return {label,days,count:dates.get(last),interval,color:days==null?'#9aa7ba55':days===0?'#ff6676':days===1?'#fca448':'#18bb99'};
    });
    const patch=(i,path)=>'<path stroke="#13233b" stroke-width=".45" fill="'+rows[i].color+'" d="'+path+'"/>';
    function body(back){
      const half=patch(2,'M49 24L43 23Q41 28 31 30L49 34Z')+patch(1,'M31 30Q20 30 20 45Q28 43 35 33Z')+
        patch(back?5:4,'M20 46Q12 57 13 65Q22 63 26 44Z')+patch(6,'M13 66L2 87Q9 87 18 66Z')+
        (back?patch(3,'M49 35L36 33 28 44 38 73 48 62Z')+patch(11,'M48 72L36 74Q27 84 32 95L48 93Z'):
        patch(0,'M49 36Q37 30 34 36L28 47Q42 56 49 48Z')+patch(7,'M49 51H40L41 60H49ZM49 61H41L42 70H49ZM49 71H42L49 83Z'))+
        patch(back?9:8,'M32 95Q25 109 33 132Q43 128 42 102Z')+patch(10,'M48 95L43 101 44 121 49 101Z')+
        patch(12,'M34 137Q29 149 37 168L42 163 44 137Z');
      return '<svg viewBox="0 0 100 184" width="125" role="img" aria-label="'+(back?'背面':'正面')+'"><g fill="#8597b54a"><ellipse cx="50" cy="13" rx="10" ry="13"/><path d="M42 23H58L73 39 62 70 71 97 64 179H55L50 105 45 179H36L29 97 38 70 27 39Z"/></g>'+half+'<g transform="translate(100 0) scale(-1 1)">'+half+'</g></svg>';
    }
    if(compact)return '<div class="duo">'+body(false)+body(true)+'</div><small>部位別の記録　›</small>';
    sheet('回復チェック','<p>主な対象筋を種目名から推定　・　本セットのみ</p><div class="st-body">'+body(false)+body(true)+'</div><p>赤は今日、橙は昨日、緑は2日以上前、灰は記録なし。％は普段の間隔に対する経過の割合で、筋肉の回復率ではありません。</p>'+
      rows.map(r=>'<div class="st-row"><b style="padding-left:8px;border-left:4px solid '+r.color+'">'+r.label+'</b><span>'+(r.days==null?'記録なし':(r.days?r.days+'日前':'今日')+' ・ '+r.count+'本'+(r.interval?'　'+Math.round(100*r.days/r.interval)+'%':''))+'</span></div>').join('')+'<p>直近最大6日分の実施日から間隔の中央値を計算。4日分未満は％を表示しません。</p>');
  }
  function routines(){
    const store=ui.store,all=coach().myFlows||[], saved=all.filter(x=>x.store===store);
    const rows=[...saved,...Object.entries(E.PARTS).map(([part,label])=>({part,name:label+'トレ',store}))];
    sheet(E.storeLabel(store)+'・マイルーティン',(ui.plan?'<button class="solid" data-save>＋ 今の種目順を保存</button>':'')+
      rows.map((r,i)=>'<button class="st-card" data-index="'+i+'"><b>'+h(r.name)+'</b><small>'+(r.names?r.names.length+'種目 ・ 保存済み':'履歴と今日の条件で作成')+'　›</small></button>').join(''),(b,d)=>{
        if(b.hasAttribute('data-save')){
          const p=ui.plan;if(!p||p.store!==store)return;
          const name=prompt('ルーティン名',E.PARTS[p.part]+' '+p.exercises.length+'種目')?.trim();
          if(!name)return;
          writeCoach(c=>{c.myFlows=[{id:Date.now(),name:name.slice(0,40),part:p.part,store,names:p.exercises.map(e=>e.name)},...(c.myFlows||[])]});d.close();routines();return;
        }
        const r=rows[b.dataset.index]; d.close();
        const p=E.planSession({store,part:r.part,minutes:ui.minutes,analysis:analysis(),prefs:coach().prefs,profile:coach().profile,ratings:coach().ratings,today:today(),fatigue:ui.fatigue,pain:ui.pain});
        const items=r.names?r.names.map(n=>p.exercises.find(e=>e.name===n)).filter(Boolean):p.exercises;
        sheet(r.name,'<p>'+h(E.storeLabel(store))+'　'+items.length+'種目'+(r.names&&r.names.length!==items.length?'　今日の候補にない種目は除外':'')+'</p>'+
          items.map((e,i)=>'<div class="st-row"><b>'+(i+1)+'　'+h(e.name)+'</b><span>'+e.sets.length+'本</span></div><a href="'+h(E.formVideoUrl(e.name))+'" target="_blank" rel="noopener">▶ フォーム動画を検索</a>').join('')+
          '<button class="solid" data-use '+(!items.length?'disabled':'')+'>この構成で準備する</button>'+(r.names?'<button data-delete>保存したルーティンを削除</button>':''),(btn,dlg)=>{
            if(btn.hasAttribute('data-delete')){if(confirm('保存した種目順を削除しますか？')){writeCoach(c=>{c.myFlows=c.myFlows.filter(x=>x.id!==r.id)});dlg.close();routines()}return}
            if(readActive()||ui.store!==store)return;
            if(coach().plans[planKey(store,r.part)]?.edited&&!confirm('この部位の編集済み案を置き換えますか？'))return;
            ui.part=r.part;ui.plan=p;p.exercises=items;
            writeCoach(c=>{c.today={date:today(),store,part:r.part}});savePlanEdit(true);dlg.close();renderAll();
          });
      });
  }
  function effortSheet(ei,si){
    const s=readActive(),e=s?.exercises[ei],x=e?.sets[si];if(!x)return;
    const next=e.sets.slice(si+1).find(t=>!t.done&&t.type==='main');
    let suggested=null,adjustWeight=null;
    const past=analysis().sessions.filter(t=>t.store===s.store).flatMap(t=>t.exercises).filter(t=>t.name===E.canonicalName(e.name)&&t.equip===e.equip).slice(-5);
    const lower=Math.max(0,...past.flatMap(t=>t.sets.filter(q=>q.type==='main'&&q.weight>0&&q.weight<x.weight&&q.weight>=x.weight*.9&&q.reps>=next?.reps).map(q=>q.weight)));
    let rpe=x.rir==null?null:10-x.rir,kind=x.style||x.type;
    const d=sheet(e.name+' ・ '+(si+1)+'本目','<p>セットタイプ</p><div class="st-types">'+
      Object.entries({main:'通常',warmup:'準備',drop:'ドロップ',failure:'限界まで'}).map(([k,v])=>'<button data-kind="'+k+'">'+v+'</button>').join('')+'</div>'+
      '<p>主観的な強度（RPE）</p><div class="st-types">'+[5,6,7,8,9,10].map(n=>'<button data-rpe="'+n+'">'+n+'</button>').join('')+'</div><button data-rpe="">未入力</button><p id="stFeel"></p><div id="stNext"></div><button class="solid" data-commit>記録する</button>',(b,dlg)=>{
        if(b.hasAttribute('data-commit')||b.hasAttribute('data-apply')){
          if(b.hasAttribute('data-apply')&&suggested!=null){
            const target=readActive()?.exercises[ei]?.sets.find(t=>t.id===next.id);
            if(!target||target.done||target.reps!==next.reps||target.weight!==next.weight){dlg.close();return}
          }
          const cur=readActive();
          if(!cur||cur.id!==s.id||cur.exercises[ei]?.sets[si]?.id!==x.id){dlg.close();return}
          mutate(a=>{const t=a.exercises[ei].sets[si];t.type=kind==='warmup'?'warmup':'main';t.style=kind===t.type?null:kind;t.rir=rpe==null?null:10-rpe;
            if(b.hasAttribute('data-apply')&&suggested!=null){
              const dest=a.exercises[ei].sets.find(q=>q.id===next.id);
              dest.reps=suggested;if(adjustWeight!=null)dest.weight=adjustWeight;
            }
          },true);dlg.close();return;
        }
        if(b.dataset.kind)kind=b.dataset.kind;
        if(b.hasAttribute('data-rpe'))rpe=b.dataset.rpe?Number(b.dataset.rpe):null;
        update();
      });
    function update(){
      d.querySelectorAll('[data-kind],[data-rpe]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.kind===kind||b.dataset.rpe===String(rpe??'')));
      d.querySelector('#stFeel').textContent=rpe==null?'強度は任意です':rpe===10?'あと0回 ・ 限界':'あと'+(10-rpe)+'回'+(rpe===5?'以上':'')+'できる感覚';
      const out=d.querySelector('#stNext');
      out.textContent=next?'次の本セット予定　'+wLabel(next.weight,e.equip)+' × '+next.reps+'回':'次の本セットなし';
      suggested=null;adjustWeight=null;
      if(next&&x.done&&kind==='main'&&rpe!=null&&rpe<=7&&(x.weight>0||e.equip==='bodyweight')&&x.weight===next.weight&&x.reps>=next.reps&&x.reps>=x.plannedReps&&x.plannedReps>0&&x.reps<15&&!s.pain&&!ui.pain&&Number(s.fatigue||ui.fatigue)<4&&!/ベンチ|スミス/.test(e.name)&&next.reps===x.reps){
        suggested=x.reps+1;
      }
      if(next&&x.done&&kind!=='warmup'&&x.weight===next.weight&&x.reps>1&&next.reps>=x.reps&&(rpe>=9||kind==='failure'))suggested=x.reps-1;
      if(next&&x.done&&kind==='main'&&rpe>=9&&lower&&x.weight===next.weight&&x.reps<x.plannedReps&&next.reps>=x.reps&&x.reps>0&&!s.pain&&!ui.pain){
        adjustWeight=lower;suggested=x.reps;
      }
      if(suggested!=null){
        const apply=document.createElement('button');
        apply.dataset.apply='';apply.className='solid';
        apply.textContent=adjustWeight!=null?'過去の実績から次を '+adjustWeight+'kg × '+suggested+'回に変更':(suggested>x.reps?'余裕あり ・ 次を同重量で':'高強度 ・ 次を同重量で')+suggested+'回に変更';
        out.append(apply);
      }
    }update();
  }
  function weekStrip(sessions) {
    const date = new Date(today()+'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay()+6)%7);
    let count=0, sets=0;
    const days = Array.from('月火水木金土日', day=>{
      const iso=date.toISOString().slice(0,10);
      const records=sessions.filter(s=>s.date===iso);
      count+=records.length;
      for(const r of records) for(const e of r.exercises) sets+=e.sets.filter(x=>x.type==='main').length;
      const label=records.length?'✓':date.getUTCDate();
      date.setUTCDate(date.getUTCDate()+1);
      return `<span class="${iso===today()?'current':''} ${records.length?'trained':''}">${day}<b>${label}</b></span>`;
    });
    return `<details><summary class="week-title">今週の記録 ▾ <b>${count} 回　/　本セット ${sets}</b></summary><div class="week-strip">${days.join('')}</div></details>`;
  }
  function routeSummary(p) {
    const groups=[];
    for(const e of p.exercises){
      const key=e.equip||E.equipOf(e.name);
      if(groups.at(-1)?.key!==key) groups.push({key,items:[]});
      groups.at(-1).items.push(e);
    }
    const limit=E.STORE_EQUIPMENT[p.store]?.cableBlockMinutes;
    const repeat=limit && groups.filter(g=>g.key==='cable').length>1;
    const over=limit && groups.some(g=>g.key==='cable' && E.estimateSeconds(g.items)>limit*60);
    const sequence=groups.map(g=>h((E.EQUIP[g.key]?.label||g.key).split('・')[0])+(g.items.length>1?' ×'+g.items.length:'')).join(' → ');
    return `<div class="route-line">${sequence}</div>${over?'<p>ケーブルは15分を目安に一度譲ってください。</p>':repeat?'<p>ケーブルの連続利用を15分以内にするため、途中で別の器具に移ります。</p>':''}`;
  }
  function renderHome() {
    const box = $('trainHomeCard'); if (!box || !E) return;
    const active = readActive();
    box.hidden=!!(!active && ui.result);
    if(box.hidden){box.innerHTML='';return;}
    if(active){
      box.innerHTML=`<div class="run-context"><button data-act="resumeFocus">続きから再開</button><button data-act="park">保留して新規作成</button></div>`;
      return;
    }
    if (!ui.plan) resolvePlan();
    const now = new Date(), dateText = `${now.getMonth() + 1}月${now.getDate()}日（${'日月火水木金土'[now.getDay()]}）`;
    if (!ui.part) {
      box.innerHTML=`<div class="lv-eyebrow">${dateText}</div><div class="lv-title">今日の筋トレを作る</div>${dashboard()}`;
      return;
    }
    const a = analysis(), lastPart = [...a.sessions].reverse().find(s => s.part === ui.part);
    box.innerHTML = `<div class="lv-eyebrow">${dateText}</div><div class="lv-title">今日は${h(E.PARTS[ui.part])}トレ</div>
      ${ui.plan?`<div class="run-summary"><span>${ui.plan.exercises.length} 種目</span><span>${ui.plan.exercises.reduce((n,e)=>n+e.sets.length,0)} セット</span><span>約 ${E.planStats(ui.plan,ui.minutes).est} 分</span></div>`:''}
      <div class="lv-muted">${lastPart ? `前回：${md(lastPart.date)}｜${h(lastPart.store ? E.storeLabel(lastPart.store) : '店舗未記録')}${lastPart.minutes ? `｜${lastPart.minutes}分` : ''}` : 'この部位の記録はまだありません'}</div>${dashboard()}`;
  }

  /* ---------- 共通のセット単位コンポーネント（開始前＝確認・編集、開始後＝実行） ---------- */
  // 前回実績の表示：アプリの履歴にない時も「未実施」とは断定しない。他店舗の実績とプロンプトの記載を示す
  function evidenceHtml(e) {
    const active = readActive(), store = (active || ui.plan || {}).store || ui.store;
    let ev; try { ev = E.evidenceFor(analysis(), store, e.name, coach().brief); } catch (err) { ev = null; }
    if (!ev) return `<div class="lv-last">前回実績：${e.last ? h(e.last) : '—'}</div>`;
    // 他店舗・プロンプトに記録がある時に「記録はまだありません」とは書かない
    const main = ev.same ? `前回：${md(ev.same.date)} ${ev.same.unknownStore ? '店舗未記録' : h(E.storeLabel(ev.same.store || store))} ${h(ev.same.sets)}`
      : ev.others.length || ev.prompt.length ? `前回（${h(E.storeLabel(store))}）：アプリにこの店舗の記録なし。下の記録を参考に、準備セットで重さを決めてください`
      : 'この種目の記録はまだありません（準備セットで重さを決めてください）';
    const other = !ev.same && ev.others.length ? `<div class="lv-muted small">参考：${ev.others.map(o => `${h(E.storeLabel(o.store))} ${md(o.date)} ${h(o.sets)}`).join('／')}（店舗・機器が違うため重量は換算していません）</div>` : '';
    const prompt = !ev.same && ev.prompt.length ? `<div class="lv-muted small">プロンプトの記載：${ev.prompt.map(h).join('／')}</div>` : '';

    return `<div class="lv-last">${main}</div>${other}${prompt}`;
  }
  // コーチからの提案：研究の根拠がある、まだやっていない種目（押した時だけメニューに追加）
  function suggestHtml(p) {
    if (!p || readActive()) return '';
    const c = coach(), key = `${today()}|${p.store}|${p.part}`, skip = (c.suggestSkip || {})[key] || [];
    let list = []; try { list = E.suggestNew(analysis(), p.store, p.part, p.exercises.map(e => e.name), { prefs: c.prefs, profile: c.profile, ratings: c.ratings, pain: E.parsePain(ui.pain || ''), skip }); } catch (err) { list = []; }
    if (!list.length) return '';
    loadEvidence();
    return `<div class="lv-card lv-suggest"><h3>コーチからの提案（新しい刺激）</h3>${list.map(o => `<div class="lv-sg-row"><div><b>${h(o.name)}</b> <span class="lv-grade">${o.grade === 'A' ? '根拠A' : '根拠B'}</span></div><div class="small">${h(o.reason)} ${evRef(o.ev)}</div>
      <div class="lv-add-row2"><button type="button" class="lv-mini" data-act="sgadd" data-v="${h(o.name)}">${o.replaces ? `「${h(o.replaces)}」と入れ替える` : 'メニューに追加'}</button>${o.replaces ? `<button type="button" class="lv-mini" data-act="sgadd" data-v="${h(o.name)}" data-keep="1">両方やる（追加）</button>` : ''}<button type="button" class="lv-link small" data-act="sgskip" data-v="${h(o.name)}">今回はやらない</button></div></div>`).join('')}
      <p class="lv-muted small">研究で効果が大きかった種目から、あなたが最近やっていないものを提案しています。自動では入れません。</p></div>`;
  }
  // 研究の出典（science/evidence.json。オフラインでも端末のキャッシュから読む）
  const evidenceDb = { items: {}, loaded: false };
  function loadEvidence() { if (evidenceDb.loaded) return; evidenceDb.loaded = true; fetch('./science/evidence.json').then(r => r.json()).then(d => { (d.items || []).forEach(it => { evidenceDb.items[it.id] = it; }); if (!readActive()) renderAll(); }).catch(() => { evidenceDb.loaded = false; }); }
  function evRef(id) { const it = evidenceDb.items[id]; if (!it) return ''; const who = String(it.authors || '').split(/[, ]/)[0], year = String(it.published || '').slice(0, 4); return `<a class="lv-link" href="${h(it.url)}" target="_blank" rel="noopener">研究：${h(who)} ${h(year)}</a>`; }
  const GRADE_LABEL = { A: '根拠A', B: '根拠B', C: '比較で劣る', note: '研究メモ' };
  function exEvidenceHtml(e) {
    const ev = E.exEvidence(e.name); if (!ev) return '';
    loadEvidence();
    return `<div class="lv-evd small g-${ev.grade}"><b>📚 ${GRADE_LABEL[ev.grade]}</b>：${h(ev.text)} ${evRef(ev.ev)}</div>`;
  }
  // 自己ベスト・推定1RM・フォーム動画（種目名で動画を検索）
  function bestHtml(e) {
    const active = readActive(), store = (active || ui.plan || {}).store || ui.store;
    let b = null; try { b = E.bestsFor(analysis(), store, e.name); } catch (err) { b = null; }
    const best = b ? (b.heavy ? `自己ベスト ${b.heavy.weight}×${b.heavy.reps}（${md(b.heavy.date)}）${b.e1 ? `｜推定1RM ${b.e1.value}kg（${b.e1.weight}×${b.e1.reps}・${md(b.e1.date)}）` : ''}` : `自己ベスト 自重×${b.reps.reps}（${md(b.reps.date)}）`) : '自己ベスト：まだ記録なし';
    return `<div class="lv-best small"><span>${h(best)}</span><a class="lv-link" href="${h(E.formVideoUrl(e.name))}" target="_blank" rel="noopener">▶ フォーム動画</a></div>`;
  }
  // 停滞の表示と入れ替え候補（本人が押した時だけ入れ替える。完了セットのある種目には出さない）
  function stallHtml(e) {
    if (e.stallDismissed || (e.sets || []).some(x => x.done)) return '';
    const active = readActive(), plan = active || ui.plan, store = (plan || {}).store || ui.store, c = coach();
    let st, opts; try { st = E.stallFor(analysis(), store, e.name); if (!st.stalled) return ''; opts = E.swapOptions(analysis(), store, (plan || {}).part || ui.part, e.name, (plan.exercises || []).map(x => x.name), { prefs: c.prefs, profile: c.profile, ratings: c.ratings, pain: E.parsePain(ui.pain || '') }); } catch (err) { return ''; }
    const recent=E.latestFor(analysis(),store,e.name).stat?.exposures.slice(-3)||[];
    const flags=[recent.some(r=>r.fatigue>=4)&&'疲労度4以上',recent.some(r=>r.main.some(x=>x.rir===0))&&'限界セット',recent.some(r=>E.painHit(e.name,r.pain||{})>0)&&'関連する痛み'].filter(Boolean);
    return `<div class="lv-stall"><b>停滞：最近3回、推定1RMの更新なし</b><p>${flags.length?"直近の記録に"+flags.join("・")+"あり。負荷を上げずに様子を見ましょう。":"原因は記録から特定できません。"}</p><div class="small">最高 ${h(st.best)}／最近 ${h(st.recent.join('、'))}。減量中は維持も成果です。刺激を変えるなら同じ動きの種目に入れ替えられます。</div>
      ${opts.map(o => `<div class="lv-stall-opt"><button type="button" class="lv-mini" data-act="swapex" data-v="${h(o.name)}">${h(o.name)}に入れ替える</button><span class="small lv-muted">${h(o.basis)}</span></div>`).join('')}
      <button type="button" class="lv-link small" data-act="keepex">このまま続ける</button></div>`;
  }
  // 今日の目標と前回からの変更（1回の描画で同じ種目を何度も計算しない）
  function coachInfo(e) {
    const active = readActive(), store = (active || ui.plan || {}).store || ui.store, key = `${analysis().totalSessions}|${store}|${e.id || e.name}|${JSON.stringify(e.sets.map(x => [x.type, x.plannedWeight ?? x.weight, x.plannedReps ?? x.reps]))}|${e.restSec}`;
    coachInfo.cache = coachInfo.cache || new Map();
    if (coachInfo.cache.has(key)) return coachInfo.cache.get(key);
    let v = null; try { v = E.coachFor(analysis(), store, e); } catch (err) { v = null; }
    if (coachInfo.cache.size > 200) coachInfo.cache.clear();
    coachInfo.cache.set(key, v); return v;
  }
  function exerciseCard(e, ei, live) {
    const all = live && e.sets.length && e.sets.every(x => x.done), collapsed = live && (e.collapsed ?? all) && !ui.editMode;
    let w = 0, m = 0;
    const head = `<div class="lv-ex-head"><button type="button" class="nova-art" data-act="guide" data-v="${h(e.name)}" aria-label="フォーム解説">${icon(e.name)}</button><button type="button" class="lv-ex-title" data-act="toggleex">${['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '⑪', '⑫'][ei] || ei + 1} ${h(e.name)}${all ? ' ✓' : ''}</button><span class="lv-muted small">${h(E.EQUIP[e.equip] ? E.EQUIP[e.equip].label : '')}</span></div>`;
    if (collapsed) return `<section class="lv-ex done" data-ei="${ei}">${head}<div class="lv-muted small">${e.sets.filter(x => x.done).map(x => `${wLabel(x.weight, e.equip)}×${x.reps}`).join('、')}</div></section>`;
    return `<section class="lv-ex ${all ? 'done' : ''}" data-ei="${ei}">${head}
      ${(() => {
        const cf=coachInfo(e);
        if(!cf) return '';
        return `<div class="lv-coach"><b>${h(cf.target.split('・あと')[0])}</b><div>${h(cf.lines[0]||'')}</div></div>`;
      })()}
      <table class="lv-sets"><thead><tr><th>区分</th><th>重量kg</th><th>回数</th><th>完了</th></tr></thead><tbody>
      ${e.sets.map((x, si) => { const label = x.type === 'warmup' ? `準備${++w}` : `本${++m}`, mark = x.type === 'warmup' ? '' : ((coachInfo(e) || {}).marks || [])[m - 1] || ''; return `<tr class="${x.done ? 'done' : ''}" data-si="${si}">
        <td><button type="button" class="lv-type ${x.type}" data-act="${live&&!ui.editMode?'effort':'settype'}" ${live||ui.editMode ? '' : 'tabindex="-1"'}>${label}${x.side || ''}${live?'<small>'+(x.style==='drop'?'↓ ':x.style==='failure'?'限界 ':'')+(x.rir==null?'強度 ＋':'RPE '+(10-x.rir))+'</small>':''}${mark ? `<small class="lv-mark">${h(mark)}</small>` : ''}</button></td>
        <td><small class="prev-num">${h(previous(e,readActive()?.store||ui.store,e.sets.slice(0,si+1),historyForCards))}</small><input type="number" inputmode="decimal" step="0.5" min="0" data-f="weight" value="${x.weight ?? ''}" placeholder="${e.equip === 'bodyweight' ? '自重' : '—'}" aria-label="${label}の重量"></td>
        <td><input type="number" inputmode="numeric" step="1" min="0" data-f="reps" value="${x.reps ?? ''}" aria-label="${label}の回数"></td>
        <td><button type="button" class="lv-check" data-act="done" aria-pressed="${!!x.done}" ${live ? '' : 'disabled aria-disabled="true" title="開始後にチェックできます"'} aria-label="${label}を完了">${x.done ? '✓' : ''}</button></td></tr>
        ${live && e.showDetail ? `<tr class="lv-detail" data-si="${si}"><td></td><td><input type="number" inputmode="numeric" min="0" max="5" data-f="rir" value="${x.rir ?? ''}" placeholder="RIR"></td><td colspan="2"><input data-f="memo" value="${h(x.memo || '')}" placeholder="痛み・メモ"></td></tr>` : ''}`; }).join('')}
      </tbody></table>
      <div class="ex-actions"><button class="lv-mini" data-act="chooseSwap">種目を入れ替え</button>
      ${!ui.editMode ? `<button class="lv-mini" data-act="addmain">＋ セット追加</button>` : ""}      </div>
      ${recentCard(readActive()?.store||ui.store,e.name)}
      ${evidenceHtml(e)}
      <details class="training-notes"><summary>前回比較・フォーム・コーチの解説</summary>
        ${bestHtml(e)}
        ${exEvidenceHtml(e)}
        ${stallHtml(e)}
        ${h(coachInfo(e)?.target||'')}
        ${(coachInfo(e)?.lines||[]).slice(1).map(line=>`<p>${h(line)}</p>`).join('')}
      </details>
      <div class="lv-muted small">レスト：<button type="button" class="lv-link" data-act="restedit">${e.restSec}秒</button></div>
      ${e.reason?`<details class="lv-why"><summary>根拠</summary>${h(e.reason)} ${h(e.newReason||'')}</details>`:''}
${ui.editMode ? `<div class="lv-mini-actions"><button type="button" data-act="addwarm">＋準備</button><button type="button" data-act="addmain">＋本セット</button><button type="button" data-act="delset">−最後のセット</button>${live ? `<button type="button" data-act="detail">${e.showDetail ? 'RIR・メモを閉じる' : 'RIR・メモ'}</button>` : ''}</div>
      <div class="lv-mini-actions"><button type="button" data-act="up">↑ 上へ</button><button type="button" data-act="down">↓ 下へ</button><button type="button" data-act="lr">${e.lr ? '左右別：オン' : '左右別'}</button><button type="button" data-act="rename">種目を変更</button><button type="button" data-act="delex">削除</button></div>` : ''}
    </section>`;
  }
  let historyForCards;
  function renderTrain() {
    historyForCards=analysis();
    const root = $('trainRoot'); if (!root) return;
    const active = readActive();
    if (!active && $('trainHomeCard')) {
      $('lvParked')?.remove();
      $('trainHomeCard').insertAdjacentHTML('beforeend', '<div id="lvParked">'+parkedHtml()+'</div>');
    }
    clearInterval(tick);
    if (!active && ui.result) {
      root.innerHTML = resultHtml(ui.result)+parkedHtml(); return;
    }
    if (!active && !ui.plan) resolvePlan();
    if (!active && !ui.plan) { root.innerHTML = `${selectorsHtml()}`; return; }
    const p = active || ui.plan;
    const done = active ? active.exercises.reduce((a, e) => a + e.sets.filter(x => x.done).length, 0) : 0, total = p.exercises.reduce((a, e) => a + e.sets.length, 0);
    const warmN = p.exercises.reduce((a, e) => a + e.sets.filter(x => x.type === 'warmup').length, 0);
    const head = active
      ? `<div class="lv-live-head" id="lvLiveHead"><div class="lv-live-top"><b>${md(active.date)}　${h(E.storeLabel(active.store))}・${h(E.PARTS[active.part] || '')}</b><span id="stLoad"></span><span id="lvCount">${done}/${total}</span></div>
          <div class="lv-muted small">開始 ${fmtTime(active.startedAt)}｜経過 <span id="lvElapsed">0分</span>｜<span id="lvSaved">自動保存済み</span></div>
          <div class="lv-progress"><div id="lvBar" style="width:${total ? Math.round(done / total * 100) : 0}%"></div></div></div>`
      : `${selectorsHtml()}<div class="lv-card lv-plan-card"><div class="lv-plan-head">${sourceBadge(p)}<span class="lv-muted" id="lvPlanSummary">${h(planLine(p))}</span></div>
          <div class="lv-status" data-lv-status>${statusText()}</div>
          ${(p.warnings || []).length ? `<details class="lv-note"><summary>注意 ${p.warnings.length}件</summary>${p.warnings.map(w => `<div>${h(w)}</div>`).join('')}</details>` : ''}
          ${(p.notes || []).length || (p.fixes || []).length ? `<details class="lv-note"><summary>メニュー作成の補足</summary>${[...(p.notes || []), ...(p.fixes || [])].map(n => `<div>${h(n)}</div>`).join('')}</details>` : ''}
          ${routeSummary(p)}
          <div class="lineup">${p.exercises.map((ex,i)=>`<button data-act="gotoEx" data-v="${i}">${icon(ex.name)}<span>${i+1}. ${h(ex.name)}</span><small>${ex.sets.length}本 ›</small></button>`).join('')}</div></div>`;
    const high=historyForCards.sessions.slice(-3).filter(s=>s.fatigue>=4).length;
    const suggest = active ? '' : (high>=2?'<div class="lv-card">直近3回のうち2回以上で疲労度4以上。今週は負荷を抑えることも検討してください。</div>':'')+suggestHtml(p);
    const editBtn = `<div class="lv-edit-toggle"><button class="lv-mini" data-act="quickadd">＋ 種目追加</button><button type="button" class="lv-mini" data-act="editmode" aria-pressed="${!!ui.editMode}">${ui.editMode ? '編集を終える' : '編集（並べ替え・削除・セット追加）'}</button></div>`;
    root.innerHTML = `${head}${active ? '<div class="lv-focus" id="lvFocus"></div>' : ''}${suggest}${editBtn}
      ${p.exercises.map((e, ei) => exerciseCard(e, ei, !!active)).join('')}
      ${ui.editMode ? `<div class="lv-card">${addExerciseHtml(p.part)}</div>` : ''}
      ${active && ui.finishing ? finishHtml(active) : ''}
      <div class="lv-bar">${active ? `<div id="lvRest" class="lv-rest"></div><button type="button" class="lv-primary ${ui.finishing ? 'sub' : ''}" data-act="finish">${ui.finishing ? '入力に戻る' : '終了する'}</button>` : `<div class="lv-bar-status small" data-lv-status role="status" aria-live="polite">${statusText()}</div><button type="button" class="lv-primary" data-act="start">このメニューで開始</button>`}</div>`;
    if (active) { renderProgress(active); tick = setInterval(() => { renderElapsed(active); renderRest(); }, 1000); renderElapsed(active); renderRest(); renderSaveState(active); }
  }
  function finishHtml(s) {
    const incomplete = s.exercises.reduce((a, e) => a + e.sets.filter(x => !x.done).length, 0);
    return `<div class="lv-card" id="lvFinish"><h3>筋トレを終了</h3>
      ${incomplete ? `<div class="lv-note">未完了のセットが${incomplete}セットあります。未完了のセットは実績に含めません。</div>` : ''}
      <div class="lv-row-label">疲労度</div><div class="lv-chips five">${[1, 2, 3, 4, 5].map(n => `<button type="button" class="${n === (ui.finishFatigue ?? s.fatigue) ? 'on' : ''}" data-act="ffatigue" data-v="${n}">${n}</button>`).join('')}</div>
      <div class="lv-row-label">痛み（任意・未入力は「未申告」）</div><input id="lvPain" value="${h(s.pain || '')}" placeholder="例：右肩2/10">
      <div class="lv-row-label">メモ・種目の感想（任意）</div><input id="lvNote" placeholder="例：インクラインの方が効いた">
      <button type="button" class="lv-primary" data-act="save">${incomplete ? '未完了を含めずに終了・保存' : '保存して終了'}</button>
      <button type="button" class="lv-danger" data-act="discard">記録せずに破棄</button></div>`;
  }
  function renderElapsed(s) { const el = $('lvElapsed'); if (el) el.textContent = `${Math.floor((Math.max(0,Date.now() - Date.parse(s.startedAt) - (s.pausedMs || 0))) / 60000)}分`; }
  function renderProgress(s) {
    const done = s.exercises.reduce((a, e) => a + e.sets.filter(x => x.done).length, 0), total = s.exercises.reduce((a, e) => a + e.sets.length, 0);
    if ($('stLoad')) $('stLoad').textContent=kgText(volumeOf(s.exercises.flatMap(e=>e.sets.filter(x=>x.done&&x.type==='main'))))+' 本セット';
    showNext(s);
    if ($('lvCount')) $('lvCount').textContent = `${done}/${total}`;
    if ($('lvBar')) $('lvBar').style.width = `${total ? Math.round(done / total * 100) : 0}%`;
  }
  function renderSaveState(s) {
    const el = $('lvSaved'); if (!el) return;
    const pending = typeof pendingCloudChanges === 'function' ? pendingCloudChanges() : 0;
    el.textContent = navigator.onLine === false ? `端末に保存済み（オフライン・未同期）` : cloudUser ? (pending ? '端末に保存済み・同期待ち' : `保存済み ${fmtTime(s.updatedAt)}`) : '端末に保存済み（未ログイン）';
  }
  function recentSets(a, store, name) {
    return a.sessions.filter(s => s.store === store).slice().reverse().flatMap(s => {
      const ex = s.exercises.find(x => E.canonicalName(x.name) === E.canonicalName(name));
      const sets = ex?.sets.filter(x => x.type === 'main') || [];
      return sets.length ? [{ date:s.date, sets }] : [];
    }).slice(0, 5);
  }
  function recentCard(store,name,history=historyForCards) {
    const rows = recentSets(history,store,name);
    if (!rows.length) return '';
    const lines = rows.map(({date,sets}) => '<p>'+h(date)+'　'+h(E.formatSets(sets))+'</p>').join('');
    const changes = [];
    if(rows.length>1) rows[0].sets.forEach((x,i)=>{
      const prev=rows[1].sets[i];
      if(prev && x.weight===prev.weight && x.reps>prev.reps) changes.push('本'+(i+1)+' ＋'+(x.reps-prev.reps)+'回');
    });
    return '<details class="recent"><summary>'+h(E.storeLabel(store))+'・直近'+rows.length+'回の本セット　'+h(changes.join('、'))+'</summary>'+lines+'</details>';
  }
  function allowedChoice(name,store,c,pain) {
    const missing=E.storeEquipment(store,c.prefs).missing;
    const excluded=[...missing,...c.prefs.avoid,...(c.profile.excluded||[])];
    return !excluded.some(n=>E.canonicalName(n)===E.canonicalName(name))
      && !/ベントオーバー|マシンプルオーバー/.test(name)
      && !c.ratings.some(r=>r.exercise===name && (r.value==='exclude'||r.aspect==='effect'&&r.value==='low'))
      && E.painHit(name,E.parsePain(pain||''))<6;
  }
  function chosenExercise(a,store,name,pain,fatigue) {
    const ex=E.swapExercise(a,store,'',name,{fatigue:pain?5:fatigue});
    if(E.exactEntry(name)?.source&&!ex.last){ex.sets=[{type:'main',weight:null,reps:null}];ex.reason='未経験の種目。器具・重量と回数を確認して入力してください';return ex}
    if(!ex.sets.some(x=>x.type==='main')){
      ex.sets.push({type:'main',weight:null,reps:E.exactEntry(name)?.reps?.[0]||10});
    }
    ex.reason=ex.last?'前回の実績を参照　'+ex.last:'初回は重量を確認してください';
    return ex;
  }
  function applyChoices(p,a,c,pain,fatigue) {
    const last=a.sessions.slice().reverse().find(x=>x.part===p.part && x.store===p.store);
    const previous=last && recs().find(r=>r.date===last.date)?.workoutSessions?.find(x=>x.id===last.id);
    const rules=[...(previous?.oneOff||[]).slice().reverse(),...(c.exerciseChoices?.[planKey(p.store,p.part)]||[])];
    if(!rules?.length || p.edited) return p;
    for(const {from,to} of rules){
      if(from) p.exercises=p.exercises.filter(e=>E.canonicalName(e.name)!==E.canonicalName(from));
      if(!to || p.removed?.includes(to) || !allowedChoice(to,p.store,c,pain) || p.exercises.some(e=>E.variantKey(e.name)===E.variantKey(to))) continue;
      p.exercises.push(chosenExercise(a,p.store,to,pain,fatigue));
    }
    p.exercises=E.orderForFlow(p.exercises,p.store,c.prefs);
    p.summary=E.planStats(p).text;
    p.estMinutes=E.planStats(p).est;
    return p;
  }
  function chooseExercise(index) {
    const active=readActive(), p=active||ui.plan;
    if(!p) return;
    const old=p.exercises[index], a=analysis(), c=coach(), store=p.store;
    const db=window.ExerciseSearch;

    const used=new Map(),known=new Set(c.prefs.stores[store]?.available||[]);
    for(const session of a.sessions.slice().reverse()){
      if(session.store!==store)continue;
      for(const e of session.exercises){
        const n=String(e.name||'').trim(),hit=E.exactEntry(n);
        if(!n||/[、。！？\n]|分かり|わかり|刺激が|刺激は|効かない|痛かった|してください|にくい|にくく|と思う|でした/.test(n))continue;
        if(!hit&&!e.sets?.some(s=>s.reps>0))continue;
        const item=hit||{name:n,part:session.part,equip:E.equipOf(n)};
        if(!used.has(item.name))used.set(item.name,item);
      }
    }
    const busyNames=new Set(p.exercises.map(x=>E.variantKey(x.name)));
    const blocked=new Set([...E.storeEquipment(store,c.prefs).missing,...c.prefs.avoid,...(c.profile.excluded||[])].map(E.canonicalName));
    const pain=E.parsePain(active?.pain||ui.pain||'');
    const eligible=e=>!blocked.has(E.canonicalName(e.name))&&!busyNames.has(E.variantKey(e.name))
      && !/ベントオーバー|マシンプルオーバー|bent[ -]?over.*row|machine.*pullover/i.test(e.name)
      && !c.ratings.some(r=>r.exercise===e.name&&(r.value==='exclude'||r.aspect==='effect'&&r.value==='low'))&&E.painHit(e.name,pain)<6;
    const dlg=document.createElement('dialog');
    dlg.className='exercise-picker';
    dlg.innerHTML=`<form method="dialog"><button>閉じる</button></form><b>${old?h(old.name)+' を変更':'種目を追加'}</b>
      <p>${h(E.storeLabel(store))} · <span data-count></span></p>
      <input type="search" placeholder="種目名・略称・メーカー名" aria-label="種目検索">
      <div class="filters"><select aria-label="部位"><option value="">全部位</option>${Object.entries(db.parts).map(([k,v])=>`<option value="${k}">${h(v)}</option>`).join('')}</select>
      <select aria-label="器具"><option value="">全器具</option>${Object.entries(E.EQUIP).map(([k,v])=>`<option value="${k}">${h(v.label)}</option>`).join('')}</select>
      <select aria-label="メーカー"><option value="">全メーカー</option><option>Hammer Strength</option><option>Technogym</option></select></div>
      <div class="catalog-line"><button data-online>AIで外部検索</button><a target="_blank" rel="noopener" href="https://repdb.co/">Exercise data by RepDB (repdb.co)</a></div>
      <small role="status" data-message></small>
      <section></section><footer><div>適用する種目を選択</div><button disabled>今日だけ</button><button disabled>次回からも</button></footer>`;
    document.body.append(dlg);
    dlg.onclose=()=>dlg.remove();
    const list=dlg.querySelector('section'),search=dlg.querySelector('input'),[part,equipment,brand]=dlg.querySelectorAll('select');
    const buttons=dlg.querySelectorAll('footer button'),message=dlg.querySelector('[data-message]'),online=dlg.querySelector('[data-online]');
    let selected='',limit=30;
    part.value=p.part;
    function draw(){
      selected='';buttons.forEach(b=>b.disabled=true);
      dlg.querySelector('footer div').textContent='適用する種目を選択';
      list.replaceChildren();
      const pool=new Map(used);
      for(const e of db.all())if(!pool.has(e.name))pool.set(e.name,e);
      const rows=[...pool.values()].filter(e=>(!part.value||part.value===e.part)&&(!equipment.value||equipment.value===e.equip)&&(!brand.value||db.maker(e.name)===brand.value)&&db.matches(e,search.value)&&eligible(e));
      const score=e=>used.has(e.name)?0:known.has(e.name)?1:e.source==='AI・出典確認'?3:2;
      rows.sort((a,b)=>score(a)-score(b));
      dlg.querySelector('[data-count]').textContent=rows.length+'件 ／ 図鑑 '+db.all().length+'件';
      for(const e of rows.slice(0,limit)){
        const name=e.name,item=document.createElement('div'),prev=used.has(name)?recentSets(a,store,name)[0]:null;
        const info=prev?'前回 '+E.formatSets(prev.sets):known.has(name)?'店舗登録済み':(e.source||'種目図鑑')+' · 器具と重量を確認';
        item.innerHTML=`<button>${h(name)}<small>${h(db.parts[e.part])} · ${h(E.EQUIP[e.equip]?.label)} · ${h(info)}</small></button><a target="_blank" rel="noopener" href="https://www.youtube.com/results?search_query=${encodeURIComponent(name+' フォーム')}">動画検索</a>`;
        item.firstChild.onclick=()=>{
          selected=name;dlg.querySelector('footer div').textContent=name;
          buttons.forEach(b=>b.disabled=false);
        };
        list.append(item);
        const details=document.createElement('details');details.className='form-info';
        details.innerHTML='<summary>フォーム・出典</summary>';
        details.ontoggle=async()=>{
          if(!details.open||details.dataset.read)return;
          details.dataset.read='1';
          const body=document.createElement('p');details.append(body);body.textContent='読み込み中…';
          body.textContent=e.guide||(!e.source?motion(name)[2]:await db.instructions(e))||'個別解説は未登録です。動画検索から確認できます。';
          const link=document.createElement('a');link.href=e.url||(e.source==='RepDB'?'https://repdb.co/':e.source==='Free Exercise DB'?'https://github.com/yuhonas/free-exercise-db':'');
          if(e.url||['RepDB','Free Exercise DB'].includes(e.source)){link.textContent='出典を開く ↗';link.target='_blank';link.rel='noopener';details.append(link)}
        };list.append(details);
      }
      if(rows.length>limit){const more=document.createElement('button');more.textContent='さらに30件表示';more.onclick=()=>{const top=list.scrollTop;limit+=30;draw();list.scrollTop=top};list.append(more)}
      if(!rows.length)list.textContent='該当なし。全部位・全器具に切り替えるか、種目名を入力して外部検索してください。';
    }
    online.onclick=async()=>{
      const query=search.value.trim();
      if(query.length<2){message.textContent='検索する種目名を2文字以上入力してください';return}
      if(!ensureAiConsent())return;
      online.disabled=true;message.textContent='出典を照合中…';
      try{
        const result=await aiPost({kind:'exercise_lookup',query:query.slice(0,80),part:part.value},55000);
        if(!dlg.open)return;
        if(!Array.isArray(result.items))throw Error('検索サーバーが未更新です。図鑑検索は利用できます');
        const found=(result.items||[]).filter(r=>db.registerWeb(r));
        if(!found.length)throw Error('出典を確認できる種目がありませんでした');
        writeCoach(cc=>{cc.savedDiscoveries=[...new Map([...(cc.savedDiscoveries||[]),...found].map(r=>[r.name,r])).values()]});
        if(query!==search.value.trim()){message.textContent='検索結果を保存しました';return}
        const first=found.map(r=>db.registerWeb(r)).find(eligible);
        if(!first)throw Error('候補は現在のメニュー・除外条件により選択できません');
        part.value=first.part;equipment.value=brand.value='';search.value=first.name;draw();
        message.textContent='出典付き候補を保存しました。店舗の設備を確認してください';
      }catch(err){message.textContent=err.message||'検索に失敗しました'}finally{online.disabled=false}
    };
    buttons.forEach((button,remember)=>button.onclick=()=>{
      const now=readActive()||ui.plan;
      if(!selected||now?.id!==p.id||now?.store!==store||now?.part!==p.part||now.exercises[index]?.name!==old?.name){
        dlg.close();toast('メニューが更新されました。もう一度選んでください');return;
      }
      const ex=chosenExercise(a,store,selected,active?.pain||ui.pain,active?.fatigue||ui.fatigue);
      const key=planKey(store,p.part);
      const from=old?.name||'';
      edit((target,live)=>{
        const next=live?E.sessionExercise(ex):ex;
        if(!old) target.exercises.push(next);
        else {
          const done=target.exercises[index].sets.filter(x=>x.done);
          if(done.length) target.exercises.splice(index,1,{...target.exercises[index],sets:done},next);
          else target.exercises.splice(index,1,next);
        }
        if(!remember){
          target.oneOff=[...(target.oneOff||[]),{from:selected,to:from}];
          if(!live) target.onlyDate=today();
        }
      });
      if(remember) writeCoach(cc=>{
        cc.exerciseChoices=cc.exerciseChoices||{};
        const rules=cc.exerciseChoices[key]||[];
        const prior=rules.find(r=>r.to===from);
        const original=prior?prior.from:from;
        const keep=rules.filter(r=>r.from!==selected && r.to!==selected && r.to!==from && (!from||r.from!==from));
        if(original!==selected) keep.push({from:original,to:selected});
        cc.exerciseChoices[key]=keep;
      });
      dlg.close();
      toast(selected+'　'+(remember?'次回からも適用':'今日だけ適用'));
    });
    search.oninput=part.onchange=brand.onchange=equipment.onchange=()=>{limit=30;list.scrollTop=0;message.textContent='';draw()};
    db.refresh().then(changed=>{if(changed&&dlg.open&&!selected){const top=list.scrollTop;draw();list.scrollTop=top}});
    draw();dlg.showModal();
  }
  function addExerciseHtml(part) {
    const order = [part, ...Object.keys(E.PARTS).filter(k => k !== part)];
    return `<div class="lv-add"><div class="lv-row-label">種目を追加</div><div class="lv-add-row"><select id="lvAddSel" aria-label="追加する種目">${order.map(k => `<optgroup label="${h(E.PARTS[k])}">${E.CATALOG.filter(x => x.part === k).map(x => `<option>${h(x.name)}</option>`).join('')}</optgroup>`).join('')}</select><button type="button" data-act="addex">追加</button></div>
      <input id="lvAddName" placeholder="一覧にない種目名（例：ケーブルロー片手）" aria-label="一覧にない種目名"></div>`;
  }
  function resultHtml(r) {
    const s = r.session, m = s.summary, k = m.calories;
    const plan = coach().plans[planKey(s.store, s.part)];
    const targets = r.nextTargets && r.nextTargets.length ? r.nextTargets.map(t => `<tr><td>${h(t.exercise)}</td><td>${h(t.target)}</td></tr>`).join('') : plan ? plan.exercises.map(e => `<tr><td>${h(e.name)}</td><td>${h(e.sets.filter(x => x.type === 'main').map(x => `${wLabel(x.weight, e.equip)}×${x.reps}`).join('、'))}</td></tr>`).join('') : '';
    return `<div class="lv-focus run-result">
      <div class="run-tag">✓　保存しました　・　${md(s.date)}　${h(E.storeLabel(s.store))}</div>
      <strong>${h(E.PARTS[s.part])}トレ完了</strong>
      <div class="run-goal">${fmtTime(s.startedAt)} 〜 ${fmtTime(s.finishedAt)}${s.pausedMs?'（保留時間を除く）':''}</div>
      <div class="run-pair"><div>実施時間<b>${m.minutes} 分</b></div><div>推定活動消費<b>${k?k.extra+' kcal':'未算出'}</b></div></div>
      <div class="run-summary"><span>準備 ${m.warmupSets}</span><span>本 ${m.mainSets}</span><span>計 ${m.totalReps} 回</span></div>
      <button data-act="report">減量管理用にコピー</button></div>
      <div class="lv-card">
      <ul class="lv-stats"><li>トレーニング時間：<b>${m.minutes}分</b></li><li>総セット数：<b>${m.totalSets}セット</b></li><li>準備セット：<b>${m.warmupSets}セット</b></li><li>本セット：<b>${m.mainSets}セット</b></li>
      <li>総レップ数：<b>${m.totalReps}回</b></li><li>本セット：<b>${m.mainReps}回</b></li><li>疲労度：<b>${m.fatigue ? m.fatigue + '/5' : '未申告'}</b></li><li>痛み：<b>${h(m.pain || '未申告')}</b></li>
      <li>推定活動消費：<b>${k ? `約${k.extra}kcal` : '体重が未登録のため計算できません'}</b></li></ul>
      ${k ? `<details class="small"><summary>計算方法（推定値）</summary>${h(k.formula)}。総消費${k.total}kcal − 安静時${k.resting}kcal。体重${k.bodyWeight}kg（最新の記録）。METsは実測値ではありません。朝の有酸素は含みません。</details>` : ''}
      ${m.incompleteSets ? `<div class="lv-muted small">未完了${m.incompleteSets}セットは実績に含めていません。</div>` : ''}</div>
      <div class="lv-card"><h3>前回との比較</h3>${(s.comparison || []).map(c => `<div class="lv-cmp" data-result="${h(c.result)}"><div class="lv-cmp-head"><b>${h(c.exercise)}</b><span class="lv-cmp-badge r-${h(c.result)}">${h(c.result)}</span></div>
        <div class="lv-cmp-row"><span>前回${c.prevDate ? '（' + md(c.prevDate) + '）' : ''}</span><span>${h(c.prev)}</span></div>${c.planned ? `<div class="lv-cmp-row"><span>予定</span><span>${h(c.planned)}</span></div>` : ''}<div class="lv-cmp-row"><span>今回</span><span>${h(c.now)}</span></div>
        ${c.detail ? `<div class="small">${h(c.detail)}</div>` : ''}${c.note ? `<div class="small lv-muted">予定の意図：${h(c.note)}</div>` : ''}</div>`).join('')}
      <p class="lv-muted small">前回は同じ店舗・同じ機器（ダンベルは店舗共通）の最新実績。前回より重い重量を扱えたら「更新」、アプリの予定を達成したら「予定どおり」と表示します。</p></div>
      ${(s.prs || []).length ? `<div class="lv-card"><h3>🏆 自己ベスト更新</h3>${s.prs.map(p => `<div><b>${h(p.exercise)}</b>：${h(p.items.join('／'))}</div>`).join('')}<p class="lv-muted small">推定1RMはEpley式（重量×(1+回数÷30)）の推定値です。同じ店舗・同じ機器（ダンベルは店舗共通）で比較しています。</p></div>` : ''}
      <div class="lv-card"><h3>AI評価</h3><p class="lv-pre">${h(r.review)}</p><p class="lv-muted small">${r.reviewSource === 'ai' ? 'AIコーチの評価' : 'プログラムによる評価（AIの評価は取得でき次第表示）'}</p></div>
      ${targets ? `<div class="lv-card"><h3>次回目標</h3><table class="lv-table"><tbody>${targets}</tbody></table></div>` : ''}
      <div class="lv-bar"><button type="button" class="lv-primary" data-act="tohome">次回のメニューを見る</button></div>`;
  }

  /* ---------- 履歴・分析 ---------- */
  /* ---------- 振り返り（直近の自己ベスト・推定1RMの推移・部位別の週間セット数） ---------- */
  const PART_ORDER = ['chest', 'back', 'shoulders', 'legs', 'arms'];
  function reviewHtml(a) {
    const t = today(), prs = E.recentPRs(a, t, 30), trends = E.e1Trends(a, t, 3), weeks = E.weeklyPartSets(a, t, 8);
    const storeTxt = st => st ? E.storeLabel(st) : '店舗共通';
    const prHtml = prs.length ? prs.slice(0, 8).map(p => `<div class="lv-rv-row"><span>🏆 <b>${h(p.name)}</b><span class="lv-muted small">（${h(storeTxt(p.store))}）</span></span><span class="small">${md(p.date)}・${p.weight}×${p.reps}・推定1RM ${p.e1}kg${p.prevE1 ? `（+${Math.round((p.e1 - p.prevE1) * 2) / 2}kg）` : ''}</span></div>`).join('') : '<p class="lv-muted small">直近30日の自己ベスト更新はまだありません。</p>';
    const spark = pts => { const W = 96, H = 28, vs = pts.map(p => p.v), mn = Math.min(...vs), mx = Math.max(...vs), y = v => mx === mn ? H / 2 : H - 3 - (v - mn) / (mx - mn) * (H - 6), x = i => pts.length === 1 ? W / 2 : 3 + i * (W - 6) / (pts.length - 1);
      return `<svg class="lv-spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="推定1RMの推移"><polyline fill="none" stroke="var(--chart-1)" stroke-width="2" stroke-linejoin="round" points="${pts.map((p, i) => `${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')}"/>${pts.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="${i === pts.length - 1 ? 3.5 : 6}" fill="${i === pts.length - 1 ? 'var(--chart-1)' : 'transparent'}"><title>${md(p.date)}：${p.w}×${p.r}・推定1RM ${p.v}kg</title></circle>`).join('')}</svg>`; };
    const trHtml = trends.length ? trends.slice(0, 15).map(r => `<div class="lv-rv-row"><span><b>${h(r.name)}</b><span class="lv-muted small">（${h(storeTxt(r.store))}）</span><br><span class="lv-rv-big">${r.current.v}<small>kg</small></span> <span class="small ${r.delta > 0 ? 'lv-up' : ''}">${md(r.base.date)}から ${r.delta > 0 ? '+' : ''}${r.delta}kg</span></span>${spark(r.points)}</div>`).join('') : '<p class="lv-muted small">同じ種目の記録が2回以上たまると表示します。</p>';
    // 部位別の週間セット数（本セット・8週）：積み上げ棒。各部位の直近4週平均と「週10セット以上」の目安を並べる
    const W = 320, H = 150, padL = 22, padB = 18, maxT = Math.max(10, ...weeks.map(w => w.total)), bw = (W - padL) / weeks.length - 8, sc = v => v / maxT * (H - padB - 8);
    const bars = weeks.map((w, i) => { let y0 = H - padB; const x = padL + i * ((W - padL) / weeks.length) + 4;
      return PART_ORDER.map((k, j) => { const v = w.counts[k]; if (!v) return ''; const hgt = sc(v), y = y0 - hgt; y0 = y; return `<rect x="${x.toFixed(1)}" y="${(y + 1).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, hgt - 2).toFixed(1)}" rx="2" fill="var(--chart-${j + 1})"><title>${w.label}〜の週・${E.PARTS[k]}：${v}セット</title></rect>`; }).join('') + `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 4}" text-anchor="middle" class="lv-axis">${i % 2 ? '' : w.label}</text>`; }).join('');
    const avg4 = k => Math.round(weeks.slice(-4).reduce((s2, w) => s2 + w.counts[k], 0) / 4 * 10) / 10;
    const legend = PART_ORDER.map((k, j) => `<span class="lv-lg"><i style="background:var(--chart-${j + 1})"></i>${E.PARTS[k]} 週平均${avg4(k)}${avg4(k) >= 10 ? ' ✓' : ''}</span>`).join('');
    const chart = `<svg class="lv-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="部位別の週間セット数（8週）"><line x1="${padL}" y1="${H - padB}" x2="${W}" y2="${H - padB}" stroke="var(--line)"/><text x="0" y="12" class="lv-axis">${maxT}</text>${bars}</svg>`;
    return `<div class="lv-card"><h3>直近30日の自己ベスト更新</h3>${prHtml}</div>
      <div class="lv-card"><h3>種目ごとの推定1RMの推移</h3>${trHtml}<p class="lv-muted small">推定1RM＝重量×(1+回数÷30)（推定値）。各回の本セットで最も高い値。比較は約3か月前（それより前の記録がない時は最初の記録）から。</p></div>
      <div class="lv-card"><h3>部位別の刺激（直近4週の週平均セット数）</h3>${muscleMap(a)}<p class="lv-muted small">濃いほどセット数が多い。部位ごとに週10セット以上が筋肥大の目安（✓）。灰色は記録の対象外の部位（体幹・前腕など）。部位は種目の主な部位で数えています。</p></div>
      <div class="lv-card"><h3>部位別の週間セット数（本セット・8週）</h3>${chart}<div class="lv-legend">${legend}</div><p class="lv-muted small">部位ごとに週10セット以上で筋肥大の効果が大きい傾向（研究の目安）。✓は直近4週の平均が10セット以上。セット数は種目の主な部位で数えています（例：リアデルトフライは肩）。</p></div>`;
  }
  // 筋肉マップ：直近4週の週平均セット数（本セット）で部位を塗り分け（青の濃さ＝量。10セット以上が最も濃い）
  function muscleMap(a) {
    const weeks = E.weeklyPartSets(a, today(), 4), avg = k => Math.round(weeks.reduce((s2, w) => s2 + w.counts[k], 0) / 4 * 10) / 10;
    const lv = v => v <= 0 ? 0 : v < 4 ? 1 : v < 7 ? 2 : v < 10 ? 3 : 4, val = Object.fromEntries(PART_ORDER.map(k => [k, avg(k)]));
    const fill = k => `var(--heat-${lv(val[k])})`, t = k => `<title>${E.PARTS[k]}：週平均${val[k]}セット（直近4週）</title>`;
    const fig = (cx, back) => `<g>
      <circle cx="${cx}" cy="20" r="13" fill="var(--heat-n)"/><rect x="${cx - 6}" y="32" width="12" height="8" fill="var(--heat-n)"/>
      <ellipse cx="${cx - 31}" cy="50" rx="12" ry="10" fill="${fill('shoulders')}">${t('shoulders')}</ellipse><ellipse cx="${cx + 31}" cy="50" rx="12" ry="10" fill="${fill('shoulders')}">${t('shoulders')}</ellipse>
      ${back ? `<rect x="${cx - 22}" y="42" width="44" height="62" rx="9" fill="${fill('back')}">${t('back')}</rect>`
        : `<rect x="${cx - 22}" y="42" width="44" height="34" rx="9" fill="${fill('chest')}">${t('chest')}</rect><rect x="${cx - 18}" y="79" width="36" height="27" rx="6" fill="var(--heat-n)"/>`}
      <rect x="${cx - 47}" y="61" width="14" height="40" rx="7" fill="${fill('arms')}">${t('arms')}</rect><rect x="${cx + 33}" y="61" width="14" height="40" rx="7" fill="${fill('arms')}">${t('arms')}</rect>
      <rect x="${cx - 49}" y="104" width="12" height="34" rx="6" fill="var(--heat-n)"/><rect x="${cx + 37}" y="104" width="12" height="34" rx="6" fill="var(--heat-n)"/>
      ${back ? `<rect x="${cx - 22}" y="107" width="44" height="22" rx="9" fill="${fill('legs')}">${t('legs')}</rect>` : `<rect x="${cx - 20}" y="109" width="40" height="18" rx="6" fill="var(--heat-n)"/>`}
      <rect x="${cx - 22}" y="131" width="20" height="50" rx="9" fill="${fill('legs')}">${t('legs')}</rect><rect x="${cx + 2}" y="131" width="20" height="50" rx="9" fill="${fill('legs')}">${t('legs')}</rect>
      <rect x="${cx - 20}" y="184" width="16" height="36" rx="8" fill="${back ? fill('legs') : 'var(--heat-n)'}">${back ? t('legs') : ''}</rect><rect x="${cx + 4}" y="184" width="16" height="36" rx="8" fill="${back ? fill('legs') : 'var(--heat-n)'}">${back ? t('legs') : ''}</rect>
      <text x="${cx}" y="236" text-anchor="middle" class="lv-axis">${back ? '後ろ' : '前'}</text></g>`;
    const legend = ['なし', '4未満', '4〜6', '7〜9', '10以上'].map((l, i) => `<span class="lv-lg"><i style="background:var(--heat-${i})"></i>${l}</span>`).join('');
    const list = PART_ORDER.map(k => `<span class="lv-lg">${E.PARTS[k]} <b>${val[k]}</b>${val[k] >= 10 ? ' ✓' : ''}</span>`).join('');
    return `<svg class="lv-chart lv-map" viewBox="0 0 300 242" role="img" aria-label="部位別の刺激（直近4週の週平均セット数）">${fig(78, false)}${fig(222, true)}</svg>
      <div class="lv-legend">${list}</div><div class="lv-legend">週平均セット数：${legend}</div>`;
  }
  function evidenceTable() {
    loadEvidence();
    const f = ui.hist || {}, order = { A: 0, B: 1, note: 2, C: 3 };
    const rows = E.evidenceList().filter(r => !f.part || r.part === f.part).sort((a, b) => (a.part || '').localeCompare(b.part || '') || order[a.grade] - order[b.grade]);
    return `<div class="lv-best-list">${rows.map(r => `<div class="lv-best-row"><div><b>${h(r.name)}</b><span class="lv-muted small">（${h(E.PART_LABELS[r.part] || '')}）</span> <span class="lv-grade g-${r.grade}">${GRADE_LABEL[r.grade]}</span></div><div class="small">${h(r.text)} ${evRef(r.ev)}</div></div>`).join('')}</div>`;
  }
  function bestsTable(a) {
    const f = ui.hist || {};
    const rows = E.allBests(a).filter(r => (!f.store || !r.store || r.store === f.store) && (!f.part || r.part === f.part) && (!f.q || r.name.includes(f.q)));
    if (!rows.length) return '<p class="lv-muted small">まだ記録がありません。</p>';
    return `<div class="lv-best-list">${rows.map(r => `<div class="lv-best-row"><div><b>${h(r.name)}</b><span class="lv-muted small">（${r.store ? h(E.storeLabel(r.store)) : '店舗共通'}・${h(E.PART_LABELS[r.part] || r.part || '')}）</span> <a class="lv-link small" href="${h(E.formVideoUrl(r.name))}" target="_blank" rel="noopener">▶ フォーム</a></div>
      <div class="small">${r.heavy ? `最高 ${r.heavy.weight}×${r.heavy.reps}（${md(r.heavy.date)}）` : `自重×${r.reps.reps}（${md(r.reps.date)}）`}${r.e1 ? `｜推定1RM <b>${r.e1.value}kg</b>（${r.e1.weight}×${r.e1.reps}・${md(r.e1.date)}）` : ''}</div></div>`).join('')}</div>`;
  }
  function renderHistory() {
    const root = $('historyRoot'); if (!root) return;
    const a = analysis(), f = ui.hist, now = Date.parse(today());
    const list = [...a.sessions].reverse().filter(s => (!f.store || s.store === f.store) && (!f.part || s.part === f.part) && (!f.q || s.exercises.some(e => e.name.includes(f.q) || (e.rawName || '').includes(f.q))) && (f.period === 'all' || now - Date.parse(s.date) <= +f.period * 86400000));
    const registered = Seed.CONFIRMED_SESSIONS.every(c => recs().some(r => (r.workoutSessions || []).some(x => x.id === c.id)));
    const exNames = [...new Set(Object.values(a.byKey).filter(s => s.exposures.some(x => x.top)).map(s => s.key))];
    if (!ui.graphEx && exNames.length) ui.graphEx = exNames[0];
    const recent=a.sessions.filter(s=>Date.parse(s.date)<=now && Date.parse(s.date)>now-7*86400000);
    root.innerHTML = `<div class="lv-focus">直近7日間・全店舗<strong>${recent.length}回　${recent.reduce((sum,s)=>sum+s.exercises.reduce((n,e)=>n+e.sets.filter(x=>x.type==='main').length,0),0)} 本セット</strong></div>${!registered ? `<div class="lv-card"><b>ChatGPTで確定した実績（11/17 脚・11/24 胸・11/25 背中・11/26 肩）</b><p class="lv-muted small">まだ登録されていません。重複しないように登録します（登録前に端末内へバックアップを作成）。</p><button type="button" class="lv-primary" data-act="seed">確定実績を登録する</button></div>` : ''}
      <div class="lv-card"><div class="lv-filters">
        <select data-hf="store"><option value="">全店舗</option>${Object.values(E.STORES).map(s => `<option value="${s.id}" ${f.store === s.id ? 'selected' : ''}>${s.label}</option>`).join('')}</select>
        <select data-hf="part"><option value="">全部位</option>${Object.entries(E.PARTS).map(([k, v]) => `<option value="${k}" ${f.part === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <select data-hf="period">${[['30', '30日'], ['90', '90日'], ['365', '1年'], ['all', '全期間']].map(([v, l]) => `<option value="${v}" ${f.period === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <input id="lvHistQ" data-hf="q" placeholder="種目名で検索" value="${h(f.q)}"></div>
        <p class="lv-muted small">${list.length}件（全${a.totalSessions}件の記録）</p>
        ${list.slice(0, 60).map(s => { const id = s.id || `${s.date}-${s.store}-${s.part}`; const mains = s.exercises.reduce((x, e) => x + e.sets.filter(t => t.type !== 'warmup').length, 0), total = s.exercises.reduce((x, e) => x + e.sets.length, 0);
          return `<div class="lv-hist"><button type="button" class="lv-hist-head" data-act="histopen" data-v="${h(id)}"><b>${md(s.date)}</b> ${h(E.storeLabel(s.store))}・${h(E.PART_LABELS[s.part] || '部位不明')}<span class="lv-muted small">${s.minutes ? s.minutes + '分・' : ''}${total}セット（本${mains}）</span></button>
          ${f.open === id ? `<div class="lv-hist-body">${s.exercises.map(e => `<div><b>${h(e.rawName || e.name)}</b><div class="lv-muted small">${e.sets.map(t => `${t.type === 'warmup' ? '準備' : '本'} ${wLabel(t.weight, e.equip)}×${t.reps}`).join('／')}</div></div>`).join('') || h(s.rawText || '')}</div>` : ''}</div>`; }).join('')}
      </div>
      <div class="lv-card"><h3>種目別の推移</h3><select data-act="graphex" id="lvGraphEx">${exNames.map(k => { const st = a.byKey[k]; return `<option value="${h(k)}" ${k === ui.graphEx ? 'selected' : ''}>${h(st.name)}（${k.startsWith('*|') ? '店舗共通' : h(E.storeLabel(st.store))}）</option>`; }).join('')}</select>${exerciseChart(a)}
      ${a.byKey[ui.graphEx] ? Object.keys(E.STORES).filter(id=>ui.graphEx.startsWith('*|')||id===a.byKey[ui.graphEx].store).map(id=>recentCard(id,a.byKey[ui.graphEx].name,a)).join('') : ''}</div>
      ${reviewHtml(a)}
      <div class="lv-card"><h3>種目の根拠（研究）</h3>${evidenceTable()}<p class="lv-muted small">根拠A：種目どうしを直接比べた研究で筋肥大が大きかった。根拠B：やり方（伸びた位置の可動域）や部位別の研究。比較で劣る：比べた研究で小さかった側。研究のない種目には付けていません。多くは少人数・未経験者や女性が対象の研究で、あなたに同じ差が出るとは限りません。</p></div>
      <div class="lv-card"><h3>自己ベスト・推定1RM</h3>${bestsTable(a)}<p class="lv-muted small">推定1RMはEpley式（重量×(1+回数÷30)、回数は20回まで）の推定値で、実際に1回挙げた重さではありません。マシン・ケーブルは店舗・機器ごと、ダンベルは店舗共通。</p></div>
      <div class="lv-card"><h3>部位別の週間セット数（本セット）</h3>${weeklyChart(a)}</div>
      <div class="lv-card"><h3>頻度・時間・疲労度</h3>${sessionChart(a)}</div>
      <div class="lv-card"><h3>体重・体組成</h3>${bodyChart()}<p class="lv-muted small">体組成計の単日の変動は水分などの影響を受けるため、筋肉の増減とは断定しません。</p><button type="button" class="sub" data-act="body">体重・体組成を記録</button></div>`;
  }
  function lineSvg(series, opts = {}) {
    const pts = series.filter(p => p.y !== null && p.y !== undefined);
    if (pts.length < 1) return '<p class="lv-muted small">表示できる記録がありません。</p>';
    const W = 320, H = 150, pad = 28, ys = pts.map(p => p.y), min = Math.min(...ys), max = Math.max(...ys), span = max - min || 1;
    const x = i => pad + (W - pad * 2) * (pts.length === 1 ? 0.5 : i / (pts.length - 1)), y = v => H - pad - (H - pad * 2) * ((v - min) / span);
    return `<svg class="lv-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${h(opts.label || 'グラフ')}"><polyline fill="none" stroke="currentColor" stroke-width="2" points="${pts.map((p, i) => `${x(i)},${y(p.y)}`).join(' ')}"/>${pts.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.y)}" r="3" fill="currentColor"><title>${h(p.x)}：${p.y}${opts.unit || ''}${p.t ? ' ' + h(p.t) : ''}</title></circle>`).join('')}
      <text x="${pad}" y="14" class="lv-axis">${max}${opts.unit || ''}</text><text x="${pad}" y="${H - 6}" class="lv-axis">${min}${opts.unit || ''}　${h(pts[0].x)}〜${h(pts[pts.length - 1].x)}</text></svg>`;
  }
  function exerciseChart(a) {
    const st = a.byKey[ui.graphEx]; if (!st) return '<p class="lv-muted small">重量の記録がある種目がまだありません。</p>';
    const ex = st.exposures.filter(x => x.top);
    return lineSvg(ex.map(x => ({ x: md(x.date), y: x.top.weight, t: `×${x.top.reps}回` })), { unit: 'kg', label: '最高重量の推移' }) + `<p class="lv-muted small">本セットの最高重量（点にふれると回数）。同重量での回数：${ex.slice(-5).map(x => `${md(x.date)} ${x.top.weight}×${x.top.reps}`).join('、')}</p>`;
  }
  function weeklyChart(a) {
    const weeks = [], now = Date.parse(today());
    for (let w = 7; w >= 0; w--) weeks.push({ label: `${w}週前`, from: now - (w + 1) * 7 * 86400000, to: now - w * 7 * 86400000, counts: {} });
    a.sessions.forEach(s => { const t = Date.parse(s.date); const wk = weeks.find(w => t > w.from && t <= w.to); if (!wk) return; s.exercises.forEach(e => { const p = (E.guessEntry(e.name) || {}).part || s.part; if (E.PARTS[p]) wk.counts[p] = (wk.counts[p] || 0) + e.sets.filter(x => x.type !== 'warmup').length; }); });
    return `<table class="lv-table small"><thead><tr><th></th>${Object.values(E.PARTS).map(v => `<th>${v}</th>`).join('')}</tr></thead><tbody>${weeks.slice(-4).map(w => `<tr><td>${w.label === '0週前' ? '今週' : w.label}</td>${Object.keys(E.PARTS).map(k => `<td>${w.counts[k] || 0}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }
  function sessionChart(a) {
    const list = a.sessions.filter(s => s.minutes || s.fatigue).slice(-20);
    return `<div class="lv-muted small">トレーニング時間（分）</div>${lineSvg(list.map(s => ({ x: md(s.date), y: s.minutes })), { unit: '分', label: '時間' })}
      <div class="lv-muted small">疲労度</div>${lineSvg(list.map(s => ({ x: md(s.date), y: s.fatigue })), { label: '疲労度' })}
      <p class="lv-muted small">直近30日の実施回数：${a.sessions.filter(s => Date.parse(today()) - Date.parse(s.date) <= 30 * 86400000).length}回</p>`;
  }
  function bodyChart() {
    const list = recs().filter(r => +r.weight > 0).slice(-60);
    return `<div class="lv-muted small">体重</div>${lineSvg(list.map(r => ({ x: md(r.date), y: +r.weight })), { unit: 'kg', label: '体重' })}
      <div class="lv-muted small">体脂肪</div>${lineSvg(list.filter(r => r.fat).map(r => ({ x: md(r.date), y: +r.fat })), { label: '体脂肪' })}
      <div class="lv-muted small">筋肉量・骨格筋量</div>${lineSvg(list.filter(r => r.muscle).map(r => ({ x: md(r.date), y: +r.muscle })), { unit: 'kg', label: '筋肉量' })}`;
  }
  function autoRegister() {
    if (ui.autoRegistering || !isOwner() || !bootStorageReadySafe()) return;
    if (cloudUser && !window.__syncedThisSession) return; // クラウドの最新を取り込んでから登録（既存の記録を上書きしない）
    const missing = Seed.CONFIRMED_SESSIONS.filter(c => !recs().some(r => (r.workoutSessions || []).some(x => x.id === c.id)));
    const declined = coach().seedDeclined; if (!missing.length || declined) return;
    ui.autoRegistering = true; try { registerConfirmed(true); } finally { ui.autoRegistering = false; }
  }
  function bootStorageReadySafe() { try { return bootStorageReady; } catch (e) { return false; } }
  function registerConfirmed(silent) {
    const before = recs();
    try { localStorage.setItem(storageKey('RecordsBackup') + ':' + Date.now(), JSON.stringify(before)); } catch (e) {} // 登録前のバックアップ
    let added = 0, skipped = 0;
    const all = before.slice();
    Seed.CONFIRMED_SESSIONS.forEach(c => {
      let rec = all.find(r => r.date === c.date);
      const exists = rec && (rec.workoutSessions || []).some(x => x.id === c.id || (x.status === 'finished' && x.store === c.store && x.part === c.part));
      if (exists) { skipped++; return; }
      const iso = v => v ? new Date(v).toISOString() : null;
      const session = { id: c.id, schema: 2, source: 'confirmed', date: c.date, store: c.store, part: c.part, status: 'finished', startedAt: iso(c.startedAt), finishedAt: iso(c.finishedAt), updatedAt: appNowIso(), fatigue: c.fatigue, pain: c.pain, feedback: { note: c.note },
        exercises: c.exercises.map(e => ({ id: Math.random().toString(36).slice(2), name: e.name, part: (E.guessEntry(e.name) || {}).part || c.part, equip: E.equipOf(e.name), restSec: E.REST[c.store][E.kindOf(e.name)], note: e.note || '',
          sets: e.sets.map(x => ({ id: Math.random().toString(36).slice(2), type: x.type, plannedWeight: x.weight, plannedReps: x.reps, weight: x.weight, reps: x.reps, done: true, doneAt: iso(c.finishedAt), rir: null, memo: '', side: '' })) })) };
      session.summary = E.summarizeSession(session, (analysis().body || {}).weight || null);
      if (!rec) { rec = { date: c.date }; all.push(rec); }
      const fields = E.sessionRecordFields(session);
      Object.assign(rec, fields, { workoutSessions: [...(rec.workoutSessions || []), session], restDay: false, updatedAt: appNowIso() });
      delete rec.completedSets; delete rec.plannedSets;
      added++;
    });
    all.sort((x, y) => x.date.localeCompare(y.date));
    setRecs(all);
    // 本人評価（11/24：ベンチインクライン・ケーブルフライの方が効く）を保存
    writeCoach(c => { c.ratings = E.applyRatings(c.ratings, [{ exercise: 'ベンチインクライン・ケーブルフライ', aspect: 'effect', value: 'good', note: '通常のケーブルフライより効く（11/24 本人評価）', date: '2026-11-24' }]); c.plans = {}; });
    ui.plan = null;
    if (added) toast(`確定実績を登録しました（追加${added}件・重複のため省略${skipped}件）`);
    if (typeof update === 'function') update();
    renderAll();
  }

  /* ---------- AIコーチ（会話は実績と連動し、変更は承認後に反映） ---------- */
  function renderCoach() {
    const root = $('coachRoot'); if (!root) return;
    const active = readActive();
    root.innerHTML = `<div class="lv-card"><div class="lv-eyebrow">AIコーチ</div><p class="lv-muted small">${active ? `実施中：${h(E.storeLabel(active.store))}・${h(E.PARTS[active.part] || '')}。変更は残りの種目にだけ反映し、完了済みのセットは変えません。` : '今日の予定・体調・器具の状況・種目の感想を、そのまま伝えてください。'}</p>
      <div class="lv-quick">${['今日、塩田', '今日、本店', '今日は肩が少し痛い', 'ケーブルが空いてない', 'これよりインクラインの方が効く', '今日は45分しかない', '前回より伸びてる？'].map(q => `<button type="button" data-act="quick" data-v="${h(q)}">${h(q)}</button>`).join('')}</div>
      <div id="lvChatLog" class="lv-chat" aria-live="polite">${ui.chat.slice(-12).map(m => `<div class="lv-msg ${m.who}">${h(m.text)}</div>`).join('')}${ui.thinking ? `<div class="lv-msg coach thinking" id="lvThinking"><span class="lv-spin" aria-hidden="true"></span>AIコーチが考えています… ${Math.round((Date.now() - ui.thinking) / 1000)}秒（受け取りました：「${h(ui.thinkingText)}」）</div>` : ''}</div>
      ${ui.proposal ? `<div class="lv-proposal"><b>未反映・変更案（${ui.proposal.target === 'current' ? '実施中のメニュー' : '次回のメニュー'}）</b><div class="small">${h(ui.proposal.summary || '')}</div><ol class="lv-preview small">${ui.proposal.exercises.map(e => `<li>${h(e.name)}：${h(E.formatSets(e.sets))}</li>`).join('')}</ol><div class="lv-add-row"><button type="button" class="lv-primary" data-act="applyprop">反映する</button><button type="button" class="sub" data-act="dropprop">やめる</button></div></div>` : ''}
      <textarea id="lvChatInput" maxlength="12000" placeholder="例：今日は肩が少し痛い／ケーブルが空いてない／これよりインクラインの方が効く"></textarea>
      <div class="lv-send-row"><button type="button" class="lv-voice" data-act="voice" id="lvVoice" aria-label="声で伝える">🎤 声で伝える</button><button type="button" class="lv-primary" data-act="send" id="lvSend">送信</button></div>
      <div class="small lv-muted" id="lvVoiceState" role="status" aria-live="polite"></div></div>`;
  }
  function currentPlanForChat() {
    const active = readActive();
    if (active) return { active: true, plan: { store: active.store, part: active.part, minutes: active.plannedMinutes, exercises: active.exercises.map(e => ({ name: e.name, doneSets: e.sets.filter(x => x.done).length, restSec: e.restSec, sets: e.sets.map(x => ({ type: x.type, weight: x.weight, reps: x.reps, done: x.done })) })) } };
    if (!ui.plan) resolvePlan();
    return { active: false, plan: ui.plan };
  }
  function progressAnswer() {
    const a = analysis(), last = a.lastSession; if (!last) return 'まだ比較できる記録がありません。';
    const prevSame = [...a.sessions].reverse().find(s => s !== last && s.part === last.part);
    if (!prevSame) return `${md(last.date)}の${E.PART_LABELS[last.part] || ''}は初めての記録のため、比較できる前回がありません。`;
    const before = E.analyze(recs().filter(r => r.date < last.date), today(), coach().prefs);
    const rows = E.compareSession({ store: last.store, exercises: last.exercises.map(e => ({ name: e.name, sets: e.sets.map(s => ({ ...s, done: true })) })) }, before);
    const cnt = k => rows.filter(r => r.result === k).length, kinds = ['更新', '維持', '予定どおり', '予定未達', '前回未満', '初回'].filter(k => cnt(k));
    return `結論：${md(last.date)}（${E.storeLabel(last.store)}・${E.PART_LABELS[last.part]}）は前回（${md(prevSame.date)}）と比べて、${kinds.map(k => `${k}${cnt(k)}`).join('・')}種目です。\n` + rows.map(r => `${r.exercise}：${r.result}｜${r.detail}`).join('\n') + '\n※マシンは同店舗・同機器、ダンベルは店舗共通で比較しています。';
  }
  // 12/10：AIが誤って保存した「2.5kg刻みを優先」の好みを外す（外した内容は removedNotes に残し、元に戻せる）
  function cleanBadNotes() {
    const raw = (readSettings().workoutCoach || {}).prefs || {}, notes = Array.isArray(raw.notes) ? raw.notes : [];
    const bad = notes.filter(n => /刻み/.test(String(n)) && /2\.5\s*kg/.test(String(n)));
    if (!bad.length) return;
    writeCoach(c => { c.prefs = { ...(c.prefs || {}), notes: notes.filter(n => !bad.includes(n)) }; c.removedNotes = [...(c.removedNotes || []), ...bad.map(text => ({ text, removedAt: appNowIso(), reason: '本人の指示（5kg刻みはやめて）と逆の内容をAIが保存していたため' }))].slice(-50); c.plans = {}; });
  }
  /* ---------- 声で伝える：録音→AIサーバーで文字にする→そのまま送信 ---------- */
  const voice = { rec: null, chunks: [], timer: null, started: 0 };
  function voiceState(text) { const el = $('lvVoiceState'); if (el) el.textContent = text; const b = $('lvVoice'); if (b) { b.classList.toggle('on', !!voice.rec); b.textContent = voice.rec ? '■ 止めて送る' : '🎤 声で伝える'; } }
  async function toggleVoice() {
    if (voice.rec) { voice.rec.stop(); return; }
    if (!navigator.mediaDevices || !window.MediaRecorder) { toast('この端末のブラウザは録音に対応していません。キーボードのマイクで入力してください'); return; }
    if (!canAutoAi() && !ensureAiConsent()) return;
    let stream; try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { toast('マイクの使用が許可されていません（設定でマイクを許可してください）'); return; }
    const type = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(t => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || '';
    const rec = type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream);
    voice.rec = rec; voice.chunks = []; voice.started = Date.now();
    rec.ondataavailable = e => { if (e.data && e.data.size) voice.chunks.push(e.data); };
    rec.onstop = async () => {
      clearInterval(voice.timer); stream.getTracks().forEach(t => t.stop()); voice.rec = null;
      const blob = new Blob(voice.chunks, { type: rec.mimeType || type || 'audio/mp4' });
      if (blob.size < 1000) { voiceState('録音が短すぎました。もう一度お試しください'); return; }
      voiceState('文字にしています…');
      try {
        const dataUrl = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
        const body = await aiPost({ kind: 'voice_transcribe', audio: dataUrl }, 45000);
        const text = String(body.text || '').trim();
        if (!text) { voiceState('声を聞き取れませんでした。もう一度お試しください'); return; }
        voiceState(`聞き取った内容：${text}`);
        sendChat(text);
      } catch (e) { voiceState(`文字にできませんでした：${e.message}`); }
    };
    rec.start(1000);
    voice.timer = setInterval(() => { const sec = Math.round((Date.now() - voice.started) / 1000); voiceState(`録音中… ${sec}秒（最大90秒。終わったら「止めて送る」）`); if (sec >= 90 && voice.rec) voice.rec.stop(); }, 500);
    voiceState('録音中… 0秒');
  }
  async function sendChat(text) {
    const raw = String(text ?? (($('lvChatInput') || {}).value || '')).trim(); if (!raw) return;
    if ($('lvChatInput')) $('lvChatInput').value = '';
    ui.chat.push({ who: 'me', text: raw.slice(0, 600) + (raw.length > 600 ? '…' : '') });
    const store = E.normalizeStore(raw);
    // 店舗の宣言：前回部位から次の部位を判断し、その店舗のメニューを準備（AI不要・即時）
    if (store && raw.length <= 12 && /今日|きょう|行く|着いた|^本店$|^塩田/.test(raw)) {
      ui.store = store; ui.part = ''; ui.plan = null; resolvePlan();
      const a = analysis(), last = [...a.sessions].reverse().find(s => E.PARTS[s.part]);
      ui.chat.push({ who: 'coach', text: `${last ? `前回は${md(last.date)}の${E.PARTS[last.part]}。` : ''}今日は${E.storeLabel(store)}で${E.PARTS[ui.part]}です。${E.planStats(ui.plan, ui.minutes).text}を用意しました。ホームの「今日の筋トレを開始」ですぐ始められます。` });
      renderAll(); return;
    }
    if (/伸びて|成長|前回より|比較/.test(raw) && raw.length <= 30) { ui.chat.push({ who: 'coach', text: progressAnswer() }); renderAll(); return; }
    if (raw.length >= 200 && /あなたは|コーチ|ルール|プロンプト/.test(raw)) { writeCoach(c => { c.brief = raw.slice(0, 12000); c.plans = {}; }); ui.plan = null; ui.chat.push({ who: 'coach', text: '指示（プロンプト）を保存しました。今後のメニュー作成と相談に使います（設定画面で確認・変更できます）。' }); renderAll(); return; }
    const { active, plan } = currentPlanForChat();
    const btn = $('lvSend'); if (btn) { btn.disabled = true; btn.textContent = '確認中…'; }
    ui.thinking = Date.now(); ui.thinkingText = raw.slice(0, 40) + (raw.length > 40 ? '…' : '');
    renderCoach(); const tick = setInterval(() => { const el = $('lvThinking'); if (!ui.thinking) { clearInterval(tick); return; } if (el) el.innerHTML = `<span class="lv-spin" aria-hidden="true"></span>AIコーチが考えています… ${Math.round((Date.now() - ui.thinking) / 1000)}秒（受け取りました：「${h(ui.thinkingText)}」）`; }, 1000);
    const c = coach(), a = analysis();
    let res;
    try {
      if (!canAutoAi() && !ensureAiConsent()) throw new Error('AI送信を中止しました');
      const body = await aiPost({ kind: 'workout_chat', message: raw.slice(0, 600), active, store: plan.store, part: plan.part, minutes: plan.minutes, fatigue: ui.fatigue, pain: ui.pain, brief: c.brief,
        plan: { exercises: plan.exercises.map(e => ({ name: e.name, doneSets: e.doneSets || 0, sets: e.sets, restSec: e.restSec })) }, context: E.aiContext(a, plan.store, plan.part, c.prefs, c.profile, c.ratings) }, TIMEOUT.chat);
      let proposal = null;
      if (body.proposal && Array.isArray(body.proposal.exercises) && body.proposal.exercises.length) {
        const v = E.validatePlan({ exercises: body.proposal.exercises, summary: body.proposal.summary }, { ...plan, id: 'p', source: 'local', minutes: plan.minutes || 60 }, a, E.applyPreferenceChanges(c.prefs, body.preferenceChanges), c.profile, E.applyRatings(c.ratings, body.ratings));
        if (v) proposal = { target: active ? 'current' : (body.proposal.target || 'next'), summary: body.proposal.summary, exercises: v.exercises, plan: v };
      }
      // 保存するのは、本人の発言に出てきた種目の評価だけ（1回の発言で関係ない種目の評価を大量に保存しない）
      const said = E.normName(raw).toLowerCase(), mentioned = r => { const n = E.normName(r.exercise || '').toLowerCase(), k = E.normName(E.canonicalName(r.exercise || '')).toLowerCase(); return (n && said.includes(n)) || (k && said.includes(k)); };
      const ratingsIn = Array.isArray(body.ratings) ? body.ratings : [], ratingsKept = ratingsIn.filter(mentioned);
      // 刻みの話はアプリの設定（プレートの刻み）で扱う。AIが細かい刻みを「好み」として保存しない
      const prefsKept = (Array.isArray(body.preferenceChanges) ? body.preferenceChanges : []).filter(p => !(p.type === 'note' && /刻み/.test(String(p.value || ''))));
      res = { reply: body.reply || '確認しました。', proposal, ratings: ratingsKept, prefs: prefsKept };
      if (/刻み/.test(raw)) res.reply += `\n重量の刻みは設定で決めています。今の設定：プレート式・バーベルは${c.prefs.stores[ui.store]?.plateStep || c.prefs.plateStep}kg刻み（変更は 設定 → プレート式・バーベルの重量の刻み）。`;
    } catch (error) {
      const l = E.localChat(raw, active ? { ...plan, exercises: plan.exercises.map(e => ({ ...e })) } : plan, c.prefs);
      res = { reply: `（AIに接続できないため端末内で処理：${error.message}）\n${l.reply}`, proposal: l.plan ? { target: active ? 'current' : 'next', summary: '端末内の変更案', exercises: l.plan.exercises, plan: l.plan } : null, ratings: l.ratings, prefs: l.preferenceChanges };
    }
    if (res.ratings.length || res.prefs.length) {
      writeCoach(cc => { cc.ratings = E.applyRatings(cc.ratings, res.ratings); cc.prefs = E.applyPreferenceChanges(cc.prefs, res.prefs); cc.plans = {}; });
      res.reply += `\n保存しました：${[...res.ratings.map(r => `${r.exercise}（${{ effect: '効き方', pain: '痛み', preference: '好み', equipment: '設備', priority: '優先度' }[r.aspect] || r.aspect}）`), ...res.prefs.map(p => `${p.value}`)].join('、')}`;
      if (!active) ui.plan = null;
    }
    ui.thinking = 0;
    ui.proposal = res.proposal;
    ui.chat.push({ who: 'coach', text: res.reply + (res.proposal ? '\n変更案を下に表示しました。「反映する」で反映します。' : '') });
    if (btn) { btn.disabled = false; btn.textContent = '送信'; }
    renderAll();
  }
  function applyProposal() {
    const p = ui.proposal; if (!p) return;
    const active = readActive();
    if (active && p.target === 'current') {
      mutate(s => {
        const done = s.exercises.filter(e => e.sets.some(x => x.done)); // 完了済みの種目・セットは変更しない
        const doneNames = new Set(done.map(e => e.name));
        const rest = p.exercises.filter(e => !doneNames.has(e.name)).map(e => E.sessionExercise(e));
        s.exercises = [...done, ...rest];
      }, true);
    } else {
      const plan = { ...p.plan, source: 'chat' }, a = analysis();
      plan.basedOnSessions = a.totalSessions; plan.basedOnLastDate = a.lastSession ? a.lastSession.date : null;
      writeCoach(c => { c.plans[planKey(plan.store, plan.part)] = plan; });
      ui.store = plan.store; ui.part = plan.part; ui.plan = plan;
    }
    ui.proposal = null; ui.chat.push({ who: 'coach', text: '変更を反映しました。' });
    renderAll();
  }

  /* ---------- 設定（本人の管理条件） ---------- */
  function renderSettings() {
    const root = $('trainSettingsRoot'); if (!root) return;
    const c = coach(), p = c.profile, eq = E.STORE_EQUIPMENT;
    const aspects = { effect: '効き方', pain: '痛み', preference: '好み', equipment: '設備', priority: '優先度' };
    const savedChoices=Object.entries(c.exerciseChoices||{}).flatMap(([key,rules])=>{
      const [store,part]=key.split(':');
      return rules.map((r,i)=>`<p>${h(E.storeLabel(store))}・${h(E.PARTS[part])}<br>${r.from?h(r.from)+' → ':'追加　'}${h(r.to)}
        <button class="lv-mini" data-act="forgetChoice" data-v="${h(key)}" data-i="${i}">次回の指定を解除</button></p>`);
    });
    root.innerHTML = `${savedChoices.length?`<div class="lv-card"><h3>次回からも使う種目</h3>${savedChoices.join('')}</div>`:''}<div class="lv-card"><button class="lv-mini" data-act="exportwork">バックアップを書き出す</button><details><summary>主力種目を選ぶ</summary><p>時間調整の際に優先して残します。</p>${Object.entries(E.PARTS).map(([k,label])=>`<details><summary>${h(label)}</summary>${E.CATALOG.filter(e=>e.part===k).map(e=>`<label class="lv-core"><input type="checkbox" data-core="${k}" value="${h(e.name)}" ${(c.prefs.coreByPart?.[k] ?? (k==='legs'?['スクワット','レッグプレス','レッグエクステンション']:[])).includes(e.name)?'checked':''}>${h(e.name)}</label>`).join('')}</details>`).join('')}</details></div><div class="lv-card"><h3>本人のプロフィール</h3><p class="lv-muted small">AIコーチが毎回参照します。訂正すると次のメニューから反映します。</p>
      <div class="lv-grid2"><label>年齢<input data-pf="age" type="number" inputmode="numeric" value="${p.age ?? ''}"></label><label>身長cm<input data-pf="heightCm" type="number" inputmode="decimal" value="${p.heightCm ?? ''}"></label>
      <label>減量開始時体重kg<input data-pf="startWeight" type="number" inputmode="decimal" value="${p.startWeight ?? ''}"></label><label>最終目標体重kg<input data-pf="goalWeight" type="number" inputmode="decimal" value="${p.goalWeight ?? ''}"></label>
      <label>通常の時間（分）<input data-pf="minutes" value="${h((p.minutes || []).join('〜'))}"></label><label>基本の総セット数<input data-pf="setsTarget" value="${h((p.setsTarget || []).join('〜'))}"></label></div>
      <label>目的<input data-pf="goal" value="${h(p.goal)}"></label><label>頻度<input data-pf="frequency" value="${h(p.frequency)}"></label>
      <label>ローテーション（胸→背中→肩→脚→腕）<input data-pf="rotation" value="${h((p.rotation || []).map(x => E.PARTS[x]).join('→'))}"></label>
      <label>既往・痛み（1行1件）<textarea data-pf="injuries">${h((p.injuries || []).join('\n'))}</textarea></label>
      <label>除外する種目（1行1件）<textarea data-pf="excluded">${h((p.excluded || []).join('\n'))}</textarea></label>
      <label>プレート式・バーベルの重量の刻み（ジムにある一番小さいプレートで決まる）<select data-pf="plateStep">${[2.5, 5, 10, 20].map(v => `<option value="${v}" ${c0().prefs.plateStep === v ? 'selected' : ''}>${v}kg</option>`).join('')}</select></label>
      <p class="lv-muted small">ピン式のマシン（重りを差し替える機械）は細かく刻めるので、この設定は使いません。</p>
      <label class="lv-check-row"><input type="checkbox" data-pf="restTimer" ${p.restTimer !== false ? 'checked' : ''}> セット完了時にレストタイマーを使う</label>
      <button type="button" class="lv-primary" data-act="saveprofile">プロフィールを保存</button></div>
      <div class="lv-card"><h3>種目の評価（${c.ratings.length}件）</h3><p class="lv-muted small">効き方・痛み・好み・設備を別々に保存します。AIコーチとの会話でも自動で追加・更新されます。</p>
      ${c.ratings.map((r, i) => `<div class="lv-rating"><div><b>${h(r.exercise)}</b>［${h(aspects[r.aspect] || r.aspect)}］<div class="lv-muted small">${h(r.note || r.value)}</div></div><button type="button" class="lv-mini" data-act="delrating" data-i="${i}">削除</button></div>`).join('')}
      <div class="lv-add-row"><input id="lvRatingEx" placeholder="種目名"><select id="lvRatingAspect">${Object.entries(aspects).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>
      <input id="lvRatingNote" placeholder="内容（例：胸に効く／肘が痛む）"><button type="button" class="sub" data-act="addrating">評価を追加</button></div>
      <div class="lv-card"><h3>店舗の設備</h3>${Object.entries(eq).map(([id, e]) => `<div><b>${E.storeLabel(id)}</b><label>プレート刻み<select data-gym="${id}">${[0,2.5,5,10,20].map(n=>`<option value="${n}" ${(c.prefs.stores[id].plateStep||0)===n?'selected':''}>${n?n+' kg':'共通設定'}</option>`).join('')}</select></label>
        <details><summary>この店舗で使えない種目</summary>${E.SEARCH_CATALOG.map(x=>`<label class="lv-core"><input type="checkbox" data-missing="${id}" value="${h(x.name)}" ${c.prefs.stores[id].missing.includes(x.name)?'checked':''}>${h(x.name)}</label>`).join('')}</details><div class="lv-muted small">${h(e.notes.join('／'))}${c.prefs.stores[id].missing.length ? `／本人申告でなし：${h(c.prefs.stores[id].missing.join('、'))}` : ''}</div></div>`).join('')}
      <p class="lv-muted small">ダンベルは本店・塩田店で共通、マシン・ケーブル・プレート式は店舗・機器ごとに重量を管理します。</p></div>
      <div class="lv-card"><h3>AIコーチへの指示（任意）</h3><p class="lv-muted small">以前のコーチと決めた指示があれば保存できます。毎回貼る必要はありません。</p><textarea id="lvBrief" maxlength="12000">${h(c.brief)}</textarea><button type="button" class="sub" data-act="savebrief">指示を保存</button></div>`;
  }
  function saveProfile() {
    const get = k => document.querySelector(`[data-pf="${k}"]`);
    const range = v => String(v || '').split(/[〜~\-－, ]+/).map(Number).filter(Number.isFinite).slice(0, 2);
    const partMap = Object.fromEntries(Object.entries(E.PARTS).map(([k, v]) => [v, k]));
    writeCoach(c => {
      c.profile = { ...c.profile, age: +get('age').value || null, heightCm: +get('heightCm').value || null, startWeight: +get('startWeight').value || null, goalWeight: +get('goalWeight').value || null,
        minutes: range(get('minutes').value), setsTarget: range(get('setsTarget').value), goal: get('goal').value.trim(), frequency: get('frequency').value.trim(),
        rotation: get('rotation').value.split(/[→>、, ]+/).map(x => partMap[x.trim()]).filter(Boolean), injuries: get('injuries').value.split('\n').map(x => x.trim()).filter(Boolean),
        excluded: get('excluded').value.split('\n').map(x => x.trim()).filter(Boolean), restTimer: get('restTimer').checked };
      if (get('plateStep')) c.prefs = { ...(c.prefs || {}), plateStep: +get('plateStep').value };
      for(const plan of Object.values(c.plans)) if(!plan.edited) plan.refreshRequired=true;
    });
    ui.plan = null; toast('プロフィールを保存しました'); renderAll();
  }

  /* ---------- 操作 ---------- */
  function openTab(id) { const label = { home: 'ホーム', train: '筋トレ', history: '履歴', aicoach: 'AIコーチ', settings: '設定' }[id]; const tab = [...document.querySelectorAll('.tab')].find(x => x.textContent.includes(label)); if (typeof show === 'function' && tab) show(id, tab); }
  function onClick(ev) {
    const btn = ev.target.closest('[data-act]'); if (!btn) return;
    const scope = btn.closest('#trainRoot, #trainHomeCard, #historyRoot, #coachRoot, #trainSettingsRoot'); if (!scope) return;
    const act = btn.dataset.act, v = btn.dataset.v;
    const exEl = btn.closest('[data-ei]'), setEl = btn.closest('tr[data-si]');
    const ei = exEl ? +exEl.dataset.ei : -1, si = setEl ? +setEl.dataset.si : -1;
    const replan = () => { ui.plan = null; ui.result = null; resolvePlan(); renderAll(); };
    switch (act) {
      case 'forgetChoice':
        writeCoach(c=>{
          c.exerciseChoices?.[v]?.splice(Number(btn.dataset.i),1);
          const saved=c.plans[v];
          if(saved&&!saved.edited) saved.refreshRequired=true;
        });
        renderSettings();
        toast('次回の指定を解除しました');
        break;
      case 'exportwork': exportData(); break;
      case 'park': {
        const s=readActive(); if (!s) break;
        s.pausedAt=Date.now();
        writeCoach(c=>{ c.parked=[...(c.parked||[]).filter(x=>x.id!==s.id),s]; });
        clearActive(); localStorage.removeItem(restKey());
        ui.finishing=false; ui.editMode=false; ui.part=''; ui.plan=null; ui.pain=''; ui.fatigue=null;
        writeCoach(c=>{c.today=null;}); renderAll(false); window.scrollTo(0,0); break;
      }
      case 'unpark': {
        const c=coach(), s=c.parked?.find(x=>x.id===v);
        if (!s || readActive() || c.finishedIds.includes(v)) break;
        if (s.pausedAt) s.pausedMs=(s.pausedMs||0)+Math.max(0,Date.now()-s.pausedAt);
        delete s.pausedAt;
        saveActive(s,true);
        writeCoach(d=>{ d.parked=d.parked.filter(x=>x.id!==v); d.activeClearedAt=''; });
        ui.editMode=false; ui.finishing=false; ui.result=null; renderAll(false); focusCurrentSet(); break;
      }
      case 'resumeFocus': focusCurrentSet(); break;
      case 'gotoEx': $('trainRoot').querySelector('.lv-ex[data-ei="'+Number(v)+'"]')?.scrollIntoView({block:'center'});break;
      case 'growth': growth();break;
      case 'sound': {
        const k=storageKey('restSound'),on=localStorage.getItem(k)!=='on';
        localStorage.setItem(k,on?'on':'off');if(on)enableBell();btn.textContent='休憩音 '+(on?'ON':'OFF');break;
      }
      case 'busy': {
        const a=readActive();if(!a)break;
        const pending=e=>e.sets.some(x=>!x.done),i=a.exercises.findIndex(pending);
        if(i<0)break;
        const cur=a.exercises[i],same=e=>e.equip===cur.equip&&(['cable','smith'].includes(cur.equip)||e.name===cur.name);
        const j=a.exercises.findIndex((e,k)=>k>i&&pending(e)&&!same(e));
        if(j<0){toast('別の器具の未完了種目がありません');break}
        mutate(st=>{
          const moved=st.exercises.splice(i,j-i);
          let at=i+1;
          while(at<st.exercises.length&&st.exercises[at].equip===st.exercises[i].equip&&['dumbbell','cable'].includes(st.exercises[i].equip))at++;
          st.exercises.splice(at,0,...moved);
        },true);
        focusCurrentSet();toast('順番を変更。完了済みセットは保持しています');break;
      }
      case 'quickdone': {
        currentRow()?.querySelector('.lv-check')?.click();
        focusCurrentSet();
        break;
      }
      case 'number':
      case 'step': {
        const field=btn.dataset.field;
        const input=currentRow()?.querySelector(`input[data-f="${field}"]`);
        if(!input) break;
        if(act==='number'||input.value===''){
          input.scrollIntoView({block:'center'});input.focus({preventScroll:true});input.select();break;
        }
        const step=field==='weight'?2.5:1;
        input.value=String(Math.max(field==='weight'?0:1,Number(input.value)+Number(v)*step));
        input.dispatchEvent(new Event('input',{bubbles:true}));
        break;
      }
      case 'jump': (document.querySelector('#trainRoot tr.lv-current') || $('lvFocus'))?.scrollIntoView({block:'center'}); break;
      case 'prepareToday': $('trainRoot').querySelector('[data-act=part][data-v="'+v+'"]')?.click();break;
      case 'todayLog': openTab('history'); break;
      case 'calendar': calendar(Number(v)||0);break;
      case 'guide': guide(v);break;
      case 'studio': if(v==='stats')progressSheet();else if(v==='map')recoverySheet();else routines();break;
      case 'effort': effortSheet(ei,si);break;
      case 'quickadd': chooseExercise(-1); break;
      case 'chooseSwap': chooseExercise(ei); break;
      case 'report': {
        const s=ui.result.session,m=s.summary;
        const report=[s.date,E.storeLabel(s.store),E.PARTS[s.part]+'トレ',fmtTime(s.startedAt)+'〜'+fmtTime(s.finishedAt),m.minutes+'分',m.totalSets+'セット（準備'+m.warmupSets+'・本'+m.mainSets+'）',m.totalReps+'回',m.calories?'推定活動消費 '+m.calories.extra+' kcal':'活動消費未算出'].join('　');
        (async()=>{try{await navigator.clipboard.writeText(report);toast('減量管理用にコピーしました');}catch{window.prompt('記録をコピー',report);}})(); break;
      }
      case 'store': ui.store = v; if (ui.part) writeCoach(c => { c.today = { date: today(), part: ui.part, store: v }; }); replan(); if (ui.plan) toast(`${E.storeLabel(v)}・${E.PARTS[ui.part]}のメニューに切り替えました`); break;
      case 'part': ui.part = v; writeCoach(c => { c.today = { date: today(), part: v, store: ui.store || c.lastStore || 'honten' }; }); replan(); break;
      case 'minutes': ui.minutes = +v; replan(); break;
      case 'fatigue': ui.fatigue = ui.fatigue === +v ? null : +v; replan(); break;
      case 'start': ui.pain = ($('lvPainInput') || {}).value ?? ui.pain; startSession(); break;
      case 'tohome': ui.result = null; ui.plan = null; renderAll(false); window.scrollTo({ top: 0 }); break;
      case 'airetry': case 'airedo': {
        const p = ui.plan; if (!p) break;
        if ((p.edited || p.source === 'chat' || p.source === 'import') && !confirm('今のメニュー（編集・相談・貼り付けの変更）を、AIコーチが作る新しいメニューに置き換えます。よろしいですか？')) break;
        const d = defaults(); ui.aiState[ui.planKey] = {}; aiPlan(true, localPlan({ ...d, store: p.store, part: p.part, minutes: ui.minutes || p.minutes || d.minutes }), ui.planKey); break; }
      case 'aiswitch': { const k = planKey(ui.plan.store, ui.plan.part), np = ui.aiPending[k]; if (!np) break; delete ui.aiPending[k]; writeCoach(c => { c.plans[k] = np; }); ui.plan = np; renderAll(); toast('AIコーチのメニューに切り替えました'); break; }
      case 'aikeep': { delete ui.aiPending[planKey(ui.plan.store, ui.plan.part)]; renderStatus(); break; }
      case 'pup': case 'pdown': case 'pdel': {
        const p = JSON.parse(JSON.stringify(ui.plan)), i = +btn.dataset.i;
        if (act === 'pdel') p.exercises.splice(i, 1); else { const j = act === 'pup' ? i - 1 : i + 1; if (j < 0 || j >= p.exercises.length) break; [p.exercises[i], p.exercises[j]] = [p.exercises[j], p.exercises[i]]; }
        p.source = p.source === 'local' ? 'chat' : p.source; ui.plan = p; const a = analysis(); ui.plan.basedOnSessions = a.totalSessions; ui.plan.basedOnLastDate = a.lastSession ? a.lastSession.date : null;
        writeCoach(c => { c.plans[planKey(ui.plan.store, ui.plan.part)] = ui.plan; }); renderAll(); break;
      }
      case 'addex': addExercise(); break;
      case 'done': {
        if(localStorage.getItem(storageKey('restSound'))==='on')enableBell();
        const s = mutate(st => { const x = st.exercises[ei].sets[si]; x.done = !x.done; x.doneAt = x.done ? appNowIso() : null; const nx = st.exercises[ei].sets[si + 1]; if (x.done && nx && !nx.done && (nx.weight === null || nx.weight === undefined) && x.type === nx.type) nx.weight = x.weight; });
        if (!s) break;
        const x = s.exercises[ei].sets[si];
        setEl.classList.toggle('done', x.done); btn.textContent = x.done ? '✓' : ''; btn.setAttribute('aria-pressed', x.done);
        if (x.done && x.type !== 'warmup') { try { const pr = E.prCheck(E.bestsFor(analysis(), s.store, s.exercises[ei].name), x.weight, x.reps); if (pr) { toast(`🏆 自己ベスト更新！ ${pr.join('／')}`); setEl.classList.add('pr'); } } catch (err) {} }
        if (x.done) { startRest(s.exercises[ei].restSec || 90); const nx = setEl.nextElementSibling; const w = nx && nx.querySelector('[data-f="weight"]'); if (w && !w.value && x.weight !== null) w.value = x.weight; }

        if (s.exercises[ei].sets.every(t => t.done)) { exEl.classList.add('done'); }
        break;
      }
      case 'editmode': ui.editMode = !ui.editMode; renderAll(); break;
      case 'settype': edit((t) => { const x = t.exercises[ei].sets[si]; x.type = x.type === 'warmup' ? 'main' : 'warmup'; x.style=null; }); break;
      case 'addwarm': edit((t, live) => { const e = t.exercises[ei]; const first = e.sets.find(x => x.type === 'main'); const at = e.sets.filter(x => x.type === 'warmup').length; e.sets.splice(at, 0, blankSet(live, 'warmup', first && first.weight ? Math.round(first.weight * 0.6 / 5) * 5 || null : null, 10)); }); break;
      case 'addmain': edit((t, live) => { const e = t.exercises[ei]; const last = [...e.sets].reverse().find(x => x.type === 'main') || {}; e.sets.push(blankSet(live, 'main', last.weight ?? null, last.reps ?? 10)); }); break;
      case 'delset': edit((t) => { const e = t.exercises[ei]; const idx = [...e.sets.keys()].reverse().find(i => !e.sets[i].done); if (idx !== undefined) e.sets.splice(idx, 1); else toast('完了済みのセットは削除できません（チェックを外してから削除）'); }); break;
      case 'detail': edit((t) => { t.exercises[ei].showDetail = !t.exercises[ei].showDetail; }); break;
      case 'toggleex': if (readActive()) mutate(st => { const e = st.exercises[ei]; const all = e.sets.length && e.sets.every(x => x.done); e.collapsed = !(e.collapsed ?? all); }, true); break;
      case 'up': case 'down': edit((t) => { const j = act === 'up' ? ei - 1 : ei + 1; if (j < 0 || j >= t.exercises.length) return; [t.exercises[ei], t.exercises[j]] = [t.exercises[j], t.exercises[ei]]; }); break;
      case 'delex': { const s = readActive(); if (s && s.exercises[ei].sets.some(x => x.done) && !confirm('完了済みのセットがある種目です。削除するとこの種目の記録も消えます。削除しますか？')) break; edit((t, live) => { const [gone] = t.exercises.splice(ei, 1); if (!live && gone) t.removed = [...new Set([...(t.removed || []), gone.name])]; }); break; }
      case 'rename': { const cur = (readActive() || ui.plan).exercises[ei]; const name = prompt('種目名を変更（別の種目に変える場合も入力）', cur.name); if (name && name.trim()) edit((t) => { const e = t.exercises[ei]; e.name = name.trim().slice(0, 40); e.equip = E.equipOf(e.name); }); break; }
      case 'lr': edit((t, live) => { const e = t.exercises[ei]; e.lr = !e.lr; if (e.lr) e.sets = e.sets.flatMap(x => x.side ? [x] : [{ ...x, side: '左' }, { ...x, id: Math.random().toString(36).slice(2), side: '右', done: false, doneAt: null }]); else e.sets = e.sets.filter(x => x.side !== '右' || x.done).map(x => ({ ...x, side: x.done ? x.side : '' })); }); break;
      case 'swapex': {
        const cur = (readActive() || ui.plan).exercises[ei]; if (!cur || cur.sets.some(x => x.done)) break;
        const active = readActive(), store = (active || ui.plan).store, c = coach();
        const nx = E.swapExercise(analysis(), store, cur.name, v, { fatigue: ui.fatigue });
        edit((t, live) => { t.exercises[ei] = live ? E.sessionExercise(nx) : nx; if (!live) t.removed = [...new Set([...(t.removed || []), cur.name])]; });
        writeCoach(cc => { cc.swaps = [...(cc.swaps || []), { date: today(), store, from: cur.name, to: v }].slice(-50); });
        toast(`「${cur.name}」を「${v}」に入れ替えました`); break; }
      case 'keepex': edit(t => { t.exercises[ei].stallDismissed = true; }); break;
      case 'voice': toggleVoice(); break;
      case 'sgadd': {
        const p = ui.plan; if (!p || readActive()) break;
        const c = coach(), list = E.suggestNew(analysis(), p.store, p.part, p.exercises.map(e => e.name), { prefs: c.prefs, profile: c.profile, ratings: c.ratings });
        const o = list.find(x => x.name === v); if (!o) break;
        const nx = E.newExercise(analysis(), p.store, v, `コーチの提案で追加：${o.reason}`, { fatigue: ui.fatigue });
        edit(t => { const i = o.replaces && !btn.dataset.keep ? t.exercises.findIndex(e => e.name === o.replaces) : -1; if (i >= 0) { t.removed = [...new Set([...(t.removed || []), o.replaces])]; t.exercises[i] = nx; } else t.exercises.push(nx); });
        toast(`「${v}」を${o.replaces && !btn.dataset.keep ? `「${o.replaces}」と入れ替えました` : 'メニューに追加しました'}`); break; }
      case 'sgskip': { const p = ui.plan; if (!p) break; const key = `${today()}|${p.store}|${p.part}`; writeCoach(c => { c.suggestSkip = c.suggestSkip || {}; c.suggestSkip[key] = [...new Set([...(c.suggestSkip[key] || []), v])]; Object.keys(c.suggestSkip).filter(k => !k.startsWith(today())).forEach(k => delete c.suggestSkip[k]); }); renderAll(); break; }
      case 'restedit': { const cur = (readActive() || ui.plan).exercises[ei]; const sec = prompt('この種目のレスト（秒）', cur.restSec); if (sec && +sec > 0) edit((t) => { t.exercises[ei].restSec = Math.min(600, Math.round(+sec)); }); break; }
      case 'restpause': { const r = readRest(); if (!r) break; if (r.pausedLeft != null) { r.endAt = Date.now() + r.pausedLeft * 1000; r.pausedLeft = null; } else r.pausedLeft = restLeft(r); localStorage.setItem(restKey(), JSON.stringify(r)); renderRest(); break; }
      case 'restminus': { const r=readRest();if(!r)break;if(restLeft(r)<=30){stopRest();break} if(r.pausedLeft!=null) r.pausedLeft-=30;else r.endAt-=30000;localStorage.setItem(restKey(),JSON.stringify(r));renderRest();break; }
      case 'restplus': { const r = readRest(); if (!r) break; if (r.pausedLeft != null) r.pausedLeft += 30; else r.endAt += 30000; localStorage.setItem(restKey(), JSON.stringify(r)); renderRest(); break; }
      case 'restskip': stopRest(); break;
      case 'finish': ui.finishing = !ui.finishing; renderAll(); if (ui.finishing && $('lvFinish')) $('lvFinish').scrollIntoView({ block: 'start' }); break;
      case 'ffatigue': ui.finishFatigue = +v; document.querySelectorAll('[data-act="ffatigue"]').forEach(b => b.classList.toggle('on', b.dataset.v === v)); break;
      case 'save': finishSession('save'); break;
      case 'discard': finishSession('discard'); break;
      case 'histopen': ui.hist.open = ui.hist.open === v ? '' : v; renderHistory(); break;
      case 'seed': registerConfirmed(); break;
      case 'body': { const tab = [...document.querySelectorAll('.tab')].find(x => x.textContent.includes('履歴')); if (typeof openRecordMode === 'function') openRecordMode('body', tab); break; }
      case 'quick': sendChat(v); break;
      case 'send': sendChat(); break;
      case 'applyprop': applyProposal(); break;
      case 'dropprop': ui.proposal = null; renderCoach(); break;
      case 'saveprofile': saveProfile(); break;
      case 'delrating': writeCoach(c => { c.ratings = c.ratings.filter((r, i) => i !== +btn.dataset.i); c.plans = {}; }); ui.plan = null; renderSettings(); break;
      case 'addrating': { const ex = ($('lvRatingEx') || {}).value || '', note = ($('lvRatingNote') || {}).value || ''; if (!ex.trim()) break; writeCoach(c => { c.ratings = E.applyRatings(c.ratings, [{ exercise: ex.trim(), aspect: $('lvRatingAspect').value, value: 'note', note: note.trim() }]); c.plans = {}; }); ui.plan = null; renderSettings(); break; }
      case 'savebrief': writeCoach(c => { c.brief = ($('lvBrief') || {}).value.trim().slice(0, 12000); c.plans = {}; }); ui.plan = null; toast('指示を保存しました'); break;
    }
  }
  function addExercise() {
    const typed = (($('lvAddName') || {}).value || '').trim().slice(0, 40), name = typed || ($('lvAddSel') || {}).value;
    if (!name) return;
    const active = readActive(), store = active ? active.store : ui.store, a = analysis(), ref = E.latestFor(a, store, name), stat = ref.exposure ? { last: ref.exposure } : null;
    const lastMain = stat ? stat.last.main : [];
    const entry = E.exactEntry(name) || E.guessEntry(name);
    const ex = { name, part: entry ? entry.part : ui.part, equip: E.equipOf(name), restSec: E.REST[store][E.kindOf(name)], reason: stat ? `前回：${E.formatSets(stat.last.sets)}` : '追加した種目。準備セットで重量を確認してください。', last: stat ? E.formatSets(stat.last.sets) : '', isNew: !stat,
      sets: lastMain.length ? lastMain.map(s => ({ type: 'main', weight: s.weight, reps: s.reps })) : [{ type: 'warmup', weight: null, reps: 10 }, ...[0, 1, 2].map(() => ({ type: 'main', weight: null, reps: entry ? entry.reps[0] : 10 }))] };
    if (active) mutate(s => { s.exercises.push(E.sessionExercise(ex)); }, true);
    else edit(t => { t.exercises.push({ ...ex, id: Math.random().toString(36).slice(2), atStore: true }); });
    toast(`「${name}」を追加しました`);
  }
  function onInput(ev) {
    const t = ev.target;
    if (t.dataset.gym || t.dataset.missing) {
      const id=t.dataset.gym||t.dataset.missing;
      writeCoach(c=>{
        const gym=c.prefs.stores[id];
        if (t.dataset.gym) gym.plateStep=Number(t.value)||null;
        else {
          gym.missing=gym.missing.filter(n=>n!==t.value);
          if(t.checked) {gym.missing.push(t.value); gym.available=gym.available.filter(n=>n!==t.value);}
        }
        for(const plan of Object.values(c.plans)) if(plan.store===id&&!plan.edited) plan.refreshRequired=true;
      });
      if(ui.store===id&&!ui.plan?.edited) ui.plan=null;
      toast('店舗設定を保存しました。次の作成から適用します'); return;
    }
    if (t.dataset.core) {
      const k=t.dataset.core, names=Array.from(document.querySelectorAll('[data-core="'+k+'"]:checked'),x=>x.value);
      writeCoach(c=>{ c.prefs.coreByPart={...c.prefs.coreByPart,[k]:names}; for(const plan of Object.values(c.plans)) if(plan.part===k&&!plan.edited) plan.refreshRequired=true; });
      if (ui.part===k&&!ui.plan?.edited) ui.plan=null;
      toast('主力種目を保存しました。次の作成から優先します'); return;
    }
    if (t.id === 'lvPainInput') { ui.pain = t.value; return; }
    if (t.dataset && t.dataset.hf) { ui.hist[t.dataset.hf] = t.value; renderHistory(); const q = $('lvHistQ'); if (t.id === 'lvHistQ' && q) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); } return; }
    if (t.id === 'lvGraphEx') { ui.graphEx = t.value; renderHistory(); return; }
    if (!t.dataset || !t.dataset.f) return;
    const exEl = t.closest('[data-ei]'), setEl = t.closest('tr[data-si]'); if (!exEl || !setEl) return;
    edit(s => { const x = s.exercises[+exEl.dataset.ei].sets[+setEl.dataset.si]; const f = t.dataset.f; x[f] = f === 'memo' ? t.value : (t.value === '' ? null : +t.value); }, false);
  }

  /* ---------- 公開API・起動 ---------- */
  window.WorkoutUI = {
    open() { openTab(readActive() ? 'train' : 'home'); },
    render: () => renderAll(), renderHome, renderTrain, renderHistory, renderCoach, renderSettings,
    onShow(id) {
      if (id === 'home' || id === 'train') { const root = $('trainRoot'), target = $(id); if (root && target && root.parentElement !== target) target.appendChild(root); renderHome(); renderTrain(); return; } if (id === 'history') renderHistory(); if (id === 'aicoach') renderCoach(); if (id === 'settings') renderSettings(); },
    onDataChanged() {
      autoRegister();
      try { cleanBadNotes(); } catch (e) {}
      if (!ui.autoOpened && readActive()) { ui.autoOpened = true; renderAll(false); return; }
      const focused = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
      if (focused || ui.renderedFor === signature()) return;
      const act = readActive();
      // 実施中の画面を表示している間は、同期・確定実績の登録などで画面全体を作り直さない（入力中の画面が動かないように）
      if (act && $('lvLiveHead')) { ui.renderedFor = signature(); renderProgress(act); renderSaveState(act); return; }
      if (!readActive() && !ui.result) ui.plan = null;
      renderAll();
    },
    _ui: ui
  };
  document.addEventListener('click', onClick);
  document.addEventListener('input', onInput);
  document.addEventListener('change', ev => { if (ev.target && (ev.target.dataset.hf || ev.target.id === 'lvGraphEx')) onInput(ev); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') renderRest(); }); // 復帰時は実時刻から残りを再計算
  window.addEventListener('online', () => { const s = readActive(); if (s) saveActive(s, true); });
  window.addEventListener('pagehide', () => { const s = readActive(); if (s) { clearTimeout(mirrorTimer); writeCoach(c => { c.active = s; }); } });
  { const root = $('trainRoot'), home = $('home'); if (root && home) home.appendChild(root); } // 起動時はホームに同じ画面を表示
  renderHome(); renderTrain();
  if (readActive()) ui.autoOpened = true;
})();
