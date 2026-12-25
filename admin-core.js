/* Shifly 管理サイト 共通スクリプト(全ページで共有・ブラウザにキャッシュされます) */
const API_URL = "https://script.google.com/macros/s/AKfycbxsZsfXntcB4-0HNzkqGz41TYNEENegI3Penhs7LcmMK8hVaAIUWxxLSCn0RJAEK8wKDw/exec";

const GRID_START_HOUR = 8; // 1日のシフト枠を8時〜24時に設定
const GRID_END_HOUR = 24;
const GRID_HOURS = Array.from({ length: GRID_END_HOUR - GRID_START_HOUR }, (_, i) => GRID_START_HOUR + i);
const GRID_RANGE_MIN = (GRID_END_HOUR - GRID_START_HOUR) * 60;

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
const WEEKDAY_JP = ["日", "月", "火", "水", "木", "金", "土"];
function weekdayOf(dateStr) {
  return WEEKDAY_JP[new Date(dateStr + "T00:00:00").getDay()];
}
function toMin(hhmm) {
  if (!hhmm) return 0;
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}
function pad2(n) { return String(n).padStart(2, "0"); }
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
const FB_ACTIONS = new Set(["getDayData", "getPeriodData", "saveAssigned", "confirmShifts", "deleteAssigned",
  "getHolidaysInRange", "setDateMode", "getUnlockedDatesInRange", "toggleUnlockedDate", "getSettings"]);
let _fbMod = null;
function fbModule() {
  if (!_fbMod) {
    _fbMod = import("./fb-shift.js?v=1").then((m) => {
      m.init({ config: FB_CFG, site: "admin", gas: (a, p) => gasCall(API_URL, a, p), getModes: () => staffingModesCache });
      return m;
    });
  }
  return _fbMod;
}
if (FB_ON) {
  ["firebase-app", "firebase-auth", "firebase-firestore"].forEach((n) => {
    const l = document.createElement("link");
    l.rel = "modulepreload"; l.href = "https://www.gstatic.com/firebasejs/13.3.0/" + n + ".js";
    document.head.appendChild(l);
  });
}
async function fbSignInWith(token) {
  if (!FB_ON) return;
  if (!token) throw new Error("Firebase連携の設定が未完了です(GASのスクリプトプロパティと再デプロイを確認してください)");
  await (await fbModule()).signIn(token);
}
async function apiCall(url, action, payload) {
  if (FB_ON && (FB_ACTIONS.has(action) || (action === "setSetting" && String((payload || {}).key).indexOf("unlockPeriod_") === 0))) {
    return (await fbModule()).run(action, payload);
  }
  return gasCall(url, action, payload);
}
// スプレッドシートの内容をFirebaseへ初回コピーする(管理者のみ・設定画面のボタンから)
async function fbImportFromSheet() {
  const data = await gasCall(API_URL, "exportForFirebase");
  return (await fbModule()).importAll(data);
}

/* ---- 一時保存(sessionStorage: タブを閉じると消えるので、時給などが端末に残りません) ---- */
const SS = {
  get(k) { try { return JSON.parse(sessionStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { sessionStorage.removeItem(k); } catch (e) {} },
};

/* ---- 共通データ(前回の内容を即表示し、裏で最新に更新。ページ移動でも使い回し) ---- */
let staffList = [];
let positionList = [];
let holidayList = [];
let staffingModesCache = []; // [{id, name, hours, builtin}]
let currentEditModeId = "weekday";
const LOOKUPS = {
  staff: { action: "getStaffList", set: (v) => { staffList = v; } },
  positions: { action: "getPositions", set: (v) => { positionList = v; } },
  holidays: { action: "getHolidays", set: (v) => { holidayList = v; } },
  modes: { action: "getStaffingModes", set: (v) => { staffingModesCache = v; } },
};
async function fetchLookup(key) {
  const v = await apiCall(API_URL, LOOKUPS[key].action);
  LOOKUPS[key].set(v);
  SS.set("shifly_a_" + key, v);
  return v;
}
// keys 例: ["staff","positions"]。保存済みがあれば待たずに進み、最新取得後に onLookupsRefreshed() を呼ぶ
async function loadAdminData(keys) {
  const waits = [];
  const refreshes = [];
  keys.forEach((k) => {
    const cached = SS.get("shifly_a_" + k);
    const p = fetchLookup(k).catch(() => { if (!cached) LOOKUPS[k].set([]); });
    if (cached) { LOOKUPS[k].set(cached); refreshes.push(p); }
    else waits.push(p);
  });
  if (refreshes.length) {
    Promise.all(refreshes).then(() => { if (typeof onLookupsRefreshed === "function") onLookupsRefreshed(); });
  }
  await Promise.all(waits);
}
async function loadHolidays() {
  try { await fetchLookup("holidays"); } catch (e) { holidayList = []; }
  if (typeof renderHolidayList === "function") renderHolidayList();
}
async function loadRequiredStaffing() {
  try { await fetchLookup("modes"); } catch (e) { staffingModesCache = []; }
  if (!staffingModesCache.find((m) => m.id === currentEditModeId)) {
    currentEditModeId = staffingModesCache[0] ? staffingModesCache[0].id : "weekday";
  }
  if (typeof renderModeTabs === "function") renderModeTabs();
  if (typeof renderRequiredGrid === "function") renderRequiredGrid();
}

/* ---- ナビ ---- */
const ADMIN_PAGES = [
  { key: "shift", href: "admin-index.html", label: "シフト管理" },
  { key: "bonus", href: "admin-bonus.html", label: "ボーナス" },
  { key: "settings", href: "admin-settings.html", label: "設定" },
];
function renderNav(current) {
  document.getElementById("nav").innerHTML = ADMIN_PAGES.map((p) =>
    `<a class="tab${p.key === current ? " active" : ""}" href="${p.href}">${p.label}</a>`).join("");
  ADMIN_PAGES.filter((p) => p.key !== current).forEach((p) => {
    const l = document.createElement("link");
    l.rel = "prefetch"; l.href = p.href;
    document.head.appendChild(l);
  });
}

/* ---- ログイン(同じタブ内ではページを移動しても再ログイン不要) ---- */
const ADMIN_SESSION_KEY = "shifly_admin_session";
const LOGIN_HTML = `
  <h2>🛡️ 管理者ログイン</h2>
  <label>管理者パスワード</label>
  <input id="adminPw" type="password" />
  <div class="muted" style="margin-bottom:10px;">初期パスワード: admin123</div>
  <div id="loginError" class="error hidden"></div>
  <button onclick="doAdminLogin()">ログイン</button>
  <div style="text-align:center; margin-top:10px;">
    <a onclick="requestPasswordReset()" style="font-size:12px; color:#0d9488; cursor:pointer;">パスワードを忘れた場合</a>
  </div>
  <div id="resetMsg" class="hint hidden" style="margin-top:10px;"></div>`;

function showLogin() {
  document.getElementById("loading").classList.add("hidden");
  const lv = document.getElementById("loginView");
  lv.innerHTML = LOGIN_HTML;
  lv.style.cssText = "max-width:360px; margin:60px auto;";
  lv.classList.remove("hidden");
  document.getElementById("adminPw").addEventListener("keydown", (e) => { if (e.key === "Enter") doAdminLogin(); });
}

async function doAdminLogin() {
  const pw = document.getElementById("adminPw").value;
  const errEl = document.getElementById("loginError");
  errEl.classList.add("hidden");
  try {
    const result = await apiCall(API_URL, "adminLogin", { password: pw });
    if (!result.ok) {
      errEl.textContent = "パスワードが違います。";
      errEl.classList.remove("hidden");
      return;
    }
    await fbSignInWith(result.fbToken);
    SS.set(ADMIN_SESSION_KEY, 1);
    enterMain();
  } catch (e) {
    errEl.textContent = "通信エラー: " + e.message + "(Apps Scriptの公開設定を確認してください)";
    errEl.classList.remove("hidden");
  }
}

async function requestPasswordReset() {
  const msg = document.getElementById("resetMsg");
  msg.textContent = "送信中...";
  msg.classList.remove("hidden");
  try {
    const result = await apiCall(API_URL, "sendAdminPasswordReset");
    if (!result.ok && result.error === "too_frequent") {
      msg.textContent = "少し前にも送信しています。1分ほど待ってからもう一度お試しください。";
      return;
    }
    msg.textContent = "登録されているメールアドレスに新しいパスワードを送信しました。メールをご確認ください。";
  } catch (e) {
    msg.textContent = "送信に失敗しました: " + e.message;
  }
}

async function logout() {
  if (FB_ON) { try { await (await fbModule()).signOutFb(); } catch (e) {} }
  try { sessionStorage.clear(); } catch (e) {}
  location.reload();
}

function enterMain() {
  document.getElementById("loading").classList.add("hidden");
  document.getElementById("loginView").classList.add("hidden");
  document.getElementById("mainView").classList.remove("hidden");
  renderNav(window.PAGE_KEY);
  onAdminReady();
}

/* 各ページの最後に bootAdmin() を呼ぶ */
async function bootAdmin() {
  if (SS.get(ADMIN_SESSION_KEY)) {
    if (FB_ON) { // Firebaseにサインインしていなければ(他のサイトのログインだけの場合など)、ログインし直してもらう
      let ok = false;
      try { ok = await (await fbModule()).signedIn(); } catch (e) {}
      if (!ok) { showLogin(); return; }
    }
    enterMain();
  } else showLogin();
}
