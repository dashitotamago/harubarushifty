/* Shifly スタッフサイト 共通スクリプト(全ページで共有・ブラウザにキャッシュされます) */
const API_URL = "https://script.google.com/macros/s/AKfycbz0rDq-wtdhfK8kVhPLdEhj3a7v4p8DyU25tExyRXa-k4oRw0whUIDP44GT2E6wN_eoDQ/exec";

/* ---- 共通ヘルパー ---- */
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function yen(n) {
  return "¥" + Math.round(Number(n) || 0).toLocaleString("ja-JP");
}
function toMin(hhmm) {
  if (!hhmm) return 0;
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}
function pad2(n) { return String(n).padStart(2, "0"); }
function daysInMonth(y, m) { return new Date(y, m, 0).getDate(); }
function dateStr(y, m, day) { return `${y}-${pad2(m)}-${pad2(day)}`; }
const WEEKDAY_JP = ["日","月","火","水","木","金","土"];
function weekdayOf(dateStr) {
  return WEEKDAY_JP[new Date(dateStr + "T00:00:00").getDay()];
}
async function gasCall(url, action, payload) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ action, payload: payload || {} }),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || "unknown error");
  return json.data;
}

/* ---- Firebase連携(fb-config.js に設定を入れると有効になります。空のままならこれまでどおりGAS) ---- */
const FB_CFG = window.SHIFLY_FB || null;
const FB_ON = !!(FB_CFG && FB_CFG.projectId);
const FB_ACTIONS = new Set(["getSubmitPageData", "submitShift", "setDayOff", "deleteShift", "clearShiftsInRange",
  "getDayData", "getPeriodData", "getHolidaysInRange"]);
let _fbMod = null;
function fbModule() {
  if (!_fbMod) {
    _fbMod = import("./fb-shift.js?v=1").then((m) => {
      m.init({ config: FB_CFG, site: "staff", gas: (a, p) => gasCall(API_URL, a, p) });
      return m;
    });
  }
  return _fbMod;
}
if (FB_ON) { // 先読みして、初回の表示を速くする
  ["firebase-app", "firebase-auth", "firebase-firestore"].forEach((n) => {
    const l = document.createElement("link");
    l.rel = "modulepreload"; l.href = "https://www.gstatic.com/firebasejs/13.3.0/" + n + ".js";
    document.head.appendChild(l);
  });
}
async function fbSignInWith(token) {
  if (!FB_ON) return;
  if (!token) throw new Error("Firebase連携の設定が未完了です(管理者に連絡してください)");
  await (await fbModule()).signIn(token);
}
async function apiCall(url, action, payload) {
  if (FB_ON && FB_ACTIONS.has(action)) return (await fbModule()).run(action, payload);
  return gasCall(url, action, payload);
}

/* ---- ブラウザ保存(localStorage)。使えない環境でも動くよう全てtry/catch ---- */
const LS = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} },
};

/* ---- スタッフ名一覧・ポジション一覧(前回の内容を即表示し、裏で最新に更新) ---- */
let staffListCache = [];
let positionListCache = [];
let _lookupsPromise = null;
function loadLookups() {
  if (_lookupsPromise) return _lookupsPromise;
  const cs = LS.get("shifly_staffList");
  const cp = LS.get("shifly_positions");
  const fresh = Promise.all([apiCall(API_URL, "getStaffList"), apiCall(API_URL, "getPositions")]).then(([s, p]) => {
    staffListCache = s; positionListCache = p;
    LS.set("shifly_staffList", s); LS.set("shifly_positions", p);
  });
  if (cs && cp) {
    staffListCache = cs; positionListCache = cp;
    fresh.then(() => { if (typeof onLookupsRefreshed === "function") onLookupsRefreshed(); }).catch(() => {});
    _lookupsPromise = Promise.resolve();
  } else {
    _lookupsPromise = fresh;
  }
  return _lookupsPromise;
}

/* ---- ログイン状態(12時間、このブラウザに保存。ページを移動しても再ログイン不要) ---- */
const SESSION_KEY = "shifly_staff_session";
const SESSION_TTL = 12 * 60 * 60 * 1000;
let loggedInStaff = null;
let pendingStaff = null;
function saveSession(staff) { LS.set(SESSION_KEY, { staff, exp: Date.now() + SESSION_TTL }); }
function loadSession() {
  const s = LS.get(SESSION_KEY);
  return s && s.exp > Date.now() && s.staff ? s.staff : null;
}

/* ---- ページ間ナビ ---- */
const STAFF_PAGES = [
  { key: "submit", href: "staff-index.html", label: "シフト提出" },
  { key: "confirm", href: "staff-confirm.html", label: "確定シフト" },
  { key: "punches", href: "staff-punches.html", label: "打刻履歴" },
  { key: "record", href: "staff-record.html", label: "自分の記録" },
];
function renderNav(current) {
  const nav = document.getElementById("nav");
  nav.innerHTML = STAFF_PAGES.map((p) =>
    `<a class="maintab${p.key === current ? " active" : ""}" href="${p.href}">${p.label}</a>`).join("");
  // 他のページを先読みして、タップしたときすぐ開くようにする
  STAFF_PAGES.filter((p) => p.key !== current).forEach((p) => {
    const l = document.createElement("link");
    l.rel = "prefetch"; l.href = p.href;
    document.head.appendChild(l);
  });
}

/* ---- ログイン画面 ---- */
const LOGIN_HTML = `
  <h2>🧑 スタッフログイン</h2>
  <div id="stepId">
    <label>お名前を選んでください</label>
    <div id="nameGrid" class="namegrid"><p class="muted" style="grid-column:1/-1;">読み込み中...</p></div>
    <div id="idError" class="error hidden"></div>
  </div>
  <div id="stepSetup" class="hidden">
    <div class="hint" id="setupHint"></div>
    <label>新しいパスワード</label>
    <input id="pw1" type="password" />
    <label>新しいパスワード(確認)</label>
    <input id="pw2" type="password" />
    <div id="setupError" class="error hidden"></div>
    <button onclick="submitSetup()">設定してログイン</button>
  </div>
  <div id="stepPassword" class="hidden">
    <div class="hint" id="pwHint"></div>
    <label>パスワード</label>
    <input id="pwInput" type="password" />
    <div id="pwError" class="error hidden"></div>
    <button onclick="submitPassword()">ログイン</button>
  </div>`;

let _freshListPromise = null;
async function showLogin() {
  document.getElementById("loading").classList.add("hidden");
  const lv = document.getElementById("loginView");
  lv.innerHTML = LOGIN_HTML;
  lv.classList.remove("hidden");
  const grid = document.getElementById("nameGrid");
  const errEl = document.getElementById("idError");
  const render = (list) => {
    grid.innerHTML = "";
    list.forEach((s) => {
      const btn = document.createElement("div");
      btn.className = "namebtn";
      btn.textContent = s.name;
      btn.onclick = () => selectStaffName(s.id);
      grid.appendChild(btn);
    });
    if (list.length === 0) {
      errEl.textContent = "スタッフが登録されていません。管理者に登録を依頼してください。";
      errEl.classList.remove("hidden");
    }
  };
  const cached = LS.get("shifly_staffList");
  if (cached) render(cached); // 前回の名前一覧を先に表示
  _freshListPromise = apiCall(API_URL, "getStaffList");
  try {
    const list = await _freshListPromise;
    staffListCache = list;
    LS.set("shifly_staffList", list);
    render(list);
  } catch (e) {
    if (!cached) { errEl.textContent = "通信エラー: " + e.message; errEl.classList.remove("hidden"); }
  }
}

async function selectStaffName(id) {
  const errEl = document.getElementById("idError");
  errEl.classList.add("hidden");
  // パスワード設定済みかどうかは必ず最新の一覧で判定する(古い保存内容で上書き事故が起きないように)
  let staff;
  try {
    const list = await _freshListPromise;
    staff = list.find((s) => s.id === id);
  } catch (e) {
    errEl.textContent = "通信エラー: " + e.message; errEl.classList.remove("hidden"); return;
  }
  if (!staff) return;
  pendingStaff = staff;
  document.getElementById("stepId").classList.add("hidden");
  if (!staff.hasPassword) {
    document.getElementById("setupHint").textContent = staff.name + " さん、初めてのログインですね。パスワードを設定してください。";
    document.getElementById("stepSetup").classList.remove("hidden");
  } else {
    document.getElementById("pwHint").textContent = staff.name + " さん、パスワードを入力してください。";
    document.getElementById("stepPassword").classList.remove("hidden");
  }
}

async function submitSetup() {
  const pw1 = document.getElementById("pw1").value;
  const pw2 = document.getElementById("pw2").value;
  const err = document.getElementById("setupError");
  err.classList.add("hidden");
  if (pw1.length < 4) { err.textContent = "パスワードは4文字以上で設定してください。"; err.classList.remove("hidden"); return; }
  if (pw1 !== pw2) { err.textContent = "パスワードが一致しません。"; err.classList.remove("hidden"); return; }
  try {
    const result = await apiCall(API_URL, "setStaffPassword", { id: pendingStaff.id, password: pw1 });
    if (!result.ok) {
      err.textContent = "パスワードの保存に失敗しました。もう一度お名前の選択からやり直してください。";
      err.classList.remove("hidden");
      return;
    }
    const cached = staffListCache.find((s) => s.id === pendingStaff.id);
    if (cached) cached.hasPassword = true;
    LS.set("shifly_staffList", staffListCache);
    loggedInStaff = pendingStaff;
    if (FB_ON) { // Firebaseにサインインするため、設定したパスワードで改めてログインしてトークンを受け取る
      const lr = await apiCall(API_URL, "staffLogin", { name: pendingStaff.name, password: pw1 });
      await fbSignInWith(lr.fbToken);
      if (lr.staff) loggedInStaff = lr.staff;
    }
    saveSession(loggedInStaff);
    enterMain();
  } catch (e) {
    err.textContent = "通信エラー: " + e.message;
    err.classList.remove("hidden");
  }
}

async function submitPassword() {
  const pw = document.getElementById("pwInput").value;
  const err = document.getElementById("pwError");
  err.classList.add("hidden");
  try {
    const result = await apiCall(API_URL, "staffLogin", { name: pendingStaff.name, password: pw });
    if (!result.ok) { err.textContent = "パスワードが違います。"; err.classList.remove("hidden"); return; }
    await fbSignInWith(result.fbToken);
    loggedInStaff = result.staff;
    saveSession(loggedInStaff);
    enterMain();
  } catch (e) {
    err.textContent = "通信エラー: " + e.message;
    err.classList.remove("hidden");
  }
}

async function logout() {
  LS.del(SESSION_KEY);
  if (FB_ON) { try { await (await fbModule()).signOutFb(); } catch (e) {} }
  location.reload();
}

function enterMain() {
  document.getElementById("loading").classList.add("hidden");
  document.getElementById("loginView").classList.add("hidden");
  document.getElementById("mainView").classList.remove("hidden");
  const bb = document.getElementById("bottombar");
  if (bb) bb.classList.remove("hidden");
  document.getElementById("staffNameLabel").textContent = loggedInStaff.name + " さん";
  renderNav(window.PAGE_KEY);
  onStaffReady();
}

/* 各ページの最後に bootStaff() を呼ぶ。ログイン済みなら通信なしで即表示 */
async function bootStaff() {
  const s = loadSession();
  if (s && FB_ON) { // Firebaseにサインインしていなければ(連携を有効にした直後など)、ログインし直してもらう
    let ok = false;
    try { ok = await (await fbModule()).signedIn(); } catch (e) {}
    if (!ok) { LS.del(SESSION_KEY); showLogin(); return; }
  }
  if (s) { loggedInStaff = s; enterMain(); }
  else showLogin();
}
