/* Shifly シフト提出・シフト作成の Firebase(Firestore)版。
 * staff-core.js / admin-core.js から読み込まれ、これまでGAS(スプレッドシート)に送っていた
 * 次の操作を、Firestoreで処理します(画面側のコードはそのまま動きます)。
 *   スタッフ: シフト提出・休み希望・削除・全削除・確定シフトの閲覧
 *   管理者  : シフト作成(保存・確定・削除)、提出の解除(期間・日付)
 * ログインはこれまでどおりGAS(パスワード照合)で行い、GASが発行した「カスタムトークン」で
 * Firebaseにサインインします。
 * 他のGAS(給与・定時報告・従業員評価・レジのシフト連携など)が使うスプレッドシートには、
 * 保存のたびに裏で同じ内容を書き戻します(失敗した分は次回の起動時に再送します)。 */

const V = '13.3.0';
const SDK = 'https://www.gstatic.com/firebasejs/' + V + '/';
const [{ initializeApp }, A, F] = await Promise.all([
  import(SDK + 'firebase-app.js'),
  import(SDK + 'firebase-auth.js'),
  import(SDK + 'firebase-firestore.js'),
]);

let app, auth, db, ctx = { gas: null, getModes: () => [], site: 'staff' };
let authReadyP = null;

export function init(opts) {
  ctx = Object.assign(ctx, opts);
  if (app) return;
  app = initializeApp(opts.config);
  auth = A.getAuth(app);
  authReadyP = new Promise((ok) => { const off = A.onAuthStateChanged(auth, () => { off(); ok(); }); });
  try {
    db = F.initializeFirestore(app, {
      experimentalAutoDetectLongPolling: true,
      localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }),
    });
  } catch (e) {
    db = F.initializeFirestore(app, { experimentalAutoDetectLongPolling: true, localCache: F.memoryLocalCache() });
  }
  flushQueue().catch(() => {});
}

/* ---------- ログイン ---------- */
export async function signIn(token) {
  await authReadyP;
  if (ctx.site === 'admin') { try { await A.setPersistence(auth, A.browserSessionPersistence); } catch (e) {} }
  await A.signInWithCustomToken(auth, token);
}
export async function signedIn() { await authReadyP; return !!auth.currentUser; }
export async function signOutFb() { try { await authReadyP; await A.signOut(auth); } catch (e) {} }

/* ---------- 共通 ---------- */
const pad2 = (n) => String(n).padStart(2, '0');
const col = (n) => F.collection(db, n);
const docRef = (n, id) => F.doc(db, n, id);
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
const pkOfDate = (d) => d.slice(0, 7) + '-' + (Number(d.slice(8, 10)) <= 15 ? 'first' : 'second');
const halfId = (pk, staffId) => pk + '~' + staffId;
const monthPks = (y, m) => [`${y}-${pad2(m)}-first`, `${y}-${pad2(m)}-second`];
const lastDayOf = (y, m) => new Date(y, m, 0).getDate();
const periodRange = (pk) => {
  const [y, m, h] = pk.split('-').map((x, i) => (i < 2 ? Number(x) : x));
  return h === 'first' ? [`${y}-${pad2(m)}-01`, `${y}-${pad2(m)}-15`] : [`${y}-${pad2(m)}-16`, `${y}-${pad2(m)}-${pad2(lastDayOf(y, m))}`];
};
// 提出期限(日本時間のその日の23:59:59)。前半=前月20日、後半=当月5日
function deadlineOf(pk) {
  const [y, m, h] = pk.split('-');
  const Y = Number(y), M = Number(m);
  return h === 'first' ? new Date(Date.UTC(Y, M - 2, 20, 14, 59, 59)) : new Date(Date.UTC(Y, M - 1, 5, 14, 59, 59));
}
const ymdOf = (d) => d.toISOString().slice(0, 10);

const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };

let _unl = null, _unlAt = 0;
async function getUnlocks(force) {
  if (!force && _unl && Date.now() - _unlAt < 15000) return _unl;
  const s = await F.getDoc(docRef('config', 'unlocks'));
  const d = s.exists() ? s.data() : {};
  _unl = { periods: d.periods || {}, dates: d.dates || {} };
  _unlAt = Date.now();
  return _unl;
}
const submittable = (date, unl) => !!(unl.dates[date] || unl.periods[pkOfDate(date)] || Date.now() <= deadlineOf(pkOfDate(date)).getTime());

const toShift = (staffId, date, d) => ({
  id: staffId + '_' + date, staffId, date,
  start: d.start || '', end: d.end || '', memo: d.memo || '', isDayOff: !!d.isDayOff,
});
function shiftsOfDoc(data) {
  const out = [];
  Object.keys(data.days || {}).forEach((date) => out.push(toShift(data.staffId, date, data.days[date])));
  return out;
}
const closedErr = () => new Error('submission_closed');
const wrapWrite = async (fn) => {
  try { return await fn(); } catch (e) {
    if (e && e.code === 'permission-denied') throw closedErr();
    throw e;
  }
};

/* ---------- スプレッドシートへの書き戻し(他のGASが読むため) ---------- */
// 保存のたびに「書き戻す予定」を端末に記録し、成功したら消します。途中でページを閉じても、
// 次に開いたときに再送されます(内容は送る直前にFirestoreから読み直すので、常に最新です)。
const QKEY = 'shifly_mirror_queue';
const SITE_ACTION = { staff: 'syncStaffHalf', admin: 'syncAssignedDay' };
const qRead = () => lsGet(QKEY) || [];
const qAdd = (it) => { const q = qRead(); if (!q.some((x) => x.key === it.key)) { q.push(it); lsSet(QKEY, q); } };
const qDone = (key) => lsSet(QKEY, qRead().filter((x) => x.key !== key));
async function buildMirrorPayload(it) {
  if (it.action === 'syncStaffHalf') {
    const s = await F.getDoc(docRef('half', halfId(it.pk, it.staffId)));
    const [startDate, endDate] = periodRange(it.pk);
    return { staffId: it.staffId, startDate, endDate, shifts: s.exists() ? shiftsOfDoc(s.data()) : [] };
  }
  const s = await F.getDoc(docRef('assignedDraft', it.date));
  return { date: it.date, items: s.exists() ? Object.values(s.data().items || {}) : [] };
}
async function mirrorSend(it) {
  try {
    await ctx.gas(it.action, await buildMirrorPayload(it));
    qDone(it.key);
    return true;
  } catch (e) { return false; }
}
async function flushQueue() {
  await authReadyP;
  if (!auth.currentUser) return; // ログインしていない間は送れない(ログイン後の次回起動で再送)
  for (const it of qRead().filter((x) => x.action === SITE_ACTION[ctx.site])) { await mirrorSend(it); }
}
const mirrorTimers = {};
function mirror(it) {
  qAdd(it);
  clearTimeout(mirrorTimers[it.key]);
  mirrorTimers[it.key] = setTimeout(() => mirrorSend(it), 1500);
}
const mirrorStaffHalf = (pk, staffId) => mirror({ key: 'half~' + pk + '~' + staffId, action: 'syncStaffHalf', pk, staffId });
const mirrorAssignedDate = (date) => mirror({ key: 'asg~' + date, action: 'syncAssignedDay', date });

/* ---------- 祝日・必要人数モードの表示用(GASへ問い合わせ、結果は端末に保存して次回から即表示) ---------- */
async function holidaysInRange(p) {
  const key = 'shifly_hol_' + p.startDate + '_' + p.endDate;
  const cached = lsGet(key);
  const fetchFresh = ctx.gas('getHolidaysInRange', p).then((v) => { lsSet(key, v); return v; });
  if (cached) { fetchFresh.catch(() => {}); return cached; }
  return fetchFresh;
}
function dayInfoFromCache(date) {
  const c = lsGet('shifly_dayinfo_' + date);
  if (c) return c;
  const wd = new Date(date + 'T00:00:00').getDay();
  return { modeId: wd === 0 || wd === 6 ? 'weekend' : 'weekday', isOverride: false, isHoliday: false, guess: true };
}
function buildRequiredMode(info) {
  const modes = ctx.getModes() || [];
  const mode = modes.find((m) => m.id === info.modeId) || modes.find((m) => m.id === 'weekday') || { id: info.modeId, name: '', hours: {} };
  return { modeId: mode.id, modeName: mode.name, hours: mode.hours || {}, isOverride: !!info.isOverride, isHoliday: !!info.isHoliday };
}
const _dayInfoAt = {};
function refreshDayInfo(date) {
  if (Date.now() - (_dayInfoAt[date] || 0) < 60000) return; // 同じ日は1分に1回だけ確認
  _dayInfoAt[date] = Date.now();
  ctx.gas('getEffectiveMode', { date }).then((r) => {
    const next = { modeId: r.modeId, isOverride: !!r.isOverride, isHoliday: !!r.isHoliday };
    const prev = lsGet('shifly_dayinfo_' + date);
    lsSet('shifly_dayinfo_' + date, next);
    if (!prev || prev.modeId !== next.modeId || prev.isOverride !== next.isOverride || prev.isHoliday !== next.isHoliday) {
      if (typeof window.onDayInfoUpdated === 'function') window.onDayInfoUpdated(date);
    }
  }).catch(() => {});
}

/* ---------- 読み取り ---------- */
async function monthDocs(pks) {
  const s = await F.getDocs(F.query(col('half'), F.where('pk', 'in', pks)));
  return s.docs.map((d) => d.data());
}

async function getSubmitPageData(p) {
  const y = Number(p.year), m = Number(p.month);
  const pks = monthPks(y, m);
  const prev = [];
  for (let i = 1; i <= 3; i++) { const d = new Date(y, m - 1 - i, 1); prev.push(...monthPks(d.getFullYear(), d.getMonth() + 1)); }
  const [docs, unl, hist] = await Promise.all([
    monthDocs(pks), getUnlocks(true),
    Promise.all(prev.map((pk) => F.getDoc(docRef('half', halfId(pk, p.staffId))))),
  ]);
  const counts = {};
  const prefix = `${y}-${pad2(m)}`;
  docs.forEach((d) => shiftsOfDoc(d).forEach((s) => {
    if (s.date.indexOf(prefix) !== 0) return;
    if (!counts[s.date]) counts[s.date] = { off: 0, work: 0 };
    if (s.isDayOff) counts[s.date].off += 1; else if (s.start && s.end) counts[s.date].work += 1;
  }));
  const cutoff = ymdOf(new Date(Date.UTC(y, m - 1 - 3, 1)));
  const mine = [];
  docs.filter((d) => String(d.staffId) === String(p.staffId)).forEach((d) => mine.push(...shiftsOfDoc(d)));
  hist.forEach((s) => { if (s.exists()) mine.push(...shiftsOfDoc(s.data())); });
  const myShifts = mine.filter((s) => s.date >= cutoff);
  const build = (pk) => {
    const dl = deadlineOf(pk);
    const unlocked = !!unl.periods[pk];
    return { periodKey: pk, deadline: ymdOf(dl), open: unlocked || Date.now() <= dl.getTime(), unlocked };
  };
  const start = `${prefix}-01`, end = `${prefix}-${pad2(lastDayOf(y, m))}`;
  return {
    myShifts, monthCounts: counts,
    status: { first: build(pks[0]), second: build(pks[1]) },
    unlockedDates: Object.keys(unl.dates).filter((d) => d >= start && d <= end),
  };
}

const parseItems = (data) => Object.values((data && data.items) || {}).map((it) => Object.assign({}, it, { segments: it.segments || [] }));

async function getDayData(p) {
  const date = p.date;
  const pk = pkOfDate(date);
  const admin = ctx.site === 'admin';
  const [docs, asg] = await Promise.all([
    monthDocs([pk]),
    F.getDoc(docRef(admin ? 'assignedDraft' : 'assignedPub', date)),
  ]);
  const shifts = [];
  docs.forEach((d) => { if (d.days && d.days[date]) shifts.push(toShift(d.staffId, date, d.days[date])); });
  const assigned = asg.exists() ? parseItems(asg.data()) : [];
  const info = dayInfoFromCache(date);
  if (admin) {
    refreshDayInfo(date);
    return { shifts, assigned, requiredMode: buildRequiredMode(info) };
  }
  const hol = lsGet('shifly_hol_day_' + date);
  ctx.gas('getHolidaysInRange', { startDate: date, endDate: date }).then((v) => {
    const isH = Array.isArray(v) && v.indexOf(date) !== -1;
    lsSet('shifly_hol_day_' + date, isH);
    if ((hol === null ? false : hol) !== isH && typeof window.onDayInfoUpdated === 'function') window.onDayInfoUpdated(date);
  }).catch(() => {});
  return { shifts, assigned, isHoliday: !!hol };
}

async function getPeriodData(p) {
  const s = await F.getDocs(F.query(col(ctx.site === 'admin' ? 'assignedDraft' : 'assignedPub'),
    F.where('date', '>=', p.startDate), F.where('date', '<=', p.endDate)));
  const assigned = [];
  s.docs.forEach((d) => assigned.push(...parseItems(d.data())));
  return { assigned };
}

/* ---------- スタッフの書き込み(希望シフト) ---------- */
async function guardSubmittable(date) {
  const unl = await getUnlocks(false);
  if (!submittable(date, unl)) throw closedErr();
}
const stamp = () => F.serverTimestamp();

async function submitShift(p) {
  await guardSubmittable(p.date);
  const pk = pkOfDate(p.date);
  await wrapWrite(() => F.setDoc(docRef('half', halfId(pk, p.staffId)), {
    pk, staffId: p.staffId, updatedAt: stamp(),
    days: { [p.date]: { start: p.start || '', end: p.end || '', memo: p.memo || '', isDayOff: false } },
  }, { merge: true }));
  mirrorStaffHalf(pk, p.staffId);
  return { ok: true };
}

async function setDayOff(p) {
  await guardSubmittable(p.date);
  if (!p.dayOff) return deleteShift(p, true);
  const pk = pkOfDate(p.date);
  await wrapWrite(() => F.setDoc(docRef('half', halfId(pk, p.staffId)), {
    pk, staffId: p.staffId, updatedAt: stamp(),
    days: { [p.date]: { start: '', end: '', isDayOff: true } },
  }, { merge: true }));
  mirrorStaffHalf(pk, p.staffId);
  return { ok: true };
}

async function deleteShift(p, checked) {
  if (!checked) await guardSubmittable(p.date);
  const pk = pkOfDate(p.date);
  try {
    await F.updateDoc(docRef('half', halfId(pk, p.staffId)), new F.FieldPath('days', p.date), F.deleteField(), 'updatedAt', stamp());
  } catch (e) {
    if (e && e.code === 'not-found') return { ok: true };
    if (e && e.code === 'permission-denied') throw closedErr();
    throw e;
  }
  mirrorStaffHalf(pk, p.staffId);
  return { ok: true };
}

async function clearShiftsInRange(p) {
  const unl = await getUnlocks(false);
  const byPk = {};
  (p.dates || []).filter((d) => submittable(d, unl)).forEach((d) => { (byPk[pkOfDate(d)] = byPk[pkOfDate(d)] || []).push(d); });
  for (const pk of Object.keys(byPk)) {
    const args = [];
    byPk[pk].forEach((d) => { args.push(new F.FieldPath('days', d), F.deleteField()); });
    try {
      await F.updateDoc(docRef('half', halfId(pk, p.staffId)), ...args, 'updatedAt', stamp());
    } catch (e) {
      if (e && e.code === 'not-found') continue;
      if (e && e.code === 'permission-denied') throw closedErr();
      throw e;
    }
    mirrorStaffHalf(pk, p.staffId);
  }
  return { ok: true };
}

/* ---------- 管理者の書き込み(シフト作成) ---------- */
async function saveAssigned(p) {
  const dref = docRef('assignedDraft', p.date), pref = docRef('assignedPub', p.date);
  const [ds, ps] = await Promise.all([F.getDoc(dref), F.getDoc(pref)]);
  const items = ds.exists() ? (ds.data().items || {}) : {};
  const same = Object.values(items).filter((it) => String(it.staffId) === String(p.staffId));
  const keepId = (p.id && same.some((it) => it.id === p.id)) ? p.id : (same[0] ? same[0].id : newId());
  const dupIds = same.map((it) => it.id).filter((id) => id !== keepId);
  const item = {
    id: keepId, staffId: p.staffId, date: p.date, start: p.start || '', end: p.end || '',
    breakStart: p.breakStart || '', breakEnd: p.breakEnd || '',
    published: false, // 保存・編集するたびに「未確定(下書き)」へ戻す(スタッフに見せるには「シフト確定」が必要)
    segments: Array.isArray(p.segments) ? p.segments : [],
  };
  const b = F.writeBatch(db);
  b.set(dref, { date: p.date, items: { [keepId]: item } }, { merge: true });
  dupIds.forEach((id) => b.update(dref, new F.FieldPath('items', id), F.deleteField()));
  if (ps.exists()) {
    const pubItems = ps.data().items || {};
    [keepId, ...dupIds].filter((id) => pubItems[id]).forEach((id) => b.update(pref, new F.FieldPath('items', id), F.deleteField()));
  }
  await b.commit();
  mirrorAssignedDate(p.date);
  return { ok: true, id: keepId };
}

async function confirmShifts(p) {
  const dates = p.dates || [];
  const snaps = await Promise.all(dates.map((d) => F.getDoc(docRef('assignedDraft', d))));
  const b = F.writeBatch(db);
  let count = 0;
  snaps.forEach((s, i) => {
    if (!s.exists()) return;
    const items = s.data().items || {};
    const pub = {};
    Object.keys(items).forEach((id) => { pub[id] = Object.assign({}, items[id], { published: true }); count++; });
    b.set(docRef('assignedDraft', dates[i]), { date: dates[i], items: pub });
    b.set(docRef('assignedPub', dates[i]), { date: dates[i], items: pub });
  });
  await b.commit();
  dates.forEach((d) => mirrorAssignedDate(d));
  return { ok: true, count };
}

async function deleteAssigned(p) {
  if (!p.date) throw new Error('date_required');
  const dref = docRef('assignedDraft', p.date), pref = docRef('assignedPub', p.date);
  const [ds, ps] = await Promise.all([F.getDoc(dref), F.getDoc(pref)]);
  const b = F.writeBatch(db);
  if (ds.exists() && (ds.data().items || {})[p.id]) b.update(dref, new F.FieldPath('items', p.id), F.deleteField());
  if (ps.exists() && (ps.data().items || {})[p.id]) b.update(pref, new F.FieldPath('items', p.id), F.deleteField());
  await b.commit();
  mirrorAssignedDate(p.date);
  return { ok: true };
}

/* ---------- 提出の解除(管理者) ---------- */
async function getUnlockedDatesInRange(p) {
  const unl = await getUnlocks(true);
  return Object.keys(unl.dates).filter((d) => d >= p.startDate && d <= p.endDate).sort();
}
async function toggleUnlockedDate(p) {
  const unl = await getUnlocks(true);
  const ref = docRef('config', 'unlocks');
  if (unl.dates[p.date]) {
    await F.updateDoc(ref, new F.FieldPath('dates', p.date), F.deleteField());
    _unl = null; return { ok: true, unlocked: false };
  }
  await F.setDoc(ref, { dates: { [p.date]: true } }, { merge: true });
  _unl = null; return { ok: true, unlocked: true };
}
async function setUnlockPeriod(p) {
  const pk = String(p.key).replace('unlockPeriod_', '');
  const on = p.value === true || p.value === 'true';
  const ref = docRef('config', 'unlocks');
  if (on) await F.setDoc(ref, { periods: { [pk]: true } }, { merge: true });
  else {
    try { await F.updateDoc(ref, new F.FieldPath('periods', pk), F.deleteField()); } catch (e) { if (!e || e.code !== 'not-found') throw e; }
  }
  _unl = null;
  return { ok: true, verified: true };
}
async function getSettings(p) {
  const [gas, unl] = await Promise.all([ctx.gas('getSettings', p), getUnlocks(true)]);
  const out = Object.assign({}, gas);
  Object.keys(out).forEach((k) => { if (k.indexOf('unlockPeriod_') === 0) delete out[k]; });
  Object.keys(unl.periods).forEach((pk) => { out['unlockPeriod_' + pk] = 'true'; });
  return out;
}
async function setDateMode(p) {
  const r = await ctx.gas('setDateMode', p);
  const key = 'shifly_dayinfo_' + p.date;
  const cur = lsGet(key) || dayInfoFromCache(p.date);
  if (p.modeId) lsSet(key, { modeId: p.modeId, isOverride: true, isHoliday: !!cur.isHoliday });
  else { try { localStorage.removeItem(key); } catch (e) {} const g = await ctx.gas('getEffectiveMode', { date: p.date }); lsSet(key, { modeId: g.modeId, isOverride: !!g.isOverride, isHoliday: !!g.isHoliday }); }
  return r;
}

/* ---------- 初回コピー(スプレッドシート → Firestore。管理者のみ) ---------- */
export async function importAll(data) {
  const ops = [];
  const halves = {};
  (data.shifts || []).forEach((s) => {
    if (!s.staffId || !s.date) return;
    const pk = pkOfDate(s.date), id = halfId(pk, s.staffId);
    const h = halves[id] || (halves[id] = { pk, staffId: String(s.staffId), days: {} });
    const off = s.isDayOff === true || s.isDayOff === 'TRUE' || s.isDayOff === 'true';
    h.days[s.date] = { start: off ? '' : (s.start || ''), end: off ? '' : (s.end || ''), memo: s.memo || '', isDayOff: off };
  });
  Object.keys(halves).forEach((id) => ops.push([docRef('half', id), halves[id]]));
  const drafts = {}, pubs = {};
  (data.assigned || []).forEach((a) => {
    if (!a.staffId || !a.date) return;
    const pub = a.published === true || a.published === 'TRUE' || a.published === 'true';
    const it = { id: String(a.id || newId()), staffId: String(a.staffId), date: a.date, start: a.start || '', end: a.end || '',
      breakStart: a.breakStart || '', breakEnd: a.breakEnd || '', published: pub, segments: Array.isArray(a.segments) ? a.segments : [] };
    (drafts[a.date] = drafts[a.date] || { date: a.date, items: {} }).items[it.id] = it;
    if (pub) (pubs[a.date] = pubs[a.date] || { date: a.date, items: {} }).items[it.id] = it;
  });
  Object.keys(drafts).forEach((d) => ops.push([docRef('assignedDraft', d), drafts[d]]));
  Object.keys(pubs).forEach((d) => ops.push([docRef('assignedPub', d), pubs[d]]));
  const unl = { periods: {}, dates: {} };
  (data.unlockedDates || []).forEach((d) => { unl.dates[d] = true; });
  (data.unlockPeriods || []).forEach((k) => { unl.periods[k] = true; });
  ops.push([docRef('config', 'unlocks'), unl]);
  for (let i = 0; i < ops.length; i += 400) {
    const b = F.writeBatch(db);
    ops.slice(i, i + 400).forEach(([ref, d]) => b.set(ref, d, { merge: true }));
    await b.commit();
  }
  return { ok: true, halves: Object.keys(halves).length, assignedDays: Object.keys(drafts).length };
}

/* ---------- 画面から呼ばれる入口 ---------- */
const ACTIONS = {
  getSubmitPageData, submitShift, setDayOff, deleteShift: (p) => deleteShift(p), clearShiftsInRange,
  getDayData, getPeriodData, saveAssigned, confirmShifts, deleteAssigned,
  getUnlockedDatesInRange, toggleUnlockedDate, getSettings, setSetting: setUnlockPeriod, setDateMode,
  getHolidaysInRange: holidaysInRange,
};
export async function run(action, payload) {
  await authReadyP;
  const fn = ACTIONS[action];
  if (!fn) throw new Error('unknown action: ' + action);
  return fn(payload || {});
}
