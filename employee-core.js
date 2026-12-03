/* Shifly 従業員管理サイト 共通スクリプト(全ページで共有・ブラウザにキャッシュされます) */
const API_URL = "https://script.google.com/macros/s/AKfycbwBEe2coGzTV5eWC_z3dYmZppC7J34NKMb-TqkjzT9ZdqliNUHj2wY-SfaSw1ktsGYZ/exec";

async function apiCall(action, payload) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ action, payload: payload || {} }),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || "unknown error");
  return json.data;
}
function yen(n) {
  return "¥" + Math.round(Number(n) || 0).toLocaleString("ja-JP");
}

/* 一時保存(タブを閉じると消える。時給などが端末に残らないよう sessionStorage を使用) */
const SS = {
  get(k) { try { return JSON.parse(sessionStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
};

let staffList = [];

const EMP_PAGES = [
  { key: "staff", href: "employee-index.html", label: "従業員管理" },
  { key: "evaluation", href: "employee-eval.html", label: "勤務評価度" },
  { key: "settings", href: "employee-settings.html", label: "設定" },
];
function renderNav(current) {
  document.getElementById("nav").innerHTML = EMP_PAGES.map((p) =>
    `<a class="tab${p.key === current ? " active" : ""}" href="${p.href}">${p.label}</a>`).join("");
  EMP_PAGES.filter((p) => p.key !== current).forEach((p) => {
    const l = document.createElement("link");
    l.rel = "prefetch"; l.href = p.href;
    document.head.appendChild(l);
  });
}

/* 管理者ログイン(シフト管理サイトと共通。同じタブ内なら再ログイン不要) */
const ADMIN_SESSION_KEY = "shifly_admin_session";
const LOGIN_HTML = `
  <h2>👥 従業員管理ログイン</h2>
  <label>管理者パスワード</label>
  <input id="adminPw" type="password" />
  <div class="muted" style="margin-bottom:10px;">シフト管理・給与計算などと共通の管理者パスワードです</div>
  <div id="loginError" class="error hidden"></div>
  <button onclick="doLogin()">ログイン</button>
  <div style="text-align:center; margin-top:10px;">
    <a onclick="requestPasswordReset()" style="font-size:12px; color:#0d9488; cursor:pointer;">パスワードを忘れた場合</a>
  </div>
  <div id="resetMsg" class="muted hidden" style="margin-top:10px; text-align:center;"></div>`;

function showLogin() {
  document.getElementById("loading").classList.add("hidden");
  const lv = document.getElementById("loginView");
  lv.innerHTML = LOGIN_HTML;
  lv.style.cssText = "max-width:360px; margin:60px auto;";
  lv.classList.remove("hidden");
  document.getElementById("adminPw").addEventListener("keydown", (e) => { if (e.key === "Enter") doLogin(); });
}

async function doLogin() {
  const pw = document.getElementById("adminPw").value;
  const errEl = document.getElementById("loginError");
  errEl.classList.add("hidden");
  try {
    const result = await apiCall("adminLogin", { password: pw });
    if (!result.ok) {
      errEl.textContent = "パスワードが違います。";
      errEl.classList.remove("hidden");
      return;
    }
    SS.set(ADMIN_SESSION_KEY, 1);
    enterMain();
  } catch (e) {
    errEl.textContent = "通信エラー: " + e.message;
    errEl.classList.remove("hidden");
  }
}

async function requestPasswordReset() {
  const msg = document.getElementById("resetMsg");
  msg.textContent = "送信中...";
  msg.classList.remove("hidden");
  try {
    const result = await apiCall("sendAdminPasswordReset");
    if (!result.ok && result.error === "too_frequent") {
      msg.textContent = "少し前にも送信しています。1分ほど待ってからもう一度お試しください。";
      return;
    }
    msg.textContent = "登録されているメールアドレスに新しいパスワードを送信しました。メールをご確認ください。";
  } catch (e) {
    msg.textContent = "送信に失敗しました: " + e.message;
  }
}

function logout() {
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

function bootAdmin() {
  if (SS.get(ADMIN_SESSION_KEY)) enterMain();
  else showLogin();
}
