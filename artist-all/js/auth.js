// auth.js — Authorization Code with PKCE(Client Secret は使わない)
//
// 保存場所:
//   localStorage   … Client ID・アクセストークン・有効期限・リフレッシュトークン
//                    (ログアウトボタンで消す。Client ID は残す)
//   sessionStorage … PKCE の code_verifier と CSRF 対策の state
//                    (ログイン1回分だけ必要な一時値。使ったら即削除)
//
// 同じオリジン(teln77.github.io)にある既存アプリ「Album Shuffle」と localStorage を
// 共有するため、キーには aa_ の接頭辞を付けて衝突を避ける。

const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';

// 必要最小限のスコープ:
//   playlist-modify-private … 非公開プレイリストの作成と曲の追加
//   playlist-read-private   … 既存プレイリスト一覧・中身の読み取り(追加モード)
//   playlist-modify-public  … 既存の公開プレイリストへの追加(追加モード)
export const SCOPES = 'playlist-modify-private playlist-read-private playlist-modify-public';

const LS_CLIENT_ID = 'aa_client_id';
const LS_ACCESS = 'aa_access_token';
const LS_EXPIRES = 'aa_expires_at';
const LS_REFRESH = 'aa_refresh_token';
const SS_VERIFIER = 'aa_pkce_verifier';
const SS_STATE = 'aa_oauth_state';

// 再ログインが必要な認証エラー(UI はこれを受けたらログイン画面に戻す)
export class AuthError extends Error {
  constructor(message, { needLogin = true } = {}) {
    super(message);
    this.name = 'AuthError';
    this.needLogin = needLogin;
  }
}

export function getClientId() { return localStorage.getItem(LS_CLIENT_ID) || ''; }
export function setClientId(id) { localStorage.setItem(LS_CLIENT_ID, id.trim()); }

// Redirect URI = このページ自身のURL(クエリ・ハッシュなし、末尾スラッシュあり)。
// Dashboard に登録した文字列と1文字でも違うと INVALID_CLIENT になるため、
// "…/artist-all/index.html" で開かれても "…/artist-all/" に揃える。
export function redirectUri() {
  const path = location.pathname.replace(/index\.html$/, '');
  return location.origin + (path.endsWith('/') ? path : path + '/');
}

// バイト列 → base64url(+ → -, / → _, 末尾の = を除去)
function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// 暗号論的乱数から文字列を作る(48バイト → 64文字。仕様上 43〜128文字)
function randomString() {
  return base64url(crypto.getRandomValues(new Uint8Array(48)));
}

// ログイン開始: verifier と state を保存して Spotify の認可画面へ遷移する
export async function beginLogin() {
  const verifier = randomString();
  const state = randomString();
  sessionStorage.setItem(SS_VERIFIER, verifier);
  sessionStorage.setItem(SS_STATE, state);
  // code_challenge = base64url(SHA-256(verifier))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const params = new URLSearchParams({
    client_id: getClientId(),
    response_type: 'code',
    redirect_uri: redirectUri(),
    scope: SCOPES,
    state,
    code_challenge_method: 'S256',
    code_challenge: base64url(digest),
  });
  location.href = `${AUTH_URL}?${params}`;
}

// 認可画面から戻ったとき(URL に ?code= または ?error= がある)の処理。
// 処理した場合は true を返す。
export async function handleRedirect() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const error = params.get('error');
  const state = params.get('state');
  if (!code && !error) return false;

  // まず URL から code を消す(再読み込みや履歴から再利用されないように)
  history.replaceState(null, '', redirectUri());

  const savedState = sessionStorage.getItem(SS_STATE);
  const verifier = sessionStorage.getItem(SS_VERIFIER);
  sessionStorage.removeItem(SS_STATE);
  sessionStorage.removeItem(SS_VERIFIER);

  // state が一致しない応答は、自分が開始したログインの戻りではないので捨てる(CSRF 対策)
  if (!savedState || state !== savedState) {
    throw new AuthError('ログインの応答を確認できませんでした(state 不一致)。もう一度ログインしてください。');
  }
  if (error) {
    throw new AuthError(error === 'access_denied'
      ? 'Spotify 側で許可されませんでした。'
      : `認可エラー: ${error}`);
  }
  if (!verifier) throw new AuthError('code_verifier が見つかりません。もう一度ログインしてください。');

  const res = await postToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(),
    client_id: getClientId(),
    code_verifier: verifier,
  });
  if (!res.ok) {
    throw new AuthError(`トークンの取得に失敗しました: ${res.data.error_description || res.data.error || res.status}`);
  }
  storeTokens(res.data);
  return true;
}

// トークンエンドポイントへ POST。通信エラー時は例外、HTTP エラー時は ok=false で返す。
async function postToken(body) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function storeTokens(data) {
  localStorage.setItem(LS_ACCESS, data.access_token);
  // 有効期限の60秒前を期限として扱い、期限ぎりぎりでの 401 を減らす
  localStorage.setItem(LS_EXPIRES, String(Date.now() + (data.expires_in - 60) * 1000));
  // 新しい refresh_token が返ったら必ず上書きする(古い方は無効化されるため)。
  // 返らなかった場合は手持ちのものを使い続ける。
  if (data.refresh_token) localStorage.setItem(LS_REFRESH, data.refresh_token);
}

export function isLoggedIn() {
  return !!(localStorage.getItem(LS_ACCESS) || localStorage.getItem(LS_REFRESH));
}

// 有効なアクセストークンを返す。期限切れなら更新する。
export async function getAccessToken() {
  const token = localStorage.getItem(LS_ACCESS);
  const expiresAt = Number(localStorage.getItem(LS_EXPIRES) || 0);
  if (token && Date.now() < expiresAt) return token;
  return refreshAccessToken(token);
}

// アクセストークンの更新。
// staleToken: 呼び出し側が「使えなかった」トークン。更新待ちの間に別タブが既に
// 更新していれば(保存値が staleToken と違えば)、それをそのまま使う。
//
// 複数タブで同時に更新すると、先に更新したタブが refresh_token を入れ替え、
// 後のタブが古い refresh_token で invalid_grant になってログアウトされてしまう。
// これを防ぐため Web Locks API で「更新処理は同時に1つだけ」にする。
export async function refreshAccessToken(staleToken) {
  const run = () => doRefresh(staleToken);
  if (navigator.locks?.request) return navigator.locks.request('aa_token_refresh', run);
  return run(); // Web Locks 非対応ブラウザ(古い環境)ではロックなしで実行
}

async function doRefresh(staleToken) {
  // ロック取得後に保存値を読み直す(待っている間に別タブが更新済みかもしれない)
  const current = localStorage.getItem(LS_ACCESS);
  const expiresAt = Number(localStorage.getItem(LS_EXPIRES) || 0);
  if (current && current !== staleToken && Date.now() < expiresAt) return current;

  const refresh = localStorage.getItem(LS_REFRESH);
  if (!refresh) {
    clearTokens();
    throw new AuthError('ログインが必要です。');
  }

  let res;
  try {
    res = await postToken({ grant_type: 'refresh_token', refresh_token: refresh, client_id: getClientId() });
  } catch {
    // 通信エラー: refresh_token はまだ有効かもしれないので消さない
    throw new AuthError('トークン更新の通信に失敗しました。電波状況を確認して再実行してください。', { needLogin: false });
  }
  if (res.ok) {
    storeTokens(res.data);
    return res.data.access_token;
  }
  if (res.data.error === 'invalid_grant') {
    // 失効(発行から6か月)・取り消し・別タブによる入れ替え のいずれか。
    // 別タブが入れ替えた場合は保存値が変わっているので、そちらを使う。
    if (localStorage.getItem(LS_REFRESH) !== refresh && localStorage.getItem(LS_ACCESS)) {
      return localStorage.getItem(LS_ACCESS);
    }
    clearTokens();
    throw new AuthError('ログインの有効期限が切れました。もう一度ログインしてください。');
  }
  if (res.data.error === 'invalid_client') {
    // Client ID の誤り。トークンは消さず、設定の問題として知らせる。
    throw new AuthError('Client ID が正しくないようです。「Client ID を変更」から確認してください。', { needLogin: false });
  }
  // 429・5xx など: 一時的な失敗。トークンは保持する。
  throw new AuthError(`トークンの更新に失敗しました(HTTP ${res.status})。しばらくして再実行してください。`, { needLogin: false });
}

function clearTokens() {
  localStorage.removeItem(LS_ACCESS);
  localStorage.removeItem(LS_EXPIRES);
  localStorage.removeItem(LS_REFRESH);
}

// ログアウト: トークンを消す(Client ID は残すので、次回は「ログイン」だけで再開できる)
export function logout() {
  clearTokens();
  sessionStorage.removeItem(SS_VERIFIER);
  sessionStorage.removeItem(SS_STATE);
}
