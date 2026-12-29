'use strict';

// ---------------------------------------------------------------------------
// 自分の識別情報(端末ローカル)
// ---------------------------------------------------------------------------

/**
 * この端末の秘密のID(自分の曲の並べ替え・取り消しや、Spotify連携の識別に使う。他人には見せない)。
 * crypto.randomUUID は https でしか使えない(PC版をWi-Fiの http://192.168... で開くと無い)ので自前で作る。
 */
function newClientId() {
  const bytes = new Uint8Array(16);
  if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
/**
 * LINEの中から「外のブラウザで開く」で来たときの引き継ぎの合図(1回だけ・10分だけ使える)。
 * 合図をサーバーに渡すと、LINEの中で使っていた名前・リクエストなどがこのブラウザへ移る
 * (引き継がないと、自分の名前が「別のスマホで使われています」になってしまう)。
 * 端末のIDそのものはURLに入れない。URLの # 以降はサーバーに送られない。読んだらすぐURLから消す
 */
const handoffToken = (() => {
  const m = location.hash.match(/^#handoff=(.+)$/);
  if (!m) return '';
  let token = '';
  try {
    const h = JSON.parse(decodeURIComponent(m[1]));
    if (!localStorage.getItem('jam.code') && typeof h.code === 'string' && h.code) localStorage.setItem('jam.code', h.code.slice(0, 200));
    if (typeof h.t === 'string' && /^[0-9a-f]{32}$/.test(h.t)) token = h.t;
  } catch { /* 読めなければ、合言葉と名前を入れ直してもらう */ }
  history.replaceState(null, '', location.pathname);
  return token;
})();
const clientId = localStorage.getItem('jam.clientId') || newClientId();
localStorage.setItem('jam.clientId', clientId);

/** 画面に配られる「誰の曲か」の印。秘密のIDから計算する(サーバー側 core/room.js の ownerKey と同じ計算) */
function ownerKey(id) {
  const fnv = (str, h) => {
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };
  return fnv(id, 0x811c9dc5) + fnv('jam:' + id, 0x811c9dc5);
}
const myOwner = ownerKey(clientId);

let myName = localStorage.getItem('jam.name') || '';
let guest = { connected: false, name: null };

const $ = (id) => document.getElementById(id);

/** HTMLに埋め込む文字列のエスケープ(属性値に入れても安全なように引用符も変換する) */
function esc(s) {
  return String(s == null ? '' : s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
}

// ---------------------------------------------------------------------------
// LINEの中のブラウザで開いたとき(Spotify連携がうまくいかないことがあるので、外のブラウザを案内する)
// ---------------------------------------------------------------------------

const inLine = / Line\/\d/.test(navigator.userAgent);
/** 外のブラウザ(Safari・Chrome)で開き直すURL。合言葉と引き継ぎの合図は # の後ろに入れる */
function externalUrl(token) {
  const h = encodeURIComponent(JSON.stringify(token ? { t: token, code: accessCode } : { code: accessCode }));
  return `${location.origin}/?openExternalBrowser=1#handoff=${h}`;
}
document.addEventListener(
  'click',
  async (e) => {
    if (!e.target.closest('[data-open-external]')) return;
    e.preventDefault();
    let token = '';
    try {
      const r = await jsonFetch('/api/handoff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId }),
      });
      token = typeof r.token === 'string' ? r.token : '';
    } catch { /* 合図が作れなくても開く(外のブラウザで名前を入れ直してもらう) */ }
    location.href = externalUrl(token);
  },
  true
);
if (inLine) {
  let closed = false;
  try {
    closed = localStorage.getItem('jam.lineNoticeClosed') === '1';
  } catch { /* 無視 */ }
  if (!closed) $('line-notice').classList.remove('hidden');
}
$('line-notice-close').addEventListener('click', () => {
  $('line-notice').classList.add('hidden');
  try {
    localStorage.setItem('jam.lineNoticeClosed', '1');
  } catch { /* 無視 */ }
});

// ---------------------------------------------------------------------------
// 画面の下に少しだけ出す一言
// ---------------------------------------------------------------------------

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

// 曲数はSpotifyの応答に含まれないことがあるので、その場合は件数を出さない
function countLabel(count) {
  return typeof count === 'number' && count > 0 ? count + '曲' : 'プレイリスト';
}

// ---------------------------------------------------------------------------
// 合言葉(クラウド版で、URLを知っているだけの人が操作できないようにする)
// ---------------------------------------------------------------------------

let accessCode = localStorage.getItem('jam.code') || '';
/** ホスト用の合言葉(ホスト画面で入れたときだけ、この端末に覚えておく) */
let hostCode = localStorage.getItem('jam.hostCode') || '';

/** 画面遷移するリンク(ログイン等)に合言葉を付ける */
function withCode(url) {
  const params = [];
  if (accessCode) params.push('code=' + encodeURIComponent(accessCode));
  if (hostCode) params.push('hostCode=' + encodeURIComponent(hostCode));
  if (!params.length) return url;
  return url + (url.includes('?') ? '&' : '?') + params.join('&');
}

// ログインのリンクは、押した瞬間の合言葉で作り直す
// (画面を描いた後にホスト用の合言葉を入れた場合、古いリンクのままだと「合言葉が必要」で止まってしまう)
document.addEventListener(
  'click',
  (e) => {
    const a = e.target.closest('a[data-with-code]');
    if (a) a.href = withCode(a.dataset.withCode);
  },
  true
);

let hostCodeWaiters = [];
function showHostCodeModal(wrong) {
  $('host-code-modal').classList.remove('hidden');
  $('host-code-error').classList.toggle('hidden', !wrong);
  $('host-code-input').value = '';
  $('host-code-input').focus();
  return new Promise((resolve, reject) => hostCodeWaiters.push({ resolve, reject }));
}
function closeHostCodeModal(ok) {
  $('host-code-modal').classList.add('hidden');
  const waiters = hostCodeWaiters;
  hostCodeWaiters = [];
  waiters.forEach((w) => (ok ? w.resolve() : w.reject(new Error('ホスト用の合言葉が必要です'))));
}
$('host-code-save').addEventListener('click', () => {
  const v = $('host-code-input').value.trim();
  if (!v) return;
  hostCode = v;
  try {
    localStorage.setItem('jam.hostCode', hostCode);
  } catch { /* 保存できなくても、開いている間は使える */ }
  closeHostCodeModal(true);
});
$('host-code-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('host-code-save').click();
});
$('host-code-cancel').addEventListener('click', () => {
  closeHostCodeModal(false);
  location.hash = '';
});

/** この端末に覚えたホスト用の合言葉を消す(人にスマホを貸すときなど) */
function forgetHostCode() {
  hostCode = '';
  try {
    localStorage.removeItem('jam.hostCode');
  } catch { /* 無視 */ }
}

let codeWaiters = [];
function showCodeModal(wrong) {
  $('code-modal').classList.remove('hidden');
  $('code-error').classList.toggle('hidden', !wrong);
  $('code-input').value = '';
  $('code-input').focus();
  return new Promise((resolve) => codeWaiters.push(resolve));
}

$('code-save').addEventListener('click', () => {
  const v = $('code-input').value.trim();
  if (!v) return;
  accessCode = v;
  localStorage.setItem('jam.code', accessCode);
  $('code-modal').classList.add('hidden');
  const waiters = codeWaiters;
  codeWaiters = [];
  waiters.forEach((resolve) => resolve());
});
$('code-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('code-save').click();
});

async function jsonFetch(url, opts = {}) {
  const headers = { ...(opts.headers || {}), 'x-access-code': accessCode };
  if (hostCode) headers['x-host-code'] = hostCode;
  const { _busyTries, ...fetchOpts } = opts;
  const res = await fetch(url, { ...fetchOpts, headers });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && json.needCode) {
    // 合言葉が未入力・間違い → 入力してもらってからやり直す
    await showCodeModal(!!accessCode);
    return jsonFetch(url, opts);
  }
  if (res.status === 403 && json.needHostCode) {
    // ホスト用の合言葉が未入力・間違い → 入力してもらってからやり直す(やめたらエラー)
    await showHostCodeModal(!!hostCode);
    return jsonFetch(url, opts);
  }
  // Spotifyへのアクセスが混み合っている(アプリ側の安全装置) → 少し待って自動でやり直す
  const tries = opts._busyTries || 0;
  if (res.status === 503 && json.busy && tries < 4 && (json.retryMs || 0) <= 10000) {
    await new Promise((r) => setTimeout(r, Math.min(Math.max(json.retryMs || 1000, 800), 10000)));
    return jsonFetch(url, { ...opts, _busyTries: tries + 1 });
  }
  // ホスト画面で参加者一覧から消された → 名前を入れ直してもらう
  if (json && json.removed === true) handleRemoved();
  if (!res.ok) throw Object.assign(new Error(json.error || 'エラーが発生しました'), { data: json, status: res.status });
  return json;
}

// ---------------------------------------------------------------------------
// 名前入力
// ---------------------------------------------------------------------------

function showNameModal(error) {
  $('name-modal').classList.remove('hidden');
  $('name-error').textContent = error || '';
  $('name-error').classList.toggle('hidden', !error);
  $('name-input').value = myName;
  $('name-input').focus();
}

/**
 * 名前をサーバーに登録する(同じ名前を別の人が使っていたら断られる)。
 * 通信できない場合は、とりあえずこの端末にだけ覚えておく(曲を追加するときに改めて確認される)。
 */
async function registerName(v, rejoin = false) {
  try {
    await jsonFetch('/api/name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // rejoin: 本人が名前を入力した(ホスト画面で消された人は、これでだけ戻れる)
      body: JSON.stringify({ name: v, clientId, rejoin }),
    });
  } catch (e) {
    if (e.status === 409 || e.status === 400 || (e.data && e.data.removed)) return e.message;
  }
  myName = v;
  localStorage.setItem('jam.name', myName);
  renderMe();
  return null;
}

$('name-save').addEventListener('click', async () => {
  const v = $('name-input').value.trim();
  if (!v) return;
  $('name-save').disabled = true;
  const error = await registerName(v, true);
  $('name-save').disabled = false;
  if (error) return showNameModal(error);
  $('name-modal').classList.add('hidden');
});
$('name-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('name-save').click();
});

function renderMe() {
  $('me').innerHTML = myName
    ? `<b>${esc(myName)}</b> さん <a href="#" id="rename" style="color:var(--muted)">変更</a>`
    : '';
  const r = $('rename');
  if (r) r.addEventListener('click', (e) => { e.preventDefault(); showNameModal(); });
}

/**
 * ホスト画面で参加者一覧から消された。名前とSpotify連携を片付けて、名前を入れ直してもらう
 * (入れ直せばまた参加できる)
 */
const REMOVED_TEXT = 'ホストが参加者一覧からあなたを外しました。続けて使うには、名前を入れ直してください';
let removedHandled = false;
function handleRemoved() {
  if (removedHandled) return;
  removedHandled = true;
  myName = '';
  localStorage.removeItem('jam.name');
  renderMe();
  if (guest.connected) {
    guest = { ...guest, connected: false, name: null };
    resetGuestLibrary();
    renderConnectAreas();
  }
  showNameModal(REMOVED_TEXT);
}

/** ホスト画面を表示中か(同じページを #host で切り替える) */
const isHostView = () => location.hash === '#host';

/**
 * LINEの中から来たとき、引き継ぎの合図をサーバーに渡して、LINEの中で使っていた名前などをこのブラウザへ移す。
 * @param name このブラウザに前から名前があるとき、その名前(LINEの中でも同じ名前だったときだけ移る)
 * @returns 引き継げたか
 */
let handoffPending = !!handoffToken && !myName; // 受け取るまでは名前を聞かない
async function claimHandoff(name) {
  let ok = false;
  try {
    const r = await jsonFetch('/api/handoff/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: handoffToken, clientId, name }),
    });
    ok = true;
    if (typeof r.name === 'string' && r.name) {
      myName = r.name.slice(0, 40);
      localStorage.setItem('jam.name', myName);
    }
    loadGuestStatus(); // Spotify連携も移っているかもしれない
  } catch { /* 期限切れなど。名前を入れ直してもらう */ }
  handoffPending = false;
  return ok;
}

async function startWithName() {
  if (handoffToken && !myName) await claimHandoff();
  renderMe();
  if (!myName) {
    // ホスト画面は見るだけなので名前は聞かない(みんなの画面に移ったときに聞く)
    if (!isHostView()) showNameModal();
    return;
  }
  // 以前に決めた名前を、他の人に先に使われていないか確かめて登録し直す
  let error = await registerName(myName);
  // 「他の人」がLINEの中の自分だったら、引き継いで1人にまとめる
  if (error && myName && handoffToken && (await claimHandoff(myName))) error = await registerName(myName);
  if (error) showNameModal(error);
}
startWithName();
renderMe();

// ---------------------------------------------------------------------------
// ゲストのSpotify連携状態
// ---------------------------------------------------------------------------

async function loadGuestStatus() {
  try {
    const wasConnected = guest.connected;
    guest = await jsonFetch('/api/me?clientId=' + clientId);
    if (guest.removed) handleRemoved();
    // ホストにログアウトさせられた等で連携が切れていたら、自分のライブラリの一覧を片付ける
    if (wasConnected && !guest.connected) resetGuestLibrary();
    if (guest.connected && !myName && guest.name) {
      // Spotifyの表示名を名前の候補にする(他の人が使っていたら名前入力のまま)
      if (!(await registerName(guest.name))) $('name-modal').classList.add('hidden');
    }
    renderConnectAreas();
    refreshSaved();
  } catch { /* サーバー未起動など */ }
}

const guestLoginUrl = () => withCode('/login?role=guest&clientId=' + clientId);

function connectHtml() {
  const hint = guest.regRequested
    ? `<div class="muted reg-hint">✅ ホストに登録をお願い済みです。ホストが登録したら、上の「Spotifyと連携する」をもう一度押してください。</div>`
    : `<div class="muted reg-hint">「登録されていません」と出た人は、ホストに登録してもらう必要があります。<br>
        <button class="btn btn-small" data-open-register>📩 メールアドレスを送って登録をお願いする</button></div>`;
  const browserHint = inLine
    ? `<div class="muted reg-hint">⚠️ LINEの中だと連携できないことがあります。<a href="#" data-open-external>外のブラウザで開く</a></div>`
    : `<div class="muted reg-hint">📱 うまくいかないときは、SafariやChromeなどのブラウザアプリで開いてください（他のアプリの中だと連携できないことがあります）。</div>`;
  return `
    <p class="muted">自分のSpotifyアカウントと連携すると、お気に入りや自分のプレイリストから曲を選べます。</p>
    ${inLine ? browserHint : ''}
    <a class="btn btn-primary" href="${esc(guestLoginUrl())}">Spotifyと連携する</a>
    ${inLine ? '' : browserHint}
    ${hint}`;
}

function connectedHtml() {
  return `<div class="connected-bar">
      <span>🎧 <b>${esc(guest.name || 'Spotify')}</b> で連携中</span>
      <button class="btn btn-small" data-guest-logout>ログアウト</button>
    </div>`;
}

function renderConnectAreas() {
  for (const id of ['liked-connect', 'pl-connect']) {
    const el = $(id);
    el.classList.remove('hidden');
    el.classList.toggle('connect-area', !guest.connected);
    el.innerHTML = guest.connected ? connectedHtml() : connectHtml();
  }
}

// ---- ゲストのログアウト(この端末のSpotify連携を解除する) ----

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-guest-logout]');
  if (!btn) return;
  if (!confirm('Spotifyからログアウトしますか？\n\nお気に入り・プレイリストから選べなくなります（リクエストした曲はそのままです）。別のアカウントで連携し直すこともできます。')) return;
  btn.disabled = true;
  try {
    await jsonFetch('/api/me/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId }),
    });
  } catch (err) {
    btn.disabled = false;
    return alert(err.message);
  }
  guest = { connected: false, name: null, regRequested: guest.regRequested };
  resetGuestLibrary();
  renderConnectAreas();
  render();
});

/** 自分のライブラリから読み込んだ一覧と、お気に入りの印を消す(ログアウトしたとき) */
function resetGuestLibrary() {
  plLoadToken++; // 読み込み途中のプレイリストがあれば止める
  likedToken++;
  likedLoading = false;
  likedLoaded = false;
  likedTracks = [];
  playlistsLoaded = false;
  guestPicker = null;
  currentPlaylist = null;
  $('liked-list').innerHTML = '';
  $('liked-more').classList.add('hidden');
  $('pl-list').innerHTML = '';
  $('pl-more').classList.add('hidden');
  $('pl-back-row').classList.add('hidden');
  $('pl-tools').classList.add('hidden');
  savedMap.clear();
}

/** 自分のライブラリを読もうとして「未連携」と言われたら(ホストにログアウトさせられた等)、表示を直す */
function onGuestError(e) {
  if (e && e.status === 409) loadGuestStatus();
}
// 別のアプリから戻ってきたときに、連携が切れていないか確かめる
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && guest.connected) loadGuestStatus();
});

// ---- Dashboardへの登録のお願い(メールアドレスをホストに送る) ----

function showRegisterModal(error) {
  $('register-modal').classList.remove('hidden');
  $('register-error').textContent = error || '';
  $('register-error').classList.toggle('hidden', !error);
  $('register-input').focus();
}

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-open-register]')) showRegisterModal();
});
$('register-cancel').addEventListener('click', () => $('register-modal').classList.add('hidden'));
$('register-send').addEventListener('click', async () => {
  const email = $('register-input').value.trim();
  if (!email) return showRegisterModal('メールアドレスを入れてください');
  $('register-send').disabled = true;
  try {
    await jsonFetch('/api/register-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, email, name: myName }),
    });
  } catch (err) {
    $('register-send').disabled = false;
    return showRegisterModal(err.message);
  }
  $('register-send').disabled = false;
  $('register-modal').classList.add('hidden');
  $('register-input').value = '';
  guest.regRequested = true;
  renderConnectAreas();
  alert('ホストに送りました！\nホストが登録したら、「Spotifyと連携する」をもう一度押してください。');
});
$('register-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('register-send').click();
});

loadGuestStatus();
// OAuthから戻ってきた直後
if (location.hash === '#connected') {
  history.replaceState(null, '', '/');
}
// 「登録されていません」の画面から来た
if (location.hash === '#register') {
  history.replaceState(null, '', '/');
  showRegisterModal();
}

// ---------------------------------------------------------------------------
// 状態のライブ受信(SSE)
// ---------------------------------------------------------------------------

let state = null;

/** Spotifyに止められている場合、解ける時刻(この端末の時計で) */
let rateLimitUntil = 0;

/** この画面を開いたときの版。新しい版が出たら、次に画面に戻ってきたときに読み込み直す */
let loadedVersion = null;
let newVersionReady = false;

function applyState(s) {
  state = s;
  if (s.version) {
    if (!loadedVersion) loadedVersion = s.version;
    else if (s.version !== loadedVersion) newVersionReady = true;
  }
  rateLimitUntil = s.rateLimitMs ? Date.now() + s.rateLimitMs : 0;
  if (Array.isArray(s.removed) && s.removed.includes(myOwner)) handleRemoved();
  else removedHandled = false; // 名前を入れ直して戻れた
  render();
}

/**
 * ライブ配信(SSE)で状態を受け取る。
 * 合言葉の確認を兼ねて最初に一度 /api/state を取り、つながらない環境では
 * 数秒おきの取得(ポーリング)に切り替える。
 */
let pollTimer = null;
let es = null;
let connecting = false;
let lastMessageAt = 0;
async function connect() {
  if (connecting) return;
  connecting = true;
  if (es) {
    es.close();
    es = null;
  }
  try {
    applyState(await jsonFetch('/api/state?clientId=' + clientId));
    lastMessageAt = Date.now();
  } catch {
    connecting = false;
    setTimeout(connect, 3000);
    return;
  }
  connecting = false;
  const source = new EventSource(withCode('/api/events?clientId=' + clientId));
  es = source;
  let gotMessage = false;
  const fallbackTimer = setTimeout(() => {
    if (!gotMessage && es === source) {
      source.close();
      es = null;
      startPolling();
    }
  }, 8000);
  source.onmessage = (e) => {
    gotMessage = true;
    lastMessageAt = Date.now();
    clearTimeout(fallbackTimer);
    applyState(JSON.parse(e.data));
  };
  source.onerror = () => {
    source.close();
    clearTimeout(fallbackTimer);
    if (es !== source) return; // すでに別の接続に切り替わっている
    es = null;
    if (gotMessage) setTimeout(connect, 3000);
    else startPolling();
  };
}

/**
 * スマホのスリープや別アプリからの復帰で、ライブ配信が黙って止まることがある。
 * 画面に戻ってきたとき、またはしばらく何も届かないときは、つなぎ直して最新の状態を取る。
 */
function reconnectIfStale(maxSilenceMs) {
  if (pollTimer || connecting || document.visibilityState !== 'visible') return;
  if (Date.now() - lastMessageAt > maxSilenceMs) connect();
}
// 別のアプリに切り替えて1分たったら、ライブ配信を切る(戻ってきたらつなぎ直す)。
// 開きっぱなしの画面があると「使っている人がいる」とみなして、Spotifyの確認を続けてしまうため
let hiddenTimer = null;
document.addEventListener('visibilitychange', () => {
  clearTimeout(hiddenTimer);
  if (document.visibilityState !== 'hidden') return;
  hiddenTimer = setTimeout(() => {
    if (document.visibilityState !== 'hidden') return;
    if (es) {
      es.close();
      es = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    lastMessageAt = 0;
  }, 60000);
});
document.addEventListener('visibilitychange', () => {
  // 新しい版が出ていたら、画面に戻ってきたときに読み込み直す(古い画面のままだと動かない機能がある)。
  // 名前などを入力している途中なら、消えないように読み込み直さない
  const typing = !!document.querySelector('.modal:not(.hidden)');
  if (document.visibilityState === 'visible' && newVersionReady && !typing) location.reload();
  else reconnectIfStale(5000);
});
window.addEventListener('pageshow', () => reconnectIfStale(5000));
setInterval(() => reconnectIfStale(45000), 10000);

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    try {
      applyState(await jsonFetch('/api/state?clientId=' + clientId));
    } catch { /* 次回に再試行 */ }
  }, 3000);
}
connect();

// ---------------------------------------------------------------------------
// 描画
// ---------------------------------------------------------------------------

// ---- 曲ごとの操作(お気に入りに追加 / Spotifyで開く) ----

const trackIdOf = (uri) => (/^spotify:track:([A-Za-z0-9]+)$/.exec(uri || '') || [])[1] || null;
/** 自分のお気に入りに入っているか { uri: true/false }(確認済みの曲だけ) */
const savedMap = new Map();
const savedLoading = new Set();

function trackActions(uri) {
  const id = trackIdOf(uri);
  if (!id) return '';
  const saved = savedMap.get(uri) === true;
  return `<button class="btn-icon btn-save${saved ? ' saved' : ''}" data-save="${esc(uri)}"
      aria-label="${saved ? 'お気に入りに追加済み' : 'お気に入りに追加'}">${saved ? '♥' : '♡'}</button>
    <a class="btn-icon" href="https://open.spotify.com/track/${esc(id)}" target="_blank" rel="noopener"
      aria-label="Spotifyで開く">↗</a>`;
}

/** 再生中・再生履歴の曲が自分のお気に入りに入っているかをまとめて確認する */
async function refreshSaved() {
  if (!guest.connected || !state) return;
  const uris = [];
  if (state.playback && state.playback.active && state.playback.track) uris.push(state.playback.track.uri);
  if (!$('history-body').classList.contains('hidden')) for (const t of state.history) uris.push(t.uri);
  const need = [...new Set(uris)].filter((u) => trackIdOf(u) && !savedMap.has(u) && !savedLoading.has(u));
  if (!need.length) return;
  need.forEach((u) => savedLoading.add(u));
  let saved = {};
  try {
    const r = await jsonFetch(`/api/my/saved?clientId=${clientId}&uris=${encodeURIComponent(need.join(','))}`);
    saved = r.saved || {};
  } catch { /* 確認できなければ♡のまま */ }
  need.forEach((u) => {
    savedMap.set(u, saved[u] === true);
    savedLoading.delete(u);
  });
  render();
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-save]');
  if (!btn) return;
  const uri = btn.dataset.save;
  if (savedMap.get(uri) === true) return;
  if (!guest.connected) {
    if (confirm('お気に入りに追加するには、あなたのSpotifyとの連携が必要です。連携しますか？')) location.href = guestLoginUrl();
    return;
  }
  btn.disabled = true;
  try {
    await jsonFetch('/api/my/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, uri }),
    });
    savedMap.set(uri, true);
    render();
  } catch (err) {
    if (err.data && (err.data.needReconnect || err.data.needConnect)) {
      if (confirm(err.message + '\n今から連携しますか？')) location.href = guestLoginUrl();
    } else {
      alert(err.message);
    }
  } finally {
    btn.disabled = false;
  }
});

function trackRow(t, opts = {}) {
  const tags = [];
  if (t.source === 'playlist' || t.addedBy == null) {
    tags.push('<span class="tag playlist">プレイリスト</span>');
  } else if (t.owner === myOwner) {
    tags.push(`<span class="tag mine">${esc(t.addedBy)}</span>`);
  } else {
    tags.push(`<span class="tag">${esc(t.addedBy)}</span>`);
  }
  if (t.local) tags.push('<span class="tag local">ローカル</span>');
  if (opts.queued) tags.push('<span class="tag queued">投入済み</span>');
  const buttons = [];
  if (opts.movable && !opts.queued) {
    const upDis = opts.canUp === false ? ' disabled' : '';
    const downDis = opts.canDown === false ? ' disabled' : '';
    buttons.push(`<button class="btn-move" data-move-up="${esc(t.id)}"${upDis}>↑</button>`);
    buttons.push(`<button class="btn-move" data-move-down="${esc(t.id)}"${downDis}>↓</button>`);
  }
  if (opts.removable && !opts.queued) {
    buttons.push(`<button class="btn-remove" data-remove="${esc(t.id)}">✕</button>`);
  }
  if (opts.actions) buttons.push(trackActions(t.uri));
  return `<li>
    ${opts.num != null ? `<span class="num">${opts.num}</span>` : ''}
    <img src="${esc(t.image || '')}" alt="" onerror="this.style.visibility='hidden'">
    <div class="t-main">
      <div class="t-name">${esc(t.name)}</div>
      <div class="t-artist">${esc(t.artists)}</div>
    </div>
    ${tags.join('')}
    ${buttons.join('')}
  </li>`;
}

function bindListButtons(container) {
  container.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await jsonFetch(`/api/queue/${encodeURIComponent(btn.dataset.remove)}?clientId=${clientId}`, { method: 'DELETE' });
      } catch (e) { alert(e.message); }
    });
  });
  const move = (id, dir) =>
    jsonFetch(`/api/queue/${encodeURIComponent(id)}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, dir }),
    }).catch((e) => alert(e.message));
  container.querySelectorAll('[data-move-up]').forEach((btn) => {
    btn.addEventListener('click', () => move(btn.dataset.moveUp, 'up'));
  });
  container.querySelectorAll('[data-move-down]').forEach((btn) => {
    btn.addEventListener('click', () => move(btn.dataset.moveDown, 'down'));
  });
}

function render() {
  if (!state) return;
  renderState();
  refreshSaved();
}

/** Spotifyに止められている間のお知らせ(いつ再開するか) */
function rateLimitText() {
  const left = rateLimitUntil - Date.now();
  const when =
    left <= 0
      ? 'まもなく自動で再開します'
      : (() => {
          const at = new Date(rateLimitUntil);
          const hm = `${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`;
          const min = Math.ceil(left / 60000);
          const wait = min < 60 ? `あと約${min}分` : `あと約${Math.floor(min / 60)}時間${min % 60 ? (min % 60) + '分' : ''}`;
          const day = at.toDateString() === new Date().toDateString() ? '' : `${at.getMonth() + 1}/${at.getDate()} `;
          return `${day}${hm}ごろ（${wait}）に自動で再開します`;
        })();
  return (
    '⏳ Spotifyから「アクセスが多すぎる」と言われたため、Spotifyへの接続を一時的に止めています。' +
    when +
    '。今流れている曲と「次に再生」の1曲はそのまま流れ、リクエストは再開後に順番に流します。'
  );
}
// 止められている間はサーバーから更新が届かないので、残り時間の表示だけ自分で進める
setInterval(() => {
  if (rateLimitUntil && state) renderState();
}, 30000);

function renderState() {

  $('app-version').textContent = 'バージョン ' + (state.version || '不明(古い版)');

  // バナー
  const banner = $('banner');
  if (!state.authorized) {
    // 連携を解除した直後は、そのお知らせを優先して出す
    banner.textContent =
      state.notice || 'ホストのSpotifyが連携されていません。「ホスト画面」からホストがログインしてください。';
    banner.classList.remove('hidden');
  } else if (rateLimitUntil) {
    banner.textContent = rateLimitText();
    banner.classList.remove('hidden');
  } else if (state.pollError) {
    banner.textContent = 'Spotifyとの通信でエラー: ' + state.pollError;
    banner.classList.remove('hidden');
  } else if (state.notice) {
    banner.textContent = state.notice;
    banner.classList.remove('hidden');
  } else if (state.playback && !state.playback.active) {
    banner.textContent = 'Spotifyで再生中のデバイスが見つかりません。ホストのスマホ/PCのSpotifyアプリで何か1曲再生を始めてください。あとは自動でキューに繋がります。';
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }

  // 再生中
  const np = $('now-playing');
  if (state.playback && state.playback.active) {
    const p = state.playback;
    const by = p.addedBy
      ? `<div class="np-by"><span class="tag ${p.owner && p.owner === myOwner ? 'mine' : ''}">${esc(p.addedBy)}</span> のリクエスト</div>`
      : '';
    np.innerHTML = `
      <img src="${esc(p.track.imageLarge || p.track.image || '')}" alt="" onerror="this.style.visibility='hidden'">
      <div>
        <div class="np-title">${esc(p.track.name)}${p.track.local ? ' <span class="tag local">ローカル</span>' : ''}</div>
        <div class="np-artist">${esc(p.track.artists)}</div>
        ${by}
        ${p.isPlaying ? '' : '<div class="np-paused">⏸ 一時停止中</div>'}
        <div class="muted" style="margin-top:4px;font-size:0.75rem">📱 ${esc(p.device || '')}</div>
        <div class="np-actions">${trackActions(p.track.uri)}</div>
      </div>`;
    $('progress-wrap').classList.remove('hidden');
  } else {
    np.innerHTML = '<div class="muted">再生中の曲はありません</div>';
    $('progress-wrap').classList.add('hidden');
  }
  renderControls();

  // 次に再生。自分が追加した曲はこの一覧から直接 並べ替え / 取り消し できる
  const preview = $('preview');
  const queuedId = state.queuedTrack ? state.queuedTrack.id : null;
  const myIds = state.preview.filter((t) => t.owner === myOwner).map((t) => t.id);
  preview.innerHTML = state.preview
    .map((t, i) => {
      const mine = t.owner === myOwner;
      const pos = mine ? myIds.indexOf(t.id) : -1;
      return trackRow(t, {
        num: i + 1,
        queued: t.id === queuedId,
        movable: mine,
        removable: mine,
        // 自分の曲の中での端では、動かせない向きのボタンを無効にする
        canUp: pos > 0,
        canDown: pos >= 0 && pos < myIds.length - 1,
      });
    })
    .join('');
  $('preview-empty').classList.toggle('hidden', state.preview.length > 0);
  bindListButtons(preview);

  // 履歴
  $('history').innerHTML = state.history.map((t) => trackRow(t, { actions: true })).join('');
  $('history-empty').classList.toggle('hidden', state.history.length > 0);
  $('history-count').textContent = state.history.length ? `（${state.history.length}曲）` : '';

  // ホスト設定
  const auth = $('auth-area');
  let authHtml;
  if (state.authorized) {
    authHtml = `<div class="muted">✅ Spotify連携済み${state.host ? '（' + esc(state.host) + '）' : ''}</div>
      <button id="host-disconnect" class="btn btn-wide" style="margin-top:8px">🔌 ホストの連携を解除する</button>
      <div class="muted" style="margin-top:6px;font-size:0.75rem">解除すると、このアプリはSpotifyを操作しなくなり、Spotifyアプリで自由に曲順を変えられます。リクエストは残り、もう一度ログインすると続きから再開します。</div>`;
  } else {
    authHtml = `<a class="btn btn-primary" data-with-code="${esc('/login?clientId=' + clientId)}" href="${esc(withCode('/login?clientId=' + clientId))}">Spotifyでログイン（ホストのみ）</a>
      <div class="muted" style="margin-top:8px">${
        location.protocol === 'https:'
          ? '※ 音楽を流すSpotifyアカウントの持ち主（ホスト）だけが押してください'
          : '※ この操作はサーバーを動かしているPC上のブラウザ（http://127.0.0.1:8888）で行ってください'
      }</div>`;
  }
  // 状態は数秒ごとに届くので、中身が変わったときだけ描き直す(押している最中にボタンが消えないように)
  if (auth.dataset.rendered !== authHtml) {
    auth.innerHTML = authHtml;
    auth.dataset.rendered = authHtml;
  }
  const clearable = state.pending.filter((t) => !t.queued).length;
  const clearBtn = $('clear-requests-btn');
  clearBtn.textContent = clearable ? `🧹 リクエストを全部消す（${clearable}曲）` : '🧹 リクエストを全部消す';
  clearBtn.disabled = clearable === 0;
  const fb = state.fallback;
  let info = fb ? `設定中: ${fb.name}（${fb.count}曲）` : '未設定';
  if (fb && fb.localCount) {
    info += `\nローカルファイル${fb.localCount}曲を含みます。音楽を流している端末にそのファイルが入っていれば流れ、無ければ飛ばします。`;
  }
  if (fb && fb.skippedCount) info += `\n流せなかった${fb.skippedCount}曲は飛ばしています（プレイリストを選び直すと再挑戦します）。`;
  $('playlist-info').textContent = info;
}

// プログレスバー
setInterval(() => {
  if (!state || !state.playback || !state.playback.active) return;
  const p = state.playback;
  let progress = p.progressMs;
  if (p.isPlaying) progress += Date.now() - p.fetchedAt;
  const pct = p.track.durationMs ? Math.min(100, (progress / p.track.durationMs) * 100) : 0;
  $('progress-bar').style.width = pct + '%';
}, 1000);

// ---------------------------------------------------------------------------
// 曲追加(検索/お気に入り/プレイリスト共通)
// ---------------------------------------------------------------------------

const LOCAL_NOT_ALLOWED =
  'ローカルファイルの曲は、音楽を流している端末（ホストのPC・スマホ）にしか入っていないため、' +
  'ホスト本人が自分のプレイリストから追加したときだけ流せます。';

/**
 * 曲の一覧を表示する。opts.localAllowed はローカルファイルの曲を追加できるか
 * (ホスト本人のSpotifyで連携しているときだけ)。
 */
function addRowHtml(t, i, opts) {
  const blocked = t.local && !opts.localAllowed;
  return `<li${blocked ? ' class="unavailable"' : ''}>
    <img src="${esc(t.image || '')}" alt="" onerror="this.style.visibility='hidden'">
    <div class="t-main">
      <div class="t-name">${esc(t.name)}</div>
      <div class="t-artist">${esc(t.artists)}</div>
    </div>
    ${t.local ? '<span class="tag local">ローカル</span>' : ''}
    ${blocked
      ? `<button class="btn-add btn-blocked" data-local-info="${i}" aria-label="追加できない理由">？</button>`
      : `<button class="btn-add" data-add="${i}">＋</button>`}
  </li>`;
}

/** 曲の一覧を描く(＋で追加できる)。tracks はこの一覧が持ち、後から appendAddList で足せる */
function renderAddList(container, tracks, opts = {}) {
  container._addTracks = tracks;
  container._addOpts = opts;
  container.innerHTML = tracks.map((t, i) => addRowHtml(t, i, opts)).join('');
  bindAddList(container);
  applyListHeight();
}

/** 一覧の後ろに曲を足す(長いプレイリストを読み込みながら表示する。スクロール位置はそのまま) */
function appendAddList(container, more) {
  const tracks = container._addTracks;
  const from = tracks.length;
  tracks.push(...more);
  container.insertAdjacentHTML('beforeend', more.map((t, i) => addRowHtml(t, from + i, container._addOpts)).join(''));
}

/** ＋ボタンの処理(一覧ごとに1回だけ登録する) */
function bindAddList(container) {
  if (container._addBound) return;
  container._addBound = true;
  container.addEventListener('click', async (e) => {
    if (e.target.closest('[data-local-info]')) return alert(LOCAL_NOT_ALLOWED);
    const btn = e.target.closest('[data-add]');
    if (!btn || !container._addTracks) return;
    if (!myName) return showNameModal();
    if (btn.disabled) return;
    const t = container._addTracks[Number(btn.dataset.add)];
    if (!t) return;
    // 送信中だけ押せなくする(二度押しで意図せず2回入るのを防ぐ)。
    // 追加できたら少しの間 ✓ を見せて、また＋に戻す(同じ曲をもう一度入れたいこともあるため)
    btn.disabled = true;
    btn.textContent = '…';
    try {
      const r = await jsonFetch('/api/queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...t, user: myName, clientId }),
      });
      // 順番は、ほかの人の追加で公平になるよう後から変わることがあるので「今のところ」
      toast(r.position ? `追加しました（今のところ${r.position}番目）` : '追加しました');
      btn.textContent = '✓';
      btn.classList.add('added');
      setTimeout(() => {
        btn.textContent = '＋';
        btn.classList.remove('added');
        btn.disabled = false;
      }, 1200);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = '＋';
      if (err.data && err.data.needName) showNameModal(err.message);
      else alert(err.message);
    }
  });
}

// ---------------------------------------------------------------------------
// 曲さがし一覧の高さ調整(つまみをドラッグ。設定は端末に保存する)
// ---------------------------------------------------------------------------

const LIST_IDS = ['search-results', 'liked-list', 'pl-list'];
const MIN_LIST_H = 140;
let listHeight = Number(localStorage.getItem('jam.listHeight')) || 340;

function applyListHeight() {
  for (const id of LIST_IDS) {
    const el = $(id);
    // 中身が無いときに空の箱が残らないよう、高さは一覧がある時だけ適用する
    if (el.children.length) {
      el.style.height = listHeight + 'px';
      el.style.maxHeight = 'none';
    } else {
      el.style.height = '';
      el.style.maxHeight = '';
    }
  }
}
applyListHeight();

(() => {
  const handle = $('list-resize');
  let drag = null;

  const visibleList = () =>
    LIST_IDS.map($).find((el) => el.offsetParent !== null) || $('search-results');

  handle.addEventListener('pointerdown', (e) => {
    const list = visibleList();
    drag = { y: e.clientY, h: list.getBoundingClientRect().height };
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  handle.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const maxH = Math.round(window.innerHeight * 0.85);
    listHeight = Math.max(MIN_LIST_H, Math.min(maxH, Math.round(drag.h + (e.clientY - drag.y))));
    applyListHeight();
  });

  const end = () => {
    if (!drag) return;
    drag = null;
    localStorage.setItem('jam.listHeight', String(listHeight));
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
})();

// ---------------------------------------------------------------------------
// タブ切り替え
// ---------------------------------------------------------------------------

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    for (const name of ['search', 'liked', 'playlists']) {
      $('tab-' + name).classList.toggle('hidden', name !== tab.dataset.tab);
    }
    applyListHeight();
    if (tab.dataset.tab === 'liked' && guest.connected && !likedLoaded) loadLiked(0);
    if (tab.dataset.tab === 'playlists' && guest.connected && !playlistsLoaded) loadPlaylists();
  });
});

// ---------------------------------------------------------------------------
// 検索タブ
// ---------------------------------------------------------------------------

let searchTimer = null;
/** この端末で検索した結果(同じ言葉ならサーバーにも聞かない) */
const searchCache = new Map();
// 打ち終わって少し(0.5秒)たってから検索する。1文字ごとに検索すると、Spotifyへのアクセスがすぐ増えるため
$('search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(doSearch, 500);
});

let searchSeq = 0;
async function doSearch() {
  const q = $('search-input').value.trim();
  const box = $('search-results');
  if (!q) {
    box.innerHTML = '';
    return;
  }
  const seq = ++searchSeq;
  try {
    let tracks = searchCache.get(q);
    if (!tracks) {
      tracks = (await jsonFetch('/api/search?q=' + encodeURIComponent(q))).tracks;
      searchCache.set(q, tracks);
      if (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value);
    }
    if (seq !== searchSeq) return; // もっと新しい検索が始まっている
    renderAddList(box, tracks);
  } catch (e) {
    if (seq !== searchSeq) return;
    box.innerHTML = `<li class="muted">${esc(e.message)}</li>`;
  }
}

// ---------------------------------------------------------------------------
// お気に入りタブ
// ---------------------------------------------------------------------------

let likedLoaded = false;
let likedTracks = [];
let likedNextOffset = null;

let likedLoading = false;
let likedToken = 0; // ログアウトしたら、読み込み途中の結果は捨てる

async function loadLiked(offset) {
  if (likedLoading) return;
  const token = likedToken;
  likedLoaded = true;
  likedLoading = true;
  const list = $('liked-list');
  if (offset === 0) {
    likedTracks = [];
    list.innerHTML = '<li class="muted">読み込み中…</li>';
  }
  try {
    const json = await jsonFetch(`/api/my/liked?clientId=${clientId}&offset=${offset}`);
    if (token !== likedToken) return;
    if (offset === 0) {
      likedTracks = json.tracks.slice();
      renderAddList(list, likedTracks);
    } else {
      appendAddList(list, json.tracks);
    }
    likedNextOffset = json.nextOffset;
    $('liked-more').classList.toggle('hidden', likedNextOffset == null);
  } catch (e) {
    if (token !== likedToken) return;
    if (offset === 0) list.innerHTML = `<li class="muted">${esc(e.message)}</li>`;
    else alert(e.message);
    onGuestError(e);
  } finally {
    if (token === likedToken) likedLoading = false;
  }
}

$('liked-more').addEventListener('click', () => {
  if (likedNextOffset != null) loadLiked(likedNextOffset);
});
// 一覧の下の方までスクロールしたら、続きを自動で読み込む(「もっと見る」を押さなくてよい)
$('liked-list').addEventListener('scroll', () => {
  const el = $('liked-list');
  if (likedNextOffset != null && el.scrollTop + el.clientHeight > el.scrollHeight - 300) loadLiked(likedNextOffset);
});

// ---------------------------------------------------------------------------
// マイプレイリストタブ
// ---------------------------------------------------------------------------

let playlistsLoaded = false;
let plTracks = [];
let plNextOffset = null;
let plLocalAllowed = false;
let currentPlaylist = null;

// ---- プレイリスト一覧の共通部品(全件読み込み・★ピン留め・名前で絞り込み) ----

/**
 * ★を付けたプレイリスト(この端末にだけ保存)。
 * Spotifyのフォルダ分けやピン留めはSpotifyのAPIから取得できないため、その代わりに使う。
 */
const PIN_KEY = 'jam.pinnedPlaylists';
const pinnedPlaylists = (() => {
  try {
    return new Set(JSON.parse(localStorage.getItem(PIN_KEY) || '[]'));
  } catch {
    return new Set();
  }
})();
function togglePin(id) {
  if (pinnedPlaylists.has(id)) pinnedPlaylists.delete(id);
  else pinnedPlaylists.add(id);
  try {
    localStorage.setItem(PIN_KEY, JSON.stringify([...pinnedPlaylists]));
  } catch { /* 保存できなくても、開いている間は効く */ }
}

/** プレイリスト一覧を最後のページまで続けて読み込む(1回に返ってくるのは最大50件のため) */
async function fetchAllPlaylists(baseUrl) {
  const seen = new Set();
  const playlists = [];
  let hidden = 0;
  let offset = 0;
  for (let page = 0; page < 40 && offset != null; page++) {
    const j = await jsonFetch(`${baseUrl}${baseUrl.includes('?') ? '&' : '?'}offset=${offset}`);
    for (const p of j.playlists || []) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      playlists.push(p);
    }
    hidden += j.hidden || 0;
    offset = j.nextOffset;
  }
  return { playlists, hidden };
}

/**
 * プレイリスト一覧を描く。★を付けたものが上、絞り込み欄の文字を含むものだけ。
 * Spotifyから届いた順番(ライブラリの順)はそのまま保つ。
 */
function renderPlaylistPicker(v) {
  const q = v.filter.value.trim().toLowerCase();
  const shown = v.playlists.filter((p) => !q || String(p.name || '').toLowerCase().includes(q));
  const ordered = [
    ...shown.filter((p) => pinnedPlaylists.has(p.id)),
    ...shown.filter((p) => !pinnedPlaylists.has(p.id)),
  ];
  v.list.innerHTML = ordered.length
    ? ordered
        .map((p) => {
          const pin = pinnedPlaylists.has(p.id);
          return `<li data-pick="${esc(p.id)}" style="cursor:pointer">
            <img src="${esc(p.image || '')}" alt="" onerror="this.style.visibility='hidden'">
            <div class="t-main">
              <div class="t-name">${esc(p.name)}</div>
              <div class="t-artist">${v.sub(p)}</div>
            </div>
            <button class="btn-icon${pin ? ' pinned' : ''}" data-pin="${esc(p.id)}"
              aria-label="${pin ? 'ピン留めを外す' : '上にピン留め'}">${pin ? '★' : '☆'}</button>
            <span class="muted">${v.action}</span>
          </li>`;
        })
        .join('')
    : `<li class="muted">${q ? '見つかりません' : 'プレイリストが見つかりません'}</li>`;
  const notes = [`全${v.playlists.length}件。☆を押すと上にピン留めできます（この端末だけ）`];
  if (v.hidden) notes.push(`他の人が作ったプレイリスト${v.hidden}件は、Spotifyの制限で中身を読めないため出していません`);
  v.note.textContent = notes.join('\n');
  v.list.querySelectorAll('[data-pin]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePin(btn.dataset.pin);
      renderPlaylistPicker(v);
    });
  });
  v.list.querySelectorAll('[data-pick]').forEach((li) => {
    li.addEventListener('click', () => {
      const p = v.playlists.find((x) => x.id === li.dataset.pick);
      if (p) v.onPick(p);
    });
  });
  applyListHeight();
}

/** マイプレイリストタブの一覧(一度読み込んだら、戻るときは読み直さない) */
let guestPicker = null;

async function loadPlaylists() {
  playlistsLoaded = true;
  currentPlaylist = null;
  $('pl-back-row').classList.add('hidden');
  $('pl-more').classList.add('hidden');
  const list = $('pl-list');
  list.innerHTML = '<li class="muted">読み込み中…</li>';
  try {
    const { playlists, hidden } = await fetchAllPlaylists(`/api/my/playlists?clientId=${clientId}`);
    guestPicker = {
      list,
      filter: $('pl-filter'),
      note: $('pl-note'),
      playlists,
      hidden,
      sub: (p) => countLabel(p.count),
      action: '›',
      onPick: (p) => openPlaylist(p),
    };
    showPlaylistList();
  } catch (e) {
    list.innerHTML = `<li class="muted">${esc(e.message)}</li>`;
    onGuestError(e);
  }
}

function showPlaylistList() {
  if (!guestPicker) return loadPlaylists();
  currentPlaylist = null;
  $('pl-back-row').classList.add('hidden');
  $('pl-more').classList.add('hidden');
  $('pl-tools').classList.remove('hidden');
  $('pl-filter').oninput = () => renderPlaylistPicker(guestPicker);
  renderPlaylistPicker(guestPicker);
}

/** 読み込み中のプレイリストを見分ける番号(別のプレイリストを開いたら、前の読み込みは捨てる) */
let plLoadToken = 0;
/** 一度に続けて読み込むページ数の上限(1ページ最大50曲。これを超える分は「もっと見る」で続ける) */
const PL_AUTO_PAGES = 60;

async function openPlaylist(p) {
  const token = ++plLoadToken;
  currentPlaylist = p;
  plTracks = [];
  $('pl-tools').classList.add('hidden');
  $('pl-back-row').classList.remove('hidden');
  $('pl-more').classList.add('hidden');
  $('pl-title').textContent = p.name;
  $('pl-list').innerHTML = '<li class="muted">読み込み中…</li>';
  await loadPlaylistPages(p, 0, token);
}

/**
 * プレイリストの曲を最後まで続けて読み込み、届いた分から順に表示する。
 * (以前は50曲ずつで「もっと見る」を押す必要があり、長いプレイリストが途中で切れているように見えた)
 */
async function loadPlaylistPages(p, offset, token) {
  const list = $('pl-list');
  let pages = 0;
  try {
    while (offset != null && pages < PL_AUTO_PAGES) {
      const json = await jsonFetch(`/api/my/playlist-tracks?clientId=${clientId}&id=${p.id}&offset=${offset}`);
      if (token !== plLoadToken) return; // 別のプレイリストを開いた・一覧に戻った
      plLocalAllowed = !!json.localAllowed;
      if (offset === 0) {
        plTracks = json.tracks.slice();
        renderAddList(list, plTracks, { localAllowed: plLocalAllowed });
      } else {
        appendAddList(list, json.tracks);
      }
      offset = json.nextOffset;
      pages++;
      $('pl-title').textContent = `${p.name}（${plTracks.length}曲${offset != null ? '・読み込み中…' : ''}）`;
      // Spotifyへ一気に何十回も聞くとアクセス制限にかかりやすいので、少し間をあける
      if (offset != null) await new Promise((r) => setTimeout(r, 250));
    }
    if (!plTracks.length) list.innerHTML = '<li class="muted">このプレイリストに追加できる曲はありません</li>';
  } catch (e) {
    if (token !== plLoadToken) return;
    if (!plTracks.length) list.innerHTML = `<li class="muted">${esc(e.message)}</li>`;
    else alert('続きの読み込みに失敗しました: ' + e.message + '\n「もっと見る」でもう一度読み込めます');
    onGuestError(e);
  }
  plNextOffset = offset;
  $('pl-more').classList.toggle('hidden', plNextOffset == null);
  $('pl-title').textContent = `${p.name}（${plTracks.length}曲${plNextOffset != null ? '・続きあり' : ''}）`;
}

$('pl-back').addEventListener('click', () => {
  plLoadToken++;
  showPlaylistList();
});
$('pl-more').addEventListener('click', () => {
  if (!currentPlaylist || plNextOffset == null) return;
  $('pl-more').classList.add('hidden');
  loadPlaylistPages(currentPlaylist, plNextOffset, plLoadToken);
});

// ---------------------------------------------------------------------------
// ホスト設定
// ---------------------------------------------------------------------------

// 再生履歴は開閉できる(初期状態は閉じる。開閉状態は端末ごとに覚えておく)
function setHistoryOpen(open) {
  $('history-body').classList.toggle('hidden', !open);
  if (open) refreshSaved();
  $('history-toggle').querySelector('.chev').classList.toggle('open', open);
  try {
    localStorage.setItem('jam.historyOpen', open ? '1' : '0');
  } catch { /* 保存できなくても動作には影響しない */ }
}
setHistoryOpen((() => {
  try {
    return localStorage.getItem('jam.historyOpen') === '1';
  } catch {
    return false;
  }
})());
$('history-toggle').addEventListener('click', () => {
  setHistoryOpen($('history-body').classList.contains('hidden'));
});

function closeHostPlaylists() {
  $('host-pl-list').innerHTML = '';
  $('host-pl-tools').classList.add('hidden');
  $('host-pl-browse').textContent = '📀 自分のプレイリスト一覧から選ぶ';
}

$('host-pl-browse').addEventListener('click', async () => {
  const list = $('host-pl-list');
  // 開いている状態でもう一度押したら閉じる
  if (list.innerHTML !== '') return closeHostPlaylists();
  $('host-pl-browse').textContent = '📀 一覧を閉じる';
  list.innerHTML = '<li class="muted">読み込み中…</li>';
  try {
    const { playlists, hidden } = await fetchAllPlaylists('/api/host/playlists');
    const picker = {
      list,
      filter: $('host-pl-filter'),
      note: $('host-pl-note'),
      playlists,
      hidden,
      sub: (p) => countLabel(p.count) + (p.owner ? ' / ' + esc(p.owner) : ''),
      action: '選ぶ',
      onPick: async (p) => {
        $('playlist-info').textContent = '読み込み中…';
        try {
          await jsonFetch('/api/playlist', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ playlist: p.id, name: p.name, image: p.image }),
          });
          closeHostPlaylists();
        } catch (e) {
          $('playlist-info').textContent = 'エラー: ' + e.message;
        }
      },
    };
    $('host-pl-tools').classList.remove('hidden');
    picker.filter.value = '';
    picker.filter.oninput = () => renderPlaylistPicker(picker);
    renderPlaylistPicker(picker);
  } catch (e) {
    list.innerHTML = `<li class="muted">${esc(e.message)}</li>`;
  }
});

$('playlist-save').addEventListener('click', async () => {
  const v = $('playlist-input').value.trim();
  if (!v) return;
  $('playlist-info').textContent = '読み込み中…';
  try {
    await jsonFetch('/api/playlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playlist: v }),
    });
    $('playlist-input').value = '';
  } catch (e) {
    $('playlist-info').textContent = 'エラー: ' + e.message;
  }
});

$('auth-area').addEventListener('click', async (e) => {
  const btn = e.target.closest('#host-disconnect');
  if (!btn) return;
  const ok = confirm(
    'ホストのSpotify連携を解除しますか？\n\n' +
      '・このアプリはSpotifyの再生を操作しなくなります（Spotifyアプリで自由に曲順を変えられます）\n' +
      '・リクエストとプレイリストの設定は残ります\n' +
      '・また使うときは、ホストがもう一度「Spotifyでログイン」を押してください\n' +
      '・Spotifyの「次に再生」にすでに入っている曲は残ります'
  );
  if (!ok) return;
  btn.disabled = true;
  try {
    await jsonFetch('/api/host/disconnect', { method: 'POST' });
    applyState(await jsonFetch('/api/state?clientId=' + clientId));
  } catch (err) {
    alert(err.message);
    btn.disabled = false;
  }
});

$('clear-requests-btn').addEventListener('click', async () => {
  const n = state ? state.pending.filter((t) => !t.queued).length : 0;
  if (!n) return;
  if (!confirm(`リクエスト待ちの曲（${n}曲）を全部消しますか？\n\n・元には戻せません\n・Spotifyに「投入済み」の1曲は消せません`)) return;
  $('clear-requests-btn').disabled = true;
  try {
    const r = await jsonFetch('/api/host/clear-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId }),
    });
    toast(`${r.removed}曲消しました`);
  } catch (e) {
    alert(e.message);
    $('clear-requests-btn').disabled = false;
  }
});

// ---- 「再生中」の欄のボタン(戻る・一時停止/再生・次へ) ----

/** 操作の途中か(終わるまで、ボタンを押せないようにする) */
let controlBusy = false;
/** ホストの端末(ホスト画面を開いているか、ホスト用の合言葉を覚えている)にだけ出す */
function renderControls() {
  const p = state && state.playback;
  // 長く止めて端末が見えなくなったときも、▶ だけは残す(最後に流していた端末で再生し直す)
  const usable = !!(p && (p.active || p.canResume));
  $('np-controls').classList.toggle('hidden', !(usable && state.authorized && (isHostView() || hostCode)));
  const playing = !!(p && p.isPlaying);
  const main = $('np-toggle');
  main.classList.toggle('paused', !playing);
  main.title = playing ? '一時停止' : '再生';
  main.setAttribute('aria-label', main.title);
  const locked = controlBusy || rateLimitUntil > Date.now();
  main.disabled = locked;
  $('np-back').disabled = $('np-next').disabled = locked || !(p && p.active);
}
async function pressControl(url, body) {
  if (controlBusy) return;
  controlBusy = true;
  renderControls();
  try {
    await jsonFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
  } catch (e) {
    alert(e.message);
  } finally {
    controlBusy = false;
    renderControls();
  }
}
$('np-back').addEventListener('click', () => pressControl('/api/host/player', { action: 'back' }));
$('np-next').addEventListener('click', () => pressControl('/api/skip'));
$('np-toggle').addEventListener('click', () =>
  pressControl('/api/host/player', { action: state && state.playback && state.playback.isPlaying ? 'pause' : 'resume' })
);

$('skip-btn').addEventListener('click', async () => {
  if (!confirm('再生中の曲をスキップしますか？')) return;
  try {
    await jsonFetch('/api/skip', { method: 'POST' });
  } catch (e) {
    alert(e.message);
  }
});

// ---------------------------------------------------------------------------
// ホスト画面(同じページを #host で切り替える): 参加者一覧・登録のお願い
// ---------------------------------------------------------------------------

function applyView() {
  const host = isHostView();
  document.body.classList.toggle('view-host', host);
  $('app-title').textContent = host ? '⚙️ ホスト画面' : '🎵 Jam Queue Manager';
  document.title = host ? 'ホスト画面 - Jam Queue Manager' : 'Jam Queue Manager';
  if (host) loadMembers();
  else if (!myName && !handoffPending) showNameModal();
  if (state) render();
}
window.addEventListener('hashchange', () => {
  applyView();
  window.scrollTo(0, 0);
});

function agoLabel(at, now) {
  if (!at) return '';
  const min = Math.floor((now - at) / 60000);
  if (min < 1) return 'さっき';
  if (min < 60) return `${min}分前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}時間前`;
  return `${Math.floor(h / 24)}日前`;
}

function memberRow(m, now, canKick) {
  const tags = [];
  if (m.key === myOwner) tags.push('<span class="tag mine">あなた</span>');
  if (m.host) tags.push('<span class="tag host">ホスト</span>');
  if (m.regRequested) tags.push('<span class="tag wait">登録待ち</span>');
  const sub = [];
  sub.push(m.spotify ? `🎧 ${esc(m.spotify)}` : m.host ? '🎵 ホストとしてSpotifyにログイン中' : 'Spotify連携なし');
  if (m.pending) sub.push(`リクエスト待ち ${m.pending}曲`);
  if (m.played) sub.push(`最近流れた ${m.played}曲`);
  const name = m.name || (m.host ? 'ホスト' : '（名前未設定）');
  const kick = m.spotify && canKick
    ? `<button class="btn btn-small btn-kick" data-kick="${esc(m.key)}" data-kick-name="${esc(name)}">ログアウトさせる</button>`
    : '';
  // 参加者一覧から消す(Spotify連携していない人も)。ホストの端末と自分は消せない
  const remove = canKick && !m.host && m.key !== myOwner
    ? `<button class="btn btn-small btn-kick" data-remove="${esc(m.key)}" data-remove-name="${esc(name)}" data-remove-pending="${Number(m.pending) || 0}">消す</button>`
    : '';
  return `<li>
    <span class="m-dot${m.online ? ' on' : ''}"></span>
    <div class="m-main">
      <div class="m-name">${esc(name)}</div>
      <div class="m-sub">${sub.join('・')}</div>
      ${tags.length ? `<div class="m-tags">${tags.join('')}</div>` : ''}
    </div>
    <div class="m-side">
      <span class="m-when${m.online ? ' on' : ''}">${m.online ? '開いている' : esc(agoLabel(m.lastSeen, now))}</span>
      ${kick}${remove}
    </div>
  </li>`;
}

function regRequestsHtml(r) {
  if (!r.requests.length) return '';
  const rows = r.requests
    .map((q) => {
      const who = `<div class="reg-name">${esc(q.name || '（名前未設定）')}</div>`;
      if (!r.isHostDevice) return `<div class="reg-row">${who}</div>`;
      return `<div class="reg-row">${who}
        <span class="reg-email">${esc(q.email)}</span>
        <button class="btn btn-small" data-copy-email="${esc(q.email)}">コピー</button>
        <button class="btn btn-small btn-primary" data-reg-done="${esc(q.key)}">登録した</button>
      </div>`;
    })
    .join('');
  const guide = r.isHostDevice
    ? `<ol>
        <li><a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">Spotify Dashboard ↗</a> を開いて、このアプリを選ぶ</li>
        <li>「User Management」に名前とメールアドレスを追加する（最大5人）</li>
        <li>下の「登録した」を押す。友だちには「Spotifyと連携する」をもう一度押してもらう</li>
      </ol>`
    : `<p class="muted small-note">メールアドレスは、ホストとしてログインした端末でだけ見られます。</p>
      <a class="btn btn-small" data-with-code="${esc('/login?verify=1&clientId=' + clientId)}" href="${esc(withCode('/login?verify=1&clientId=' + clientId))}">この端末でホストとして確認する</a>
      <p class="muted small-note">（今音楽を流しているホストのSpotifyアカウントでログインしたときだけ、見られるようになります）</p>`;
  return `<div class="reg-box">
      <h3>📩 Spotifyへの登録のお願い（${r.requests.length}人）</h3>
      ${guide}
      ${rows}
    </div>`;
}

/** Spotifyに止められたときの記録で、きっかけになった操作の呼び名 */
const ENDPOINT_LABELS = {
  '/search': '検索',
  '/me/player': '再生の確認',
  '/me/player/queue': '「次に再生」への追加',
  '/me/player/play': '曲の切り替え',
  '/me/player/next': 'スキップ',
  '/me/player/repeat': 'リピートをオフにする',
  '/me': 'アカウントの確認',
  '/me/tracks': 'お気に入りの一覧',
  '/me/library': 'お気に入りに追加',
  '/me/library/contains': 'お気に入りか確認',
  '/me/tracks/contains': 'お気に入りか確認',
  '/me/playlists': 'プレイリストの一覧',
  '/playlists/:id/items': 'プレイリストの曲',
  '/playlists/:id': 'プレイリストの情報',
};
function waitLabel(sec) {
  if (sec < 60) return `${sec}秒`;
  const min = Math.round(sec / 60);
  if (min < 60) return `約${min}分`;
  return `約${Math.floor(min / 60)}時間${min % 60 ? (min % 60) + '分' : ''}`;
}
function timeLabel(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** ホスト画面: Spotifyに止められたとき、Spotifyが指定した待ち時間などをそのまま見せる */
function renderLimitInfo(u) {
  const el = $('limit-info');
  const rl = u && u.lastRateLimit;
  const active = !!(u && u.rateLimitMs);
  // 今止められているか、1週間以内に止められた記録があるときだけ出す
  if (!rl || (!active && Date.now() - rl.at > 7 * 24 * 3600 * 1000)) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const given = rl.retryAfter != null && rl.retryAfter !== '';
  const givenSec = Number(rl.retryAfter);
  const wait = given
    ? `${esc(rl.retryAfter)}${Number.isFinite(givenSec) ? `秒（${waitLabel(givenSec)}）待つように` : ''}`
    : `指定なし（このアプリの判断で${waitLabel(rl.sec)}待ちます）`;
  const what = ENDPOINT_LABELS[rl.endpoint] || '';
  el.classList.toggle('active', active);
  el.classList.remove('hidden');
  el.innerHTML = `<div><b>${active ? '⏳ 今、Spotifyに止められています' : '前回Spotifyに止められたときの記録'}</b></div>
    <dl>
      <dt>止められた時刻</dt><dd>${timeLabel(rl.at)}</dd>
      <dt>Spotifyの指定</dt><dd>${wait}</dd>
      ${active ? `<dt>再開の予定</dt><dd>${timeLabel(Date.now() + u.rateLimitMs)}ごろ</dd>` : ''}
      <dt>種類</dt><dd>${rl.quota ? '回数の上限（QUOTA_EXCEEDED）' : '短い時間のアクセス集中'}</dd>
      <dt>きっかけ</dt><dd>${what ? esc(what) + ' <span class="raw">' + esc(rl.endpoint) + '</span>' : esc(rl.endpoint)}</dd>
      <dt>直前のアクセス</dt><dd>30秒で${Number(rl.calls30s) || 0}回<br>1時間で${Number(rl.callsHour) || 0}回</dd>
    </dl>`;
}

let lastMembersHtml = '';
function renderMembers(r) {
  renderLimitInfo(r.usage);
  const online = r.members.filter((m) => m.online).length;
  const linked = r.members.filter((m) => m.spotify).length;
  $('members-count').textContent = `（今開いている ${online}人・Spotify連携 ${linked}人）`;
  const warn = r.hostCodeSet
    ? ''
    : '<div class="banner">⚠️ ホスト用の合言葉がまだ設定されていません。今はみんな用の合言葉でもホスト画面が開けます。</div>';
  const html =
    warn +
    regRequestsHtml(r) +
    '\u0000' +
    (r.members.length
      ? r.members.map((m) => memberRow(m, r.now, r.isHostDevice)).join('')
      : '<li class="muted">まだ誰もいません</li>');
  // 中身が変わったときだけ描き直す(押している最中にボタンが消えないように)
  if (html === lastMembersHtml) return;
  lastMembersHtml = html;
  const [reg, list] = html.split('\u0000');
  $('reg-requests').innerHTML = reg;
  $('members').innerHTML = list;
}

let membersLoading = false;
async function loadMembers() {
  if (!isHostView() || membersLoading) return;
  membersLoading = true;
  try {
    renderMembers(await jsonFetch('/api/host/members?clientId=' + clientId));
  } catch { /* 次回に再試行 */ }
  membersLoading = false;
}
setInterval(() => {
  if (isHostView() && document.visibilityState === 'visible') loadMembers();
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') loadMembers();
});

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // http(PC版)では使えないことがあるので、昔ながらの方法でコピーする
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch { /* 失敗 */ }
    ta.remove();
    return ok;
  }
}

// ホスト画面から、その人を参加者一覧から消す
$('members').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-remove]');
  if (!btn) return;
  const name = btn.dataset.removeName;
  const pending = Number(btn.dataset.removePending) || 0;
  const ok = confirm(
    `${name} さんを参加者一覧から消しますか？\n\n` +
      '・名前とSpotify連携が消えます\n' +
      '・本人の画面では、名前を入れ直すまで曲を追加できなくなります（入れ直せばまた参加できます）'
  );
  if (!ok) return;
  const songs = pending > 0 && confirm(`${name} さんのリクエスト待ちの曲（${pending}曲）も消しますか？\n（Spotifyに「投入済み」の曲は消せません）\n\nOK: 曲も消す\nキャンセル: 曲は残す`);
  btn.disabled = true;
  try {
    await jsonFetch('/api/host/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, key: btn.dataset.remove, songs }),
    });
    lastMembersHtml = '';
    loadMembers();
  } catch (err) {
    btn.disabled = false;
    alert(err.message);
  }
});

// ホスト画面から、その人のSpotify連携を解除する(勝手にログアウトさせる)
$('members').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-kick]');
  if (!btn) return;
  const ok = confirm(
    `${btn.dataset.kickName} さんのSpotify連携を解除（ログアウト）しますか？\n\n` +
      '・お気に入り・プレイリストから選べなくなります（リクエストした曲はそのまま）\n' +
      '・本人はまた連携し直せます。完全に使えなくするには、Spotify Dashboard の User Management からも外してください'
  );
  if (!ok) return;
  btn.disabled = true;
  try {
    await jsonFetch('/api/host/kick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, key: btn.dataset.kick }),
    });
    lastMembersHtml = '';
    loadMembers();
  } catch (err) {
    btn.disabled = false;
    alert(err.message);
  }
});

$('forget-host-code').addEventListener('click', (e) => {
  e.preventDefault();
  if (!confirm('この端末に覚えているホスト用の合言葉を消しますか？（次にホスト画面を開くとき、また入力が必要になります）')) return;
  forgetHostCode();
  renderControls();
  location.hash = '';
});

$('reg-requests').addEventListener('click', async (e) => {
  const copyBtn = e.target.closest('[data-copy-email]');
  if (copyBtn) {
    const ok = await copyText(copyBtn.dataset.copyEmail);
    copyBtn.textContent = ok ? 'コピーしました' : 'コピーできませんでした';
    setTimeout(() => (copyBtn.textContent = 'コピー'), 1500);
    return;
  }
  const doneBtn = e.target.closest('[data-reg-done]');
  if (doneBtn) {
    doneBtn.disabled = true;
    try {
      await jsonFetch('/api/host/register-done', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, key: doneBtn.dataset.regDone }),
      });
      lastMembersHtml = '';
      loadMembers();
    } catch (err) {
      doneBtn.disabled = false;
      alert(err.message);
    }
  }
});

// 最初の表示(この行より上の準備がすべて済んでから)
applyView();
