'use strict';

/**
 * Jam Queue Manager の中核ロジック。
 *
 * PC版(server.js / Node + Express)とクラウド版(worker/ / Cloudflare Workers)の
 * 両方から使う。どちらでも動くよう、使うのは fetch / URLSearchParams / btoa /
 * crypto.randomUUID などWeb標準のAPIだけにしている(Node固有のモジュールは使わない)。
 *
 * 実行環境ごとに違う部分はコンストラクタで受け取る:
 *   - onChange()       状態が変わったとき(画面へのライブ配信用)
 *   - onPersist()      保存すべき状態が変わったとき
 *   - schedulePoll(ms) 「少し後にもう一度ポーリングしてほしい」という依頼
 */

const DEFAULT_ACCOUNTS_BASE = 'https://accounts.spotify.com';
const DEFAULT_API_BASE = 'https://api.spotify.com/v1';

const HOST_SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'playlist-read-private',
  'playlist-read-collaborative',
].join(' ');

const GUEST_SCOPES = [
  'user-library-read',
  'user-library-modify', // 再生履歴などから「お気に入りに追加」するため
  'playlist-read-private',
  'playlist-read-collaborative',
].join(' ');

const TRACK_URI_RE = /^spotify:track:[A-Za-z0-9]{1,40}$/;
/** ローカルファイルの曲(spotify:local:アーティスト:アルバム:曲名:秒数) */
const LOCAL_URI_RE = /^spotify:local:[^\s]{1,600}$/;
const PLAYLIST_URI_RE = /^spotify:playlist:[A-Za-z0-9]{1,40}$/;

/** 検索結果の最大件数。2026年2月の仕様変更で上限が10件に引き下げられた */
const SEARCH_LIMIT = 10;
/** 「次に再生」に見せるフォールバックプレイリストの曲数 */
const FALLBACK_PREVIEW_COUNT = 6;
/** 1曲が流れている間にSpotifyのキューへ入れてよい最大回数(通常は1回。補正などの余裕を見て2) */
const MAX_ENQUEUE_PER_TRACK = 2;
/** リクエストの上限(1人あたり・全体)。保存容量や画面が溢れないように */
const MAX_PENDING_PER_USER = 30;
const MAX_PENDING_TOTAL = 200;
/** OAuthの state の有効期限 */
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
/** スキップした後、Spotifyの返事がまだ前の曲のままでも「反映待ち」とみなす時間と、その間に確かめ直す間隔 */
const SKIP_SETTLE_MS = 6000;
const SKIP_RECHECK_MS = 1200;
/** 「戻る」: 曲の頭からこの時間までなら前の曲へ、過ぎていれば今の曲の頭へ戻す(一般的な音楽アプリと同じ) */
const BACK_RESTART_MS = 3000;
/**
 * 「再生中」のボタン(スキップ・戻る・一時停止/再生)を続けて押せる回数(CALL_WINDOW_MS の間に)。
 * 1回でSpotifyを2〜5回呼ぶので、連打で「アクセスが多すぎる」と止められないようにする
 */
const CONTROLS_PER_WINDOW = 12;
/** LINEの中→外のブラウザへの引き継ぎの合図の有効期限と、覚えておく最大数 */
const HANDOFF_TTL_MS = 10 * 60 * 1000;
const MAX_HANDOFFS = 50;
/**
 * 名前の重複チェックの対象期間。この間に使われていない名前は、他の端末の人が使える
 * (前回のパーティーの名前で、今日の人が登録できなくなるのを防ぐ)
 */
const NAME_HOLD_MS = 12 * 3600 * 1000;
const MAX_MEMBERS = 500;
/**
 * ローカルファイルの曲はSpotifyのキューに入れられないので、前の曲の残りがこれ以下になったら
 * 「プレイリストのN曲目から再生」で直接切り替える
 */
const LOCAL_SWITCH_MS = 2000;
/** ローカルファイルへ切り替えてから、流れ始めたかを判断するまでの猶予 */
const LOCAL_CHECK_MS = 8000;
/** これより長く再生状態を確かめられなかったら、記憶ではなく今のSpotifyの状態に合わせ直す */
const RESYNC_GAP_MS = 90 * 1000;
/** 最後のアクセスからこの時間内なら「今アプリを開いている」とみなす(ライブ配信が使えない端末用) */
const ONLINE_MS = 40 * 1000;
/** 友だちから届いた「Dashboardに登録して」のお願い(メールアドレス)の保存期間と上限 */
const REG_REQUEST_TTL_MS = 14 * 24 * 3600 * 1000;
const MAX_REG_REQUESTS = 30;
/**
 * Spotifyに「アクセスが多すぎる」(429)と言われたときに待つ最長時間。
 * 開発モードのアプリは十数時間待たされることがあり、その間に再試行すると制限がさらに延びるため、
 * Spotifyが指定した時間(Retry-After)は短く切り詰めずに守る
 */
const MAX_RATE_LIMIT_SEC = 48 * 3600;
/**
 * 友だちのお気に入り・プレイリストを覚えておく時間(同じ一覧を開き直すたびにSpotifyへ聞かない)。
 * プレイリストは集まりの最中にはほぼ変わらないので長めに。お気に入りは♡で追加したら捨てる
 */
const GUEST_CACHE_MS = { liked: 10 * 60 * 1000, default: 30 * 60 * 1000 };
const MAX_GUEST_CACHE = 400;
/** 検索結果を覚えておく時間(みんなで共通。同じ言葉の検索ではSpotifyへ聞かない) */
const SEARCH_CACHE_MS = 30 * 60 * 1000;
const MAX_SEARCH_CACHE = 300;

/**
 * Spotifyへのアクセスの上限(アプリ側の安全装置)。
 * 開発モードの上限は公開されていない(直近30秒の回数と、開発者アカウントごとの回数の上限がある)。
 * 超えると何時間も止められ、再生の見張りまで止まってしまうので、友だちの閲覧(検索・一覧)は控えめに絞り、
 * 再生の見張り(数秒〜十数秒に1回)は常に通す
 */
const CALL_WINDOW_MS = 30 * 1000;
/** 直近30秒に、検索・ライブラリの閲覧で使ってよい回数 */
const BROWSE_CALLS_PER_WINDOW = 25;
/** 直近30秒に、本人の操作(ログイン・お気に入り追加・プレイリスト設定)も含めて使ってよい回数 */
const USER_CALLS_PER_WINDOW = 40;
/** 1時間に、検索・ライブラリの閲覧で使ってよい回数(何かの不具合で呼び続けても回数の上限を使い切らないように) */
const BROWSE_CALLS_PER_HOUR = 600;

/** 待ち時間を「約3時間20分」のように表す */
function formatWait(ms) {
  const sec = Math.max(1, Math.ceil(ms / 1000));
  if (sec < 60) return `約${sec}秒`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `約${min}分`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `約${h}時間${m}分` : `約${h}時間`;
}

/** ホスト画面で「消す」を押した人の記録。名前を入れ直すまで一覧に出さない */
const REMOVED_TTL_MS = 14 * 24 * 3600 * 1000;
const MAX_REMOVED = 100;
/** 「外されました」を本人の画面に知らせる期間 */
const REMOVED_NOTICE_MS = 24 * 3600 * 1000;
const REMOVED_MSG = 'ホストが参加者一覧からあなたを外しました。続けて使うには、名前を入れ直してください';
const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[^\s@<>"']{2,}$/;
/** 画面の一番下に表示する版。どの版が動いているかの確認用(更新のたびに変える) */
const APP_VERSION = '2026-12-29.1';

// ---------------------------------------------------------------------------
// 純粋関数(テストしやすいよう単体で公開する)
// ---------------------------------------------------------------------------

const isLocalUri = (u) => typeof u === 'string' && u.startsWith('spotify:local:');

/** ローカルファイルのURIは、場所によって空白が + だったり %20 だったりするので揃えて比べる */
function normLocal(u) {
  try {
    return decodeURIComponent(String(u).replace(/\+/g, ' ')).toLowerCase();
  } catch {
    return String(u).toLowerCase();
  }
}

/** 同じ曲のURIか(ローカルファイルは表記揺れを吸収する) */
function sameUri(a, b) {
  if (!a || !b) return false;
  return a === b || (isLocalUri(a) && isLocalUri(b) && normLocal(a) === normLocal(b));
}

function trackInfo(t) {
  const info = {
    uri: t.uri,
    trackId: t.id,
    name: t.name,
    artists: (t.artists || []).map((a) => a.name).join(', '),
    image:
      t.album && t.album.images && t.album.images.length
        ? t.album.images[t.album.images.length - 1].url
        : null,
    imageLarge: t.album && t.album.images && t.album.images.length ? t.album.images[0].url : null,
    durationMs: t.duration_ms,
  };
  if (t.is_local || isLocalUri(t.uri)) info.local = true;
  return info;
}

/** 再帰探索で拾ってはいけない入れ子(同じ曲を重複して数えてしまう) */
const TRACK_SCAN_SKIP_KEYS = new Set(['linked_from', 'linked_track', 'restrictions', 'album']);

/**
 * 応答の中からトラックらしきオブジェクトを再帰的に集める。
 * Spotifyの仕様変更でページングの形(items[].track / items[] / data[] 等)が
 * 変わっても曲を取りこぼさないよう、キー名に依存せず uri を手掛かりに探す。
 * includeLocal のときはローカルファイルの曲(spotify:local:...)も拾う。
 */
function collectTrackObjects(node, out = [], depth = 0, includeLocal = false) {
  if (!node || depth > 6) return out;
  if (Array.isArray(node)) {
    for (const n of node) collectTrackObjects(n, out, depth + 1, includeLocal);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (typeof node.uri === 'string' && (node.uri.startsWith('spotify:track:') || (includeLocal && isLocalUri(node.uri)))) {
    out.push(node);
    return out; // トラックの内部までは降りない
  }
  for (const key of Object.keys(node)) {
    if (TRACK_SCAN_SKIP_KEYS.has(key)) continue;
    collectTrackObjects(node[key], out, depth + 1, includeLocal);
  }
  return out;
}

/** ページング応答からトラック配列を取り出す(検索・お気に入り用。ローカルファイルは含まない) */
function extractTracks(page) {
  return collectTrackObjects(page).map(trackInfo);
}

/**
 * プレイリストのページから曲を取り出す。ローカルファイルの曲も含める。
 * ローカルファイルはSpotifyのキューに入れられず「プレイリストのN曲目から再生」でしか流せないので、
 * プレイリスト内の位置(pos)と、そのプレイリスト(contextUri)を付けておく。
 */
/** プレイリストの応答から、曲の並び(ページ)の部分を探す。応答の形が仕様変更で揺れるため */
function playlistPager(page) {
  if (page && Array.isArray(page.items)) return page;
  if (page && page.tracks && Array.isArray(page.tracks.items)) return page.tracks;
  if (page && page.items && Array.isArray(page.items.items)) return page.items;
  return null;
}

/**
 * 次のページの開始位置(無ければ null)。
 * 「次がある」印(next)はページの部分にあることも、応答の一番外にあることもある。
 * 印が無くても、全体の件数(total)より手前で終わっていれば続きがある
 */
function nextPlaylistOffset(page, offset = 0) {
  const pager = playlistPager(page);
  if (!pager) return null;
  const n = pager.items.length;
  const base = typeof pager.offset === 'number' ? pager.offset : offset;
  if (n === 0) return null;
  if (pager.next || (page && page.next)) return base + n;
  if (typeof pager.total === 'number' && base + n < pager.total) return base + n;
  return null;
}

function extractPlaylistEntries(page, offset = 0, playlistId = null) {
  const pager = playlistPager(page);
  const entry = (t, pos) => {
    const info = trackInfo(t);
    if (info.local) {
      info.pos = Number.isInteger(pos) ? pos : null;
      info.contextUri = playlistId ? 'spotify:playlist:' + playlistId : null;
    }
    return info;
  };
  if (!pager) return collectTrackObjects(page, [], 0, true).map((t) => entry(t, null));
  const base = typeof pager.offset === 'number' ? pager.offset : offset;
  const out = [];
  pager.items.forEach((item, i) => {
    const found = collectTrackObjects(item, [], 0, true)[0];
    if (found) out.push(entry(found, base + i));
  });
  return out;
}

/** プレイリストの曲を流せるか(再生できなかった曲・位置が分からないローカルファイルは飛ばす) */
function isPlayableEntry(t) {
  if (!t || t.bad) return false;
  if (t.local) return Number.isInteger(t.pos) && !!t.contextUri;
  return true;
}

/**
 * 自分が読み取れるプレイリストだけに絞る。
 * 2026年2月の仕様変更で、開発モードのアプリは「自分が作成者または共同編集者」の
 * プレイリストしか曲を取得できない。他人のものは一覧に出しても必ず失敗するため隠す。
 */
function ownPlaylistsOnly(items, userId) {
  const list = (items || []).filter(Boolean);
  if (!userId) return list;
  return list.filter((p) => (p.owner && p.owner.id === userId) || p.collaborative === true);
}

/** 一覧APIの応答からプレイリストの曲数を推測する(仕様変更でフィールド名が揺れるため) */
function playlistTrackCount(p) {
  const candidates = [
    p && p.tracks && p.tracks.total,
    p && p.track_count,
    p && p.total_tracks,
    p && p.tracks && Array.isArray(p.tracks.items) ? p.tracks.items.length : undefined,
  ];
  const n = candidates.find((v) => typeof v === 'number' && v > 0);
  return typeof n === 'number' ? n : null;
}

function parsePlaylistId(input) {
  if (!input) return null;
  const m = String(input).match(/playlist[/:]([A-Za-z0-9]+)/);
  if (m) return m[1];
  if (/^[A-Za-z0-9]{16,}$/.test(String(input).trim())) return String(input).trim();
  return null;
}

/**
 * 交代で流すときの「誰の曲か」の区別。名前ではなくスマホ(端末)ごとに分ける。
 * 名前だと、同じ名前の別人が1人扱いになったり、名前を変えて順番を割り込めたりするため。
 */
function fairKey(t) {
  if (!t) return null;
  return t.clientId ? 'd:' + ownerKey(t.clientId) : 'n:' + (t.addedBy || '');
}

/** 名前の重複チェック用に表記を揃える(全角/半角・大文字/小文字・前後の空白の違いは同じとみなす) */
function normName(s) {
  return String(s || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * 次に流す1曲を選ぶ。
 *  - 各ユーザー(端末)の最も古い(=並び順が先頭の)リクエストが候補
 *  - 最後に自分の曲が流れてから一番時間が経っているユーザーを優先(ラウンドロビン)
 *  - 直前と同じユーザーは、他にリクエストしている人がいる限り選ばない
 */
function pickFrom(pendingList, lastBy, lastPlayedMap) {
  if (!pendingList.length) return null;
  const sorted = [...pendingList].sort((a, b) => a.addedAt - b.addedAt);
  const byUser = new Map();
  for (const t of sorted) {
    const k = fairKey(t);
    if (!byUser.has(k)) byUser.set(k, []);
    byUser.get(k).push(t);
  }
  const users = [...byUser.keys()].sort((a, b) => {
    const la = lastPlayedMap[a] || 0;
    const lb = lastPlayedMap[b] || 0;
    if (la !== lb) return la - lb;
    return byUser.get(a)[0].addedAt - byUser.get(b)[0].addedAt;
  });
  const chosen = users.find((u) => u !== lastBy) ?? users[0];
  return byUser.get(chosen)[0];
}

/**
 * 画面に配る「誰の曲か」の印。端末の秘密のID(clientId)は、それを知っていれば
 * 他人の曲を取り消したり、他人のSpotifyライブラリを読めたりしてしまうので、そのまま配らない。
 * public/app.js の ownerKey と同じ計算。
 */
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

/**
 * Spotifyの曲オブジェクトが指定URIの曲か。
 * 地域によっては同じ曲が別のIDに差し替えて再生される(relinking)ので、元のIDでも一致とみなす。
 */
function isSameTrack(obj, uri) {
  if (!obj || !uri) return false;
  return sameUri(obj.uri, uri) || !!(obj.linked_from && obj.linked_from.uri === uri);
}

/** 画面に配る形にする(秘密のIDを取り除き、印に置き換える) */
function publicItem(t) {
  if (!t) return t;
  const { clientId, ...rest } = t;
  return { ...rest, owner: clientId ? ownerKey(clientId) : null };
}

/** Spotifyの画像配信元のURLだけ受け付ける(他のサイトの画像を全員の画面に出させない) */
function safeImageUrl(u) {
  try {
    const url = new URL(String(u));
    if (url.protocol !== 'https:') return null;
    if (!/(^|\.)(scdn\.co|spotifycdn\.com)$/.test(url.hostname)) return null;
    return url.toString().slice(0, 500);
  } catch {
    return null;
  }
}

/** 文字列の比較で処理時間から一致度が漏れないようにする */
function safeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const json = (body, status = 200) => ({ status, json: body });
const htmlPage = (status, message) => ({
  status,
  html:
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<body style="font-family:sans-serif;background:#121212;color:#fff;padding:24px">${message}` +
    '<p><a href="/" style="color:#1db954">戻る</a></p></body>',
});

const GUEST_NOT_REGISTERED_HTML =
  '<h2>このSpotifyアカウントは、まだ登録されていません</h2>' +
  '<p>お気に入りやプレイリストから選ぶには、ホストに登録してもらう必要があります。</p>' +
  '<p><a href="/#register" style="display:inline-block;background:#1db954;color:#000;font-weight:bold;' +
  'padding:10px 18px;border-radius:999px;text-decoration:none">メールアドレスを送って登録をお願いする</a></p>' +
  '<p style="color:#b3b3b3">連携したいSpotifyアカウントのメールアドレスを入れると、ホストの画面に届きます。</p>' +
  '<p style="color:#b3b3b3">※ 登録が済むまでも、「検索」タブからのリクエストは使えます。</p>';

const HOST_VERIFY_FAILED_HTML =
  '<h2>ホストのSpotifyアカウントではありませんでした</h2>' +
  '<p>今音楽を流しているホストのアカウントでログインしたときだけ、この端末をホストの端末にできます。</p>' +
  '<p style="color:#b3b3b3">今のホストの設定は変わっていません。</p>';

// ---------------------------------------------------------------------------
// JamRoom 本体
// ---------------------------------------------------------------------------

class JamRoom {
  constructor(opts = {}) {
    this.clientId = opts.clientId || '';
    this.clientSecret = opts.clientSecret || '';
    this.accessCode = opts.accessCode || '';
    /** ホスト画面・ホストの操作用の合言葉(未設定なら accessCode で操作できる) */
    this.hostCode = opts.hostCode || '';
    this.fixedRedirectUri = opts.fixedRedirectUri || '';
    this.accountsBase = opts.accountsBase || DEFAULT_ACCOUNTS_BASE;
    this.apiBase = opts.apiBase || DEFAULT_API_BASE;
    this.maxPlaylistTracks = opts.maxPlaylistTracks || 500;
    this.fetch = opts.fetch || ((...a) => globalThis.fetch(...a));
    this.log = opts.log || console;
    this.onChange = opts.onChange || (() => {});
    this.onPersist = opts.onPersist || (() => {});
    this.schedulePoll = opts.schedulePoll || (() => {});
    this.now = opts.now || (() => Date.now());
    /** ローカルファイルへ切り替えてから、流れ始めたかを確かめるまで待つ時間(テストでは0) */
    this.localVerifyDelayMs = opts.localVerifyDelayMs ?? 1200;

    // ---- 保存対象の状態 ----
    this.tokens = null; // ホスト: { access_token, refresh_token, expires_at }
    this.guests = {}; // ゲストのSpotify連携 clientId → { access_token, ..., name, id }
    this.pending = []; // リクエスト待ちの曲
    this.queuedTrack = null; // Spotifyのキューに投入済みで、まだ再生が始まっていない曲
    this.lastPlayedBy = null; // 直近に再生された曲の追加者の区別(fairKey。プレイリスト曲は null)
    this.userLastPlayedAt = {}; // 追加者(端末)ごとの最終再生時刻(ラウンドロビン用)
    this.history = []; // 再生履歴(新しい順、最大30)
    this.fallback = null; // { id, name, image, tracks, pointer }
    this.oauthStates = {}; // state → { role, clientId, redirectUri, ts }
    this.handoffs = {}; // LINEの中→外のブラウザへの引き継ぎ: 合図(1回だけ使える) → { cid, at }
    this.members = {}; // 名前の登録 ownerKey(端末) → { name, at }(同じ名前を別の人が使えないように)
    /** Dashboardへの登録のお願い ownerKey(端末) → { email, name, at }(メールアドレスはホストの端末にだけ見せる) */
    this.regRequests = {};
    /** ホスト画面で消された人 ownerKey(端末) → 消した時刻。名前を入れ直すまで一覧に出さず、曲の追加もできない */
    this.removedMembers = {};
    /** ホストとしてSpotifyにログインした端末(ownerKey の一覧)。メールアドレスを見られるのはこの端末だけ */
    this.hostDevices = [];

    // ---- 保存しない状態 ----
    this.hostProfile = null;
    this.pendingPlaylistRestore = null;
    this.playback = { active: false };
    this.pollErr = null;
    /** 今の曲が流れている間にSpotifyのキューへ投入した回数(積み上がり防止の安全装置) */
    this.enqueuedThisTrack = 0;
    /** Spotifyのアクセス制限(429)が解けるまでの時刻(保存する。再起動のたびに呼んで制限を延ばさないように) */
    this.rateLimitedUntil = 0;
    /** 続けて429になった回数(Retry-Afterが無いときの待ち時間を延ばす) */
    this.rateLimitStreak = 0;
    /** 友だちのライブラリ(お気に入り・プレイリスト)の一時保存 */
    this.guestCache = new Map();
    /** 検索結果の一時保存(みんなで共通) */
    this.searchCache = new Map();
    /** Spotifyへのアクセスの記録(時刻と種類)。上限の判定と、ホスト画面での確認用 */
    this.callLog = [];
    /** Spotifyへのアクセス回数(日ごと。保存する) */
    this.callStats = { date: '', play: 0, user: 0, browse: 0, refused: 0 };
    /** 最後に429になったときの記録(Spotifyが指定した待ち時間) */
    this.lastRateLimit = null;
    /** リピート解除を最後に試した時刻(端末が受け付けないとき、毎回呼ばないように) */
    this.repeatOffTriedAt = 0;
    /** キューへの投入に失敗したとき、次に試してよい時刻(失敗し続ける端末で呼び続けないように) */
    this.enqueueRetryAt = 0;
    this.enqueueFailStreak = 0;
    /** いまSpotifyへ送っている途中のリクエスト(この間は取り消し・並べ替え不可) */
    this.sendingId = null;
    /** 同じ曲の投入が続けて失敗した回数 { uri, count } */
    this.enqueueFail = null;
    /** 画面に一時的に出すお知らせ { text, at } */
    this.notice = null;
    /** ローカルファイルの曲へ切り替えた直後の確認待ち { id, uri, name, prevUri, at } */
    this.localCheck = null;
    this.authError = null;
    this.lastTrackUri = null;
    this.lastProgressMs = null;
    this.lastPlayingAt = 0;
    this.correctionCooldownUntil = 0; // 強制補正の連発防止
    this.lastPollOkAt = 0; // 最後に再生状態を確かめられた時刻(再起動直後は0)
    /** limit上限に引っかかったエンドポイントは次回から最初から下げて呼ぶ(無駄なリクエストを省く) */
    this.limitCaps = {};
    /**
     * pollTickの多重実行ガード。
     * API応答がポーリング間隔より遅いと同じ判定が二重に走り、同じ曲をキューへ
     * 二重投入してしまう(=同じ曲が続けて流れる)ため、必ず1本だけ走らせる。
     */
    this.pollBusy = false;
    this.pollAgain = false;
    this.busyRun = Promise.resolve(); // 実行中の確認・スキップが終わるのを待つためのもの
    this.controlChain = Promise.resolve(); // スキップ・戻る・一時停止の連打を1つずつ順番に行うためのもの
    this.skipSettle = null; // スキップがSpotifyの返事に反映されるのを待っている間 { uri, stale, until }
    this.controlLog = []; // ボタン操作の時刻(連打の制限用)
    this.playSettle = null; // 一時停止・再生が反映されるのを待っている間 { want, until }
    this.seekSettle = null; // 曲の頭出しが反映されるのを待っている間 { at, until }
    this.nowItemId = null; // 今流れている曲の、履歴の先頭の記録(アプリが流した曲でなければ null)
    this.lastDeviceId = null; // 最後に音楽を流していた端末(一時停止のあと再生し直すときに使う)
    /** 再生の確認の途中でホストの連携が解除された(確認が終わったら再生状態を消し直す) */
    this.disconnectedDuringPoll = false;
    /** アプリを開いている端末 ownerKey → { open: ライブ配信の接続数, lastSeen: 最後のアクセス時刻 } */
    this.presence = new Map();
    /** 保存すべき変更があるか(クラウド版はこれを見て保存する) */
    this.dirty = false;
  }

  // -------------------------------------------------------------------------
  // 保存と復元
  // -------------------------------------------------------------------------

  persist() {
    this.dirty = true;
    try {
      this.onPersist();
    } catch (e) {
      this.log.error('[persist] 保存に失敗:', e && e.message);
    }
  }

  /** 保存用のスナップショット(JSONとしてそのまま保存できる形) */
  snapshot() {
    this.pruneOauthStates();
    return {
      v: 1,
      tokens: this.tokens,
      guests: this.guests,
      fallback: this.fallback,
      queue: {
        pending: this.pending,
        queuedTrack: this.queuedTrack,
        lastPlayedBy: this.lastPlayedBy,
        userLastPlayedAt: this.userLastPlayedAt,
        history: this.history,
      },
      oauthStates: this.oauthStates,
      handoffs: this.handoffs,
      members: this.members,
      regRequests: this.regRequests,
      removedMembers: this.removedMembers,
      hostDevices: this.hostDevices,
      rateLimitedUntil: this.rateLimitedUntil,
      lastRateLimit: this.lastRateLimit,
      callStats: this.callStats,
    };
  }

  /**
   * スナップショットから復元する。
   * PC版の旧形式 { tokens, guests, settings: { fallbackPlaylistId, fallbackPointer } } にも対応。
   */
  restore(snap) {
    if (!snap) return;
    this.tokens = snap.tokens || null;
    this.guests = snap.guests || {};
    if (snap.fallback && Array.isArray(snap.fallback.tracks) && snap.fallback.tracks.length) {
      this.fallback = snap.fallback;
    } else {
      const s = snap.settings || {};
      const id = (snap.fallback && snap.fallback.id) || s.fallbackPlaylistId;
      const pointer = (snap.fallback && snap.fallback.pointer) || s.fallbackPointer || 0;
      // 曲一覧は保存していないので、トークンが使える状態になってから読み直す
      if (id) this.pendingPlaylistRestore = { id, pointer };
    }
    const q = snap.queue || {};
    this.pending = Array.isArray(q.pending) ? q.pending : [];
    this.queuedTrack = q.queuedTrack || null;
    this.lastPlayedBy = q.lastPlayedBy || null;
    this.userLastPlayedAt = q.userLastPlayedAt || {};
    this.history = Array.isArray(q.history) ? q.history : [];
    this.oauthStates = snap.oauthStates || {};
    this.handoffs = snap.handoffs && typeof snap.handoffs === 'object' ? snap.handoffs : {};
    this.members = snap.members && typeof snap.members === 'object' ? snap.members : {};
    this.regRequests = snap.regRequests && typeof snap.regRequests === 'object' ? snap.regRequests : {};
    this.removedMembers = snap.removedMembers && typeof snap.removedMembers === 'object' ? snap.removedMembers : {};
    this.rateLimitedUntil = Number(snap.rateLimitedUntil || (snap.settings && snap.settings.rateLimitedUntil)) || 0;
    this.lastRateLimit = snap.lastRateLimit || (snap.settings && snap.settings.lastRateLimit) || null;
    if (snap.callStats && typeof snap.callStats === 'object') this.callStats = { ...this.callStats, ...snap.callStats };
    this.hostDevices = Array.isArray(snap.hostDevices) ? snap.hostDevices : [];
  }

  pruneOauthStates() {
    const now = this.now();
    for (const [k, v] of Object.entries(this.oauthStates)) {
      if (!v || now - v.ts > OAUTH_STATE_TTL_MS) delete this.oauthStates[k];
    }
    for (const [k, v] of Object.entries(this.handoffs)) {
      if (!v || now - v.at > HANDOFF_TTL_MS) delete this.handoffs[k];
    }
  }

  // -------------------------------------------------------------------------
  // Spotify API
  // -------------------------------------------------------------------------

  basicAuth() {
    return 'Basic ' + btoa(`${this.clientId}:${this.clientSecret}`);
  }

  async tokenRequest(params) {
    const res = await this.fetch(this.accountsBase + '/api/token', {
      method: 'POST',
      headers: {
        Authorization: this.basicAuth(),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(params).toString(),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`token request failed: ${res.status} ${text.slice(0, 200)}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`token request: 想定外の応答 ${text.slice(0, 100)}`);
    }
  }

  async refreshToken(t) {
    const j = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
    t.access_token = j.access_token;
    if (j.refresh_token) t.refresh_token = j.refresh_token;
    t.expires_at = this.now() + j.expires_in * 1000;
  }

  /** 指定トークンでSpotify Web APIを呼ぶ。期限切れなら自動更新する */
  async apiWith(t, pathname, opts = {}, retried = false) {
    if (!t) throw new Error('not authorized');
    // Spotifyから「アクセスが多すぎる」と言われている間は呼ばない(呼ぶほど制限が長引く)
    if (this.now() < this.rateLimitedUntil) throw this.rateLimitError();
    const { priority = 'play', ...fetchOpts } = opts;
    this.takeCallBudget(priority);
    if (this.now() > (t.expires_at || 0) - 30000) {
      await this.refreshToken(t);
      this.persist();
    }
    const key = pathname.split('?')[0].replace(/\/[A-Za-z0-9]{16,}(?=\/|$)/g, '/:id');
    let p = pathname;
    if (this.limitCaps[key]) p = p.replace(/([?&]limit=)\d+/, `$1${this.limitCaps[key]}`);

    const res = await this.fetch(this.apiBase + p, {
      ...fetchOpts,
      headers: { Authorization: `Bearer ${t.access_token}`, ...(fetchOpts.headers || {}) },
    });
    if (res.status === 401 && !retried) {
      await this.refreshToken(t);
      this.persist();
      return this.apiWith(t, pathname, opts, true);
    }
    if (res.status === 429) {
      const header = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
      const text = await res.text().catch(() => '');
      // 回数の上限(QUOTA_EXCEEDED)は普通の制限より長い。どちらもSpotifyが指定した時間は必ず待つ
      const quota = /QUOTA_EXCEEDED/i.test(text);
      this.rateLimitStreak++;
      const fallback = quota ? 3600 : Math.min(5 * 2 ** (this.rateLimitStreak - 1), 600);
      const sec = Math.min(Math.max(Number(header) || fallback, 1), MAX_RATE_LIMIT_SEC);
      this.rateLimitedUntil = Math.max(this.rateLimitedUntil, this.now() + sec * 1000);
      // 何が原因だったか後から確かめられるように残す(Spotifyが指定した秒数・直前のアクセス数)
      this.lastRateLimit = {
        at: this.now(),
        retryAfter: header == null ? null : String(header).slice(0, 20),
        sec,
        quota,
        endpoint: key,
        calls30s: this.callLog.length,
        callsHour: this.callsThisHour(),
      };
      this.log.warn(`[spotify] 429 アクセス制限 ${key}: ${sec}秒待ちます${quota ? '(回数の上限)' : ''} ${text.slice(0, 200)}`);
      this.persist();
      this.onChange();
      throw this.rateLimitError();
    }
    this.rateLimitStreak = 0;
    if (res.status === 204) return null;
    const text = await res.text();
    if (!res.ok) {
      // 2026年2月の仕様変更でlimitの上限が引き下げられた。上限に触れたら下げて再試行する
      const limitMatch = p.match(/[?&]limit=(\d+)/);
      if (res.status === 400 && /Invalid limit/i.test(text) && limitMatch && Number(limitMatch[1]) > 10) {
        this.limitCaps[key] = 10;
        this.log.warn(`[spotify] limitが上限超過のため10に下げて再試行: ${key}`);
        return this.apiWith(t, pathname, opts, retried);
      }
      const err = new Error(`Spotify API ${res.status} (${key}): ${text.slice(0, 300)}`);
      err.status = res.status;
      this.log.error(`[spotify] ${res.status} ${key} ${text.slice(0, 300)}`);
      throw err;
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      // キュー追加・スキップなどの操作系APIは、成功時に空(204)ではなく
      // JSONでない文字列(例: "yc2goXWrtw...")を返すことがある。操作は成功しているので結果なしとして扱う
      const method = (opts.method || 'GET').toUpperCase();
      this.log.log(`[spotify] JSONでない応答 ${method} ${key} ${res.status}: ${text.slice(0, 60)}`);
      if (method !== 'GET') return null;
      const err = new Error(`Spotify API ${res.status} (${key}): 想定外の応答 ${text.slice(0, 100)}`);
      err.status = res.status;
      throw err;
    }
  }

  /**
   * Spotifyを1回呼ぶ前に、上限を超えないか確かめて記録する。
   * 閲覧(browse)・本人の操作(user)は上限を超えるなら「混み合っています」で断る(少し待てば使える)。
   * 再生の見張り(play)は止めると音楽が途切れるので常に通す
   */
  takeCallBudget(priority) {
    const now = this.now();
    while (this.callLog.length && now - this.callLog[0].at >= CALL_WINDOW_MS) this.callLog.shift();
    this.rollCallStats();
    const n = this.callLog.length;
    if (priority === 'browse' || priority === 'user') {
      const cap = priority === 'browse' ? BROWSE_CALLS_PER_WINDOW : USER_CALLS_PER_WINDOW;
      const counted = priority === 'browse' ? this.callLog.filter((c) => c.kind === 'browse').length : n;
      if (counted >= cap) {
        const list = priority === 'browse' ? this.callLog.filter((c) => c.kind === 'browse') : this.callLog;
        const freeAt = list[counted - cap].at + CALL_WINDOW_MS;
        throw this.busyError(freeAt - now);
      }
      if (priority === 'browse' && this.browseThisHour() >= BROWSE_CALLS_PER_HOUR) {
        throw this.busyError(this.hourStart + 3600 * 1000 - now, true);
      }
    }
    this.callLog.push({ at: now, kind: priority });
    this.callStats[priority] = (this.callStats[priority] || 0) + 1;
    if (priority === 'browse') this.browseHour.push(now);
    this.allHour.push(now);
  }

  /** 直近1時間のアクセス回数(すべての種類) */
  callsThisHour() {
    const now = this.now();
    if (!this.allHour) this.allHour = [];
    while (this.allHour.length && now - this.allHour[0] >= 3600 * 1000) this.allHour.shift();
    return this.allHour.length;
  }

  /** 直近1時間の閲覧の回数 */
  browseThisHour() {
    const now = this.now();
    if (!this.browseHour) this.browseHour = [];
    while (this.browseHour.length && now - this.browseHour[0] >= 3600 * 1000) this.browseHour.shift();
    this.hourStart = this.browseHour.length ? this.browseHour[0] : now;
    return this.browseHour.length;
  }

  /** 日付が変わったら回数を数え直す(日本時間) */
  rollCallStats() {
    const date = new Date(this.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    if (this.callStats.date !== date) this.callStats = { date, play: 0, user: 0, browse: 0, refused: 0 };
    if (!this.browseHour) this.browseHour = [];
    this.callsThisHour();
  }

  busyError(waitMs, long = false) {
    this.callStats.refused = (this.callStats.refused || 0) + 1;
    const ms = Math.max(500, Math.ceil(waitMs));
    const err = new Error(
      long
        ? `たくさん使われたため、検索・一覧の読み込みを${formatWait(ms)}休みます(再生と、リクエスト済みの曲は大丈夫です)`
        : '今アクセスが混み合っています。数秒待ってからもう一度試してください'
    );
    err.status = 503;
    err.busy = true;
    err.retryMs = ms;
    return err;
  }

  rateLimitError() {
    const wait = formatWait(this.rateLimitedUntil - this.now());
    const err = new Error(`Spotifyから「アクセスが多すぎる」と言われたため、${wait}待っています(時間が来たら自動で再開します)`);
    err.status = 429;
    return err;
  }

  /** Spotifyに止められている残り時間(止められていなければ0) */
  rateLimitRemainingMs() {
    return Math.max(0, this.rateLimitedUntil - this.now());
  }

  /** 見張りを続ける必要があるか(リクエスト待ち、またはSpotifyに投入済みのリクエストがある) */
  get hasWork() {
    return this.pending.length > 0 || !!(this.queuedTrack && this.queuedTrack.source === 'request');
  }

  /**
   * 再生中、次に再生状態を確かめるまでの時間。
   * 次の1曲は常にSpotifyのキューに載せてあるので、確認は間をあけても曲は途切れない。
   * 曲の終わりの直後にだけは必ず確かめて、表示と次の曲の投入を早くする。
   * @param baseMs 画面を開いている人がいるときの間隔
   * @param watched 画面を開いている人がいるか(いなければ間隔を3倍にする)
   */
  nextPollDelay(baseMs, watched) {
    let d = watched ? baseMs : baseMs * 3;
    const end = this.msUntilTrackEnd();
    if (end != null) {
      const qt = this.queuedTrack;
      if (qt && qt.local) {
        // 次がローカルファイルなら、終わり際の切り替え時刻を決めるため、残り8秒ごろに一度確かめる
        d = Math.min(d, Math.max(300, end - 8000));
      } else {
        d = Math.min(d, Math.max(Math.min(1000, baseMs), end + 1500));
      }
    }
    // 次の曲がまだSpotifyに入っていないなら早めに
    if (!this.queuedTrack && this.pending.length) d = Math.min(d, baseMs);
    return d;
  }

  /** 再生中の曲が終わるまでの時間の見込み(分からなければ null) */
  msUntilTrackEnd() {
    const p = this.playback;
    if (!p || !p.active || !p.isPlaying || !p.track || !p.track.durationMs) return null;
    return p.track.durationMs - (p.progressMs || 0) - (this.now() - (p.fetchedAt || this.now()));
  }

  /**
   * 友だちのライブラリの取得結果を少しの間覚えておく。
   * 長いプレイリストを開き直すたびに何十回もSpotifyへ聞くと、アクセス制限にかかりやすいため
   */
  async guestCached(g, key, fn) {
    const k = `${g.id || String(g.access_token || '').slice(-16)}|${key}`;
    const hit = this.guestCache.get(k);
    const ttl = key.startsWith('liked:') ? GUEST_CACHE_MS.liked : GUEST_CACHE_MS.default;
    if (hit && this.now() - hit.at < ttl) return hit.value;
    const value = await fn();
    this.guestCache.delete(k);
    this.guestCache.set(k, { at: this.now(), value });
    while (this.guestCache.size > MAX_GUEST_CACHE) this.guestCache.delete(this.guestCache.keys().next().value);
    return value;
  }

  /** お気に入りに追加したら、覚えておいたお気に入り一覧を捨てる */
  forgetGuestCache(g, prefix) {
    const head = `${g.id || String(g.access_token || '').slice(-16)}|${prefix}`;
    for (const k of [...this.guestCache.keys()]) if (k.startsWith(head)) this.guestCache.delete(k);
  }

  api(pathname, opts) {
    return this.apiWith(this.tokens, pathname, opts);
  }

  /**
   * プレイリストの曲一覧を1ページ取得する。
   * 2026年2月の仕様変更で /playlists/{id}/tracks は開発モードのアプリから使えなくなり
   * 403を返すため、まず後継の /playlists/{id}/items を使い、駄目なら旧APIへフォールバックする。
   */
  async fetchPlaylistPage(token, id, offset, limit = 50, priority = 'play') {
    const qs = `limit=${limit}&offset=${offset}`;
    const attempts = [`/playlists/${id}/items?${qs}`, `/playlists/${id}/tracks?${qs}`];
    // プレイリスト本体の取得は最初の100曲しか返さず offset も効かないので、1ページ目の予備にだけ使う
    // (2ページ目以降に使うと、1ページ目の曲がまた返ってきて同じ曲が重複してしまう)
    if (offset === 0) attempts.push(`/playlists/${id}?${qs}`);
    let lastErr = null;
    for (const pathname of attempts) {
      try {
        const page = await this.apiWith(token, pathname, { priority });
        const pager = playlistPager(page);
        // 2ページ目以降は、追加できない曲(削除済み・ポッドキャスト等)だけのページもそのまま受け入れる
        if (extractPlaylistEntries(page).length > 0 || (pager && (pager.items.length === 0 || offset > 0))) {
          return page;
        }
        this.log.warn(
          `[playlist] ${pathname.split('?')[0]} は曲を取得できず。応答のキー: ` +
            JSON.stringify(Object.keys(page || {})).slice(0, 200)
        );
        lastErr = new Error('応答から曲を取り出せませんでした');
      } catch (e) {
        lastErr = e;
        if (e.status !== 403 && e.status !== 404) throw e;
      }
    }
    throw lastErr || new Error('プレイリストの曲を取得できませんでした');
  }

  async loadPlaylist(id, knownMeta = null) {
    // メタ情報の取得は失敗しても致命的でない(名前が出ないだけ)ので、曲一覧の取得を優先する
    let meta = knownMeta;
    if (!meta) {
      try {
        const m = await this.api(`/playlists/${id}?fields=name,images`, { priority: 'user' });
        meta = { name: m.name, image: m.images && m.images.length ? m.images[m.images.length - 1].url : null };
      } catch (e) {
        this.log.error('[playlist] メタ情報の取得に失敗(曲一覧の取得は続行):', e.message);
        meta = { name: 'プレイリスト', image: null };
      }
    }
    const tracks = [];
    let offset = 0;
    for (let pages = 0; tracks.length < this.maxPlaylistTracks && offset != null && pages < 40; pages++) {
      const page = await this.fetchPlaylistPage(this.tokens, id, offset, 50, 'user');
      tracks.push(...extractPlaylistEntries(page, offset, id));
      offset = nextPlaylistOffset(page, offset);
    }
    if (!tracks.length) throw new Error('このプレイリストから曲を取得できませんでした');
    if (!tracks.some(isPlayableEntry)) throw new Error('このプレイリストには流せる曲がありません');
    this.fallback = {
      id,
      name: meta.name,
      image: meta.image,
      tracks: tracks.slice(0, this.maxPlaylistTracks),
      pointer: 0,
    };
    this.persist();
  }

  /** 起動直後などに、ホストのプロフィールとプレイリストを用意する */
  async warmUp() {
    if (!this.tokens) return;
    if (!this.hostProfile) {
      try {
        this.hostProfile = await this.api('/me');
        this.authError = null;
      } catch (e) {
        // 一時的な通信エラーではログイン情報を消さない。リフレッシュトークン自体が無効な場合だけ消す
        if (/invalid_grant/.test(String(e.message))) {
          // リフレッシュトークンが無効になった(ログインのやり直しが必要)
          this.authError = '保存済みのログイン情報が無効になりました。ホスト設定から再ログインしてください';
          this.tokens = null;
          this.persist();
        }
        return;
      }
    }
    if (this.pendingPlaylistRestore) {
      const p = this.pendingPlaylistRestore;
      this.pendingPlaylistRestore = null;
      try {
        await this.loadPlaylist(p.id);
        this.fallback.pointer = p.pointer % this.fallback.tracks.length;
        this.persist();
      } catch (e) {
        this.log.error('[playlist] 保存済みプレイリストの読み込みに失敗:', e.message);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 交通整理
  // -------------------------------------------------------------------------

  /**
   * 次に流すべき曲を選ぶ(状態は変えない)。
   * プレイリストの読み進め位置は、Spotifyへの投入が確定してから commitPick で進める。
   * 先に進めてしまうと、投入が失敗扱いになるたびに別の曲が次々とキューへ入ってしまう。
   */
  pickNext() {
    const req = pickFrom(this.pending, this.lastPlayedBy, this.userLastPlayedAt);
    if (req) return { ...req, source: 'request' };
    const fb = this.fallback;
    if (fb && fb.tracks.length) {
      const index = this.nextPlaylistIndex();
      if (index < 0) return null;
      return {
        id: 'pl-' + crypto.randomUUID(),
        ...fb.tracks[index],
        addedBy: null,
        clientId: null,
        addedAt: this.now(),
        source: 'playlist',
        playlistIndex: index,
      };
    }
    return null;
  }

  /**
   * 次に流すプレイリストの曲の位置(流せる曲が無ければ -1)。
   *  - 再生できなかった曲・位置が分からないローカルファイルは飛ばす
   *  - いま流れている曲と同じ曲は飛ばす(ホストがSpotifyで同じプレイリストを流し始めた場合に、
   *    再生中の曲をもう一度キューに入れて2回続けて流してしまわないように)
   */
  nextPlaylistIndex(from = this.fallback.pointer, skipUri = this.lastTrackUri) {
    const tracks = this.fallback.tracks;
    const len = tracks.length;
    let first = -1;
    for (let k = 0; k < len; k++) {
      const i = (((from + k) % len) + len) % len;
      if (!isPlayableEntry(tracks[i])) continue;
      if (first < 0) {
        first = i;
        if (skipUri && sameUri(tracks[i].uri, skipUri)) continue;
      }
      return i;
    }
    return first;
  }

  /**
   * ホストがSpotifyで、フォールバックのプレイリストの曲を自分で選んで流し始めたら、
   * そのプレイリストの続きから流す(毎回1曲目に戻らないように)。
   */
  followHostInPlaylist(uri) {
    const fb = this.fallback;
    if (!fb || !fb.tracks.length) return;
    const idx = fb.tracks.findIndex((t) => sameUri(t.uri, uri));
    if (idx < 0) return;
    const pointer = (idx + 1) % fb.tracks.length;
    if (pointer === fb.pointer) return;
    fb.pointer = pointer;
    this.log.log('[playlist] ホストが選んだ曲の続きから流します:', fb.tracks[idx].name);
    this.persist();
  }

  /** pickNext で選んだ曲が実際に使われたことを確定する */
  commitPick(next) {
    const fb = this.fallback;
    if (next.source === 'playlist' && fb && fb.tracks.length) {
      fb.pointer = (next.playlistIndex + 1) % fb.tracks.length;
    }
    this.persist();
  }

  computePreview(count = 20) {
    const qt = this.queuedTrack;
    const out = [];
    let plShown = 0;
    // Spotifyのキューに投入済みの曲は確実に次に流れるので、リクエストでもプレイリストの曲でも先頭に出す
    if (qt) {
      out.push({ ...qt, queued: true });
      if (qt.source === 'playlist') plShown++;
    }
    const list = this.pending.filter((t) => !(qt && t.id === qt.id)).map((t) => ({ ...t }));
    const lastMap = { ...this.userLastPlayedAt };
    const qtKey = qt && qt.source === 'request' ? fairKey(qt) : null;
    let lastBy = qt ? qtKey : this.lastPlayedBy;
    if (qtKey) lastMap[qtKey] = this.now();
    let clock = this.now();
    const fb = this.fallback;
    let plPointer = fb && fb.tracks.length && !qt ? this.nextPlaylistIndex() : fb ? fb.pointer : 0;
    while (out.length < count) {
      const req = pickFrom(list, lastBy, lastMap);
      const plIndex =
        !req && fb && fb.tracks.length && plShown < FALLBACK_PREVIEW_COUNT && plPointer >= 0
          ? this.nextPlaylistIndex(plPointer, null)
          : -1;
      if (req) {
        out.push({ ...req, source: 'request' });
        list.splice(list.indexOf(req), 1);
        lastBy = fairKey(req);
        lastMap[lastBy] = ++clock;
      } else if (plIndex >= 0) {
        // リクエストが尽きた後に流れるプレイリストの曲を、先の分までまとめて見せる
        const t = fb.tracks[plIndex];
        plPointer = plIndex + 1;
        plShown++;
        out.push({ id: 'preview-pl-' + plShown, ...t, addedBy: null, source: 'playlist' });
        lastBy = null;
      } else {
        break;
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // 再生監視ループ
  // -------------------------------------------------------------------------

  /** Spotify側の実際のキュー内容を取得(取れなければ null) */
  async getSpotifyQueue() {
    try {
      const q = await this.api('/me/player/queue');
      return (q && q.queue ? q.queue : []).filter((t) => t && t.uri);
    } catch (e) {
      this.log.error('[spotify] キュー取得に失敗:', e.message);
      return null;
    }
  }

  async enqueueToSpotify(next) {
    if (next.local) {
      // ローカルファイルの曲はSpotifyのキューに入れられない(APIが受け付けない)。
      // 「次に流す曲」として押さえておき、前の曲の終わり際に直接切り替える(pollTickInner)
      this.enqueueFail = null;
      this.queuedTrack = next;
      this.commitPick(next);
      return true;
    }
    // すでに同じ曲がSpotifyのキューに入っていれば投入しない(二重投入=同じ曲の連続再生を防ぐ)
    // Spotifyのキュー一覧には、自分で入れた曲のあとに「再生中のプレイリストやアルバムの続き」も並び、
    // 件数合わせで同じ曲が繰り返されることもある。なので「先頭にある = 次に流れる」場合だけ投入済みとみなす
    this.sendingId = next.id;
    try {
      const q = await this.getSpotifyQueue();
      const isNext = (list) => !!(list && list.length && isSameTrack(list[0], next.uri));
      const count = (list) => (list ? list.filter((t) => isSameTrack(t, next.uri)).length : null);
      if (isNext(q)) {
        this.log.log('[queue] 既にキューの先頭にあるため投入をスキップ:', next.name);
      } else {
        // 安全装置: 1曲の間にキューへ入れるのは本来1曲だけ。何が起きても積み上がらないようにする
        if (this.enqueuedThisTrack >= MAX_ENQUEUE_PER_TRACK) {
          this.log.warn('[queue] 1曲の間に投入しすぎのため、この曲が終わるまで投入を止めます:', next.name);
          return false;
        }
        this.enqueuedThisTrack++;
        try {
          await this.api('/me/player/queue?uri=' + encodeURIComponent(next.uri), { method: 'POST' });
        } catch (e) {
          // 失敗に見えても実際には入っていることがある。確かめて、本当に入っていない場合だけ失敗にする
          if (e.status === 429) throw e;
          const after = await this.getSpotifyQueue();
          const before = count(q);
          const added = isNext(after) || (before !== null && after && count(after) > before);
          if (!added) {
            this.enqueuedThisTrack--; // 実際には入っていないので数えない
            if (this.isTrackRejected(e)) {
              const n = this.enqueueFail && this.enqueueFail.uri === next.uri ? this.enqueueFail.count + 1 : 1;
              this.enqueueFail = { uri: next.uri, count: n };
              // 地域で再生できない・削除された曲などは何度やっても入らない。止まらないよう飛ばす
              if (n >= 3) {
                this.dropUnplayable(next);
                return false;
              }
            }
            throw e;
          }
          this.log.warn('[queue] 投入はエラー応答だったが、実際にはキューに入っていた:', next.name);
        }
      }
      this.enqueueFail = null;
      this.queuedTrack = next;
      this.commitPick(next);
      return true;
    } finally {
      this.sendingId = null;
    }
  }

  /** その曲自体がSpotifyに受け付けられない種類のエラーか(端末がない・Premiumでない等は除く) */
  isTrackRejected(e, track = null) {
    const codes = track && track.local ? [400, 403, 404] : [400, 404];
    return codes.includes(e.status) && !/device|premium/i.test(String(e.message));
  }

  /** 再生できない曲を飛ばす(リクエストなら取り下げ、プレイリストなら次の曲へ) */
  dropUnplayable(item) {
    if (item.source === 'request') {
      this.pending = this.pending.filter((t) => t.id !== item.id);
    } else {
      this.commitPick(item);
      // 次の周回でまた同じ曲に引っかからないよう、印を付けて以後は飛ばす(プレイリストを選び直すと戻る)
      const t = this.fallback && this.fallback.tracks[item.playlistIndex];
      if (t && sameUri(t.uri, item.uri)) t.bad = true;
    }
    if (this.queuedTrack && this.queuedTrack.id === item.id) this.queuedTrack = null;
    this.enqueueFail = null;
    this.notice = {
      text: item.local
        ? `「${item.name}」はローカルファイルで、プレイリストの中に見つからないか流せなかったため飛ばしました`
        : `「${item.name}」はSpotifyで再生できない曲だったため飛ばしました`,
      at: this.now(),
    };
    this.log.warn('[queue] 再生できない曲を飛ばしました:', item.name);
    this.persist();
    this.onChange();
  }

  /**
   * 意図した曲を確実に再生する。
   * Spotifyのキュー先頭に居るなら「次へ」で消費し(キューに残骸を残さない)、
   * 居ない場合はURI指定で直接再生する。
   */
  async forcePlay(track) {
    if (track.local) return this.playLocal(track);
    const q = await this.getSpotifyQueue();
    if (q && q.length && isSameTrack(q[0], track.uri)) {
      await this.api('/me/player/next', { method: 'POST' });
    } else {
      await this.api('/me/player/play', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uris: [track.uri] }),
      });
    }
  }

  /**
   * ローカルファイルの曲を流す。キューにもURI指定の再生にも使えないので、
   * その曲が入っているプレイリストを「N曲目から再生」する。
   * ファイルは再生中の端末(ホストのPC・スマホ)に入っている必要がある。
   */
  async playLocal(track) {
    const pos = await this.locateLocal(track);
    await this.api('/me/player/play', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context_uri: track.contextUri, offset: { position: pos } }),
    });
  }

  /** プレイリストが編集されて位置がずれていないか確かめ、ずれていれば探し直す */
  async locateLocal(track) {
    const notFound = () =>
      Object.assign(new Error(`ローカルファイル「${track.name}」がプレイリストの中に見つかりません`), { status: 404 });
    if (!PLAYLIST_URI_RE.test(String(track.contextUri || ''))) throw notFound();
    const id = track.contextUri.split(':')[2];
    const find = (entries) => entries.find((e) => sameUri(e.uri, track.uri) && Number.isInteger(e.pos));
    if (Number.isInteger(track.pos)) {
      try {
        const hit = find(extractPlaylistEntries(await this.fetchPlaylistPage(this.tokens, id, track.pos, 1), track.pos, id));
        if (hit && hit.pos === track.pos) return track.pos;
      } catch (e) {
        if (e.status === 429) throw e;
      }
    }
    for (let offset = 0, pages = 0; offset != null && offset < this.maxPlaylistTracks && pages < 40; pages++) {
      const page = await this.fetchPlaylistPage(this.tokens, id, offset);
      const entries = extractPlaylistEntries(page, offset, id);
      const hit = find(entries);
      if (hit) {
        this.log.log(`[local] プレイリスト内の位置が変わっていたため探し直しました: ${track.pos} → ${hit.pos}`);
        track.pos = hit.pos;
        const fb = this.fallback;
        if (fb) for (const t of fb.tracks) if (sameUri(t.uri, track.uri) && t.contextUri === track.contextUri) t.pos = hit.pos;
        return hit.pos;
      }
      offset = nextPlaylistOffset(page, offset);
    }
    throw notFound();
  }

  /**
   * 決めておいた曲を今すぐ流す(想定外の曲が流れたときの補正・ローカルファイルへの切り替え共通)。
   * 流せない曲だった場合は飛ばして false を返す。
   */
  async playNow(target, prevUri) {
    if (this.sendingId === target.id) return false; // 同じ曲を別の処理が送っている最中
    this.sendingId = target.id;
    try {
      await this.forcePlay(target);
    } catch (e) {
      if (!this.isTrackRejected(e, target)) throw e;
      this.dropUnplayable(target);
      return false;
    } finally {
      this.sendingId = null;
    }
    if (!(this.history[0] && this.history[0].id === target.id)) {
      if (target !== this.queuedTrack) this.commitPick(target);
      this.queuedTrack = target;
      this.markQueuedAsPlayed();
    }
    // ローカルファイルは、端末にファイルが無いと流れない。本当に流れ始めたかを確かめる
    // (すぐ確かめられなければ、次の確認で判断する)
    this.localCheck = target.local
      ? { id: target.id, uri: target.uri, name: target.name, prevUri: prevUri || null, at: this.now() }
      : null;
    if (target.local && (await this.localStartedNow(target))) this.localCheck = null;
    this.lastTrackUri = target.uri;
    this.lastProgressMs = 0;
    this.enqueuedThisTrack = 0;
    this.schedulePoll(1500);
    this.onChange();
    return true;
  }

  /** 切り替えた直後に、ローカルファイルが流れ始めたかを一度だけ確かめる */
  async localStartedNow(target) {
    if (this.localVerifyDelayMs > 0) await new Promise((r) => setTimeout(r, this.localVerifyDelayMs));
    try {
      const st = await this.api('/me/player?additional_types=track');
      return !!(st && st.item && isSameTrack(st.item, target.uri) && (st.is_playing || st.progress_ms > 0));
    } catch {
      return false; // 確かめられなければ次の確認に任せる
    }
  }

  /** ローカルファイルが流れなかった(再生中の端末にファイルが無い)。以後は飛ばす */
  markLocalUnplayable(lc, device) {
    const fb = this.fallback;
    if (fb) for (const t of fb.tracks) if (sameUri(t.uri, lc.uri)) t.bad = true;
    this.history = this.history.filter((h) => h.id !== lc.id);
    const where = device && device.name ? `（${device.name}）` : '';
    this.notice = {
      text: `「${lc.name}」はローカルファイルのため、再生中の端末${where}にファイルが無いと流せません。飛ばしました`,
      at: this.now(),
    };
    this.log.warn('[local] ローカルファイルが流れなかったため飛ばします:', lc.name);
    this.persist();
  }

  markQueuedAsPlayed() {
    const qt = this.queuedTrack;
    if (!qt) return;
    if (qt.source === 'request') {
      const k = fairKey(qt);
      this.lastPlayedBy = k;
      this.userLastPlayedAt[k] = this.now();
      this.pruneLastPlayed();
      this.pending = this.pending.filter((t) => t.id !== qt.id);
    } else {
      this.lastPlayedBy = null;
    }
    this.history.unshift({ ...qt, playedAt: this.now() });
    this.history = this.history.slice(0, 30);
    this.nowItemId = qt.id;
    this.queuedTrack = null;
    this.persist();
  }

  /**
   * 前回の確認のあと、今の曲が終わり、さらに「次に再生」に入れた曲も終わるほど時間がたったか
   * (曲の長さで判断する。短い曲が続いたときも、流れ終わった曲を流し直さないように)
   */
  queuedMayHaveFinished() {
    const p = this.playback;
    const qt = this.queuedTrack;
    if (!qt || !qt.durationMs || !p || !p.active || !p.isPlaying || !p.track || !p.track.durationMs) return false;
    const lastEnd = (p.fetchedAt || 0) + p.track.durationMs - (p.progressMs || 0);
    return this.now() > lastEnd + qt.durationMs;
  }

  /**
   * 長い空白の後に、今のSpotifyの状態へ合わせ直す。
   * 「次に再生」に入れておいた曲が、流れている/まだ待っている/もう流れ終わった のどれかを確かめる
   */
  async resyncAfterGap(cur) {
    const prevUri = this.lastTrackUri;
    this.localCheck = null;
    this.lastTrackUri = null; // 「曲が変わった」とみなして補正しないように
    this.lastProgressMs = null;
    this.enqueuedThisTrack = 0;
    const qt = this.queuedTrack;
    if (!qt) return;
    if (isSameTrack(cur, qt.uri)) {
      this.markQueuedAsPlayed(); // 今流れている
      return;
    }
    // ローカルファイルはSpotifyのキューに入れていない(今の曲の終わりに切り替える)ので、そのまま待つ
    if (qt.local) return;
    const q = await this.getSpotifyQueue();
    if (!q) return; // 確かめられなければ、記憶のまま(次の確認でまた見る)
    if (q.length && isSameTrack(q[0], qt.uri)) return; // まだ「次に再生」で待っている
    if (prevUri && sameUri(cur.uri, prevUri)) {
      // 前と同じ曲のまま(一時停止・端末が一時的に見えなくなった等)なので、入れた曲はまだ流れていない
      if (q.some((t) => isSameTrack(t, qt.uri))) return; // ホストが手で入れた曲の後ろで待っている
      // Spotifyの「次に再生」から消えている(端末の切り替え等)。もう一度入れ直す
      this.log.log('[player] 「次に再生」から消えていたので入れ直します:', qt.name);
      const fb = this.fallback;
      if (qt.source === 'playlist' && fb && fb.tracks.length && qt.playlistIndex != null) fb.pointer = qt.playlistIndex;
      this.queuedTrack = null;
      this.persist();
      return;
    }
    // キューの曲は、流れていた曲の次に流れる。空白の間に流れ終わったとみなす(もう一度は流さない)
    this.log.log('[player] 確認できなかった間に流れ終わったとみなします:', qt.name);
    this.markQueuedAsPlayed();
    this.nowItemId = null; // 今流れているのは、その後の別の曲
  }

  /** 交代の記録が増え続けないよう、古いものから捨てる */
  pruneLastPlayed() {
    const keys = Object.keys(this.userLastPlayedAt);
    if (keys.length <= 300) return;
    keys
      .sort((a, b) => this.userLastPlayedAt[a] - this.userLastPlayedAt[b])
      .slice(0, keys.length - 300)
      .forEach((k) => delete this.userLastPlayedAt[k]);
  }

  async pollTickInner() {
    if (!this.tokens) return;
    await this.warmUp();
    if (!this.tokens) return this.onChange();
    try {
      const st = await this.api('/me/player?additional_types=track');
      this.pollErr = null;
      if (!st || !st.item) {
        // 長く止めていると、Spotifyは「流している端末は無い」と答えるようになる。最後の端末で再生し直せるようにしておく
        this.playback = { active: false, canResume: !!this.lastDeviceId };
        this.onChange();
        return;
      }
      const cur = st.item;
      if (st.is_playing) this.lastPlayingAt = this.now();
      if (st.device && st.device.id) this.lastDeviceId = st.device.id;
      if (this.waitingForSkip(cur) || this.waitingForControl(st)) return;

      // 長く確かめられなかった後(誰も使っていない間の休止・Spotifyに止められていた・再起動)は、
      // その間にSpotify側で曲が進んでいる。前の記憶のまま「想定外の曲」と判断して補正すると、
      // 流れている曲を途中で切って、もう流れたリクエストをもう一度流してしまう。今の状態に合わせ直す
      const resync = !this.lastPollOkAt || this.now() - this.lastPollOkAt > RESYNC_GAP_MS || this.queuedMayHaveFinished();
      this.lastPollOkAt = this.now();
      if (resync) await this.resyncAfterGap(cur);

      // リピート再生が有効だとキューより優先され、同じ曲が延々と流れて交通整理が破綻する
      if (st.repeat_state && st.repeat_state !== 'off' && this.now() - this.repeatOffTriedAt > 60 * 1000) {
        this.repeatOffTriedAt = this.now();
        try {
          await this.api('/me/player/repeat?state=off', { method: 'PUT' });
          this.log.log('[player] リピート再生をオフにしました');
        } catch {
          /* 端末によっては失敗しても致命的ではない */
        }
      }

      // ローカルファイルへ切り替えた直後: 本当に流れ始めたかを確かめる
      let localFailed = false;
      let localStuck = false;
      const lc = this.localCheck;
      if (lc) {
        const onLocal = isSameTrack(cur, lc.uri);
        const age = this.now() - lc.at;
        if (onLocal && (st.is_playing || st.progress_ms > 0)) {
          this.localCheck = null; // 無事に流れ始めた
        } else if (age < 3000 || ((onLocal || sameUri(cur.uri, lc.prevUri)) && age < LOCAL_CHECK_MS)) {
          // 端末の切り替えが終わっていないだけかもしれない。少し待ってからもう一度見る
          this.schedulePoll(1500);
          this.onChange();
          return;
        } else {
          // 別の曲が流れている / 止まったまま → 再生中の端末にファイルが無い
          this.localCheck = null;
          localFailed = true;
          localStuck = onLocal || !st.is_playing;
          this.markLocalUnplayable(lc, st.device);
        }
      }

      const trackChanged = this.lastTrackUri !== null && !sameUri(this.lastTrackUri, cur.uri);
      // 同じ曲が頭から再生し直されたことの検知:
      // 前回は終盤(残り30秒以内)だったのに今回は冒頭15秒以内に戻っている。
      // 短い曲(ローカルファイルのジングル等)では「終盤」と「冒頭」が重なって誤検知し、
      // 曲の途中で次の曲に切り替えてしまうので、再生位置が実際に巻き戻ったことも条件にする
      const half = (cur.duration_ms || 0) / 2;
      const replayed =
        !trackChanged &&
        this.lastProgressMs !== null &&
        st.progress_ms + 2000 < this.lastProgressMs &&
        cur.duration_ms - this.lastProgressMs < Math.min(30000, half) &&
        st.progress_ms < Math.min(15000, half);
      const boundary = trackChanged || replayed;
      if (boundary) this.enqueuedThisTrack = 0;

      // 投入した曲が始まったか。曲が変わった瞬間を取り逃しても、
      // 「投入した曲が冒頭を再生中」なら開始済みとみなす(同じ曲を続けて選んだ場合の取りこぼし対策)
      const qt = this.queuedTrack;
      const queuedStarted = qt && isSameTrack(cur, qt.uri) && (boundary || st.progress_ms < 10000);

      if (trackChanged && !queuedStarted) this.nowItemId = null; // アプリが流した曲ではなくなった
      if (queuedStarted) {
        this.markQueuedAsPlayed();
      } else if ((boundary && this.now() > this.correctionCooldownUntil) || localFailed) {
        // 想定外の曲、または同じ曲の再再生。流すべき曲が分かっている場合だけ補正する
        // (ローカルファイルが流れず止まってしまった場合も、次の曲で再開する)
        let target = this.queuedTrack;
        if (!target && (this.pending.length || replayed || localStuck)) target = this.pickNext();
        if (target) {
          this.log.log('[player] 想定外の再生を検知 → 補正:', target.name);
          this.correctionCooldownUntil = this.now() + 10000;
          await this.playNow(target, cur.uri);
          return;
        }
        // 流すべき曲が無い場合はホストの手動選曲を尊重し、この曲の終わりから自動運転に戻る
      }
      if (!queuedStarted && !this.queuedTrack && (boundary || this.lastTrackUri === null)) {
        this.followHostInPlaylist(cur.uri);
      }
      this.lastTrackUri = cur.uri;
      this.lastProgressMs = st.progress_ms;

      // 常に次の1曲をSpotifyのキューに載せておく。
      // 曲の終わり際に投入する方式だと、それより前にスキップを押したとき
      // 次の曲が用意されておらず交通整理から外れてしまうため。
      // 一時停止中も載せておく(一時停止中にスキップされても、意図した曲に進むように)
      if (!this.queuedTrack && this.now() >= this.enqueueRetryAt) {
        const next = this.pickNext();
        if (next) {
          try {
            await this.enqueueToSpotify(next);
            this.enqueueFailStreak = 0;
            this.enqueueRetryAt = 0;
          } catch (e) {
            // 端末が受け付けない等で失敗し続けるとき、確認のたびに何回も呼ばないよう間をあける
            // (1回目はすぐやり直す。続けて失敗したら10秒→20秒→…最大2分。曲自体が受け付けられない場合は3回で飛ばすので対象外)
            if (e.status !== 429 && !this.isTrackRejected(e, next)) {
              this.enqueueFailStreak++;
              if (this.enqueueFailStreak >= 2) {
                this.enqueueRetryAt = this.now() + Math.min(10000 * 2 ** (this.enqueueFailStreak - 2), 120000);
              }
            }
            throw e;
          }
        }
      }

      // 次がローカルファイルの曲なら(キューに入れられないので)、今の曲の終わり際に直接切り替える
      const nextUp = this.queuedTrack;
      if (nextUp && nextUp.local) {
        const remaining = (cur.duration_ms || 0) - (st.progress_ms || 0);
        // 次に流す曲がSpotifyのキューに無いため、曲が終わると再生が止まってしまうことがある。その場合も続きを流す
        const endedAndStopped = !st.is_playing && st.progress_ms > 0 && remaining <= 1000;
        if ((st.is_playing && remaining <= LOCAL_SWITCH_MS) || endedAndStopped) {
          this.log.log('[local] ローカルファイルの曲に切り替えます:', nextUp.name);
          await this.playNow(nextUp, cur.uri);
          return;
        }
        // 通常の間隔の確認では終わり際を逃すので、その時刻にもう一度確認を入れる
        if (st.is_playing && remaining < 10000) this.schedulePoll(Math.max(300, remaining - LOCAL_SWITCH_MS + 800));
      }

      const h0 = this.history[0];
      const byReq = h0 && isSameTrack(cur, h0.uri) && h0.addedBy ? h0 : null;
      this.playback = {
        active: true,
        isPlaying: st.is_playing,
        progressMs: st.progress_ms,
        device: st.device ? st.device.name : null,
        fetchedAt: this.now(),
        track: trackInfo(cur),
        addedBy: byReq ? byReq.addedBy : null,
        owner: byReq && byReq.clientId ? ownerKey(byReq.clientId) : null,
      };
      this.onChange();
    } catch (e) {
      this.pollErr = String(e.message || e);
      this.onChange();
    }
  }

  /**
   * スキップの直後、Spotifyの返事はしばらく前の曲のままのことがある。
   * それを「想定外の曲」と判断すると、飛ばした曲をもう一度流してしまうので、反映されるまで少し待つ。
   * @returns まだ反映待ちなら true(今回の確認では何もしない)
   */
  waitingForSkip(cur) {
    const s = this.skipSettle;
    if (!s) return false;
    if (isSameTrack(cur, s.uri)) {
      this.skipSettle = null;
      this.lastTrackUri = cur.uri; // 地域などの都合で別のIDの曲に置き換わっていても「曲が変わった」としない
      return false;
    }
    if (this.now() < s.until && s.stale.some((u) => sameUri(cur.uri, u))) {
      this.schedulePoll(SKIP_RECHECK_MS);
      return true;
    }
    this.skipSettle = null;
    return false;
  }

  /**
   * 一時停止・再生・頭出しの直後も、Spotifyの返事はしばらく前の状態のままのことがある。
   * 画面のボタンが元に戻ってちらついたり、「同じ曲がまた頭から流れた」と間違えたりしないよう、反映されるまで少し待つ
   */
  waitingForControl(st) {
    const now = this.now();
    const p = this.playSettle;
    const s = this.seekSettle;
    const playPending = p && now < p.until && !!st.is_playing !== p.want;
    const seekPending = s && now < s.until && isSameTrack(st.item, this.lastTrackUri) && st.progress_ms > now - s.at + 3000;
    if (playPending || seekPending) {
      this.schedulePoll(SKIP_RECHECK_MS);
      return true;
    }
    this.playSettle = null;
    this.seekSettle = null;
    return false;
  }

  /**
   * pollTickInner を必ず1本だけ実行する。実行中に来た要求は1回にまとめて後追いする。
   * (多重実行すると同じ曲を二重にキュー投入してしまう)
   */
  async pollTick() {
    if (this.pollBusy) {
      this.pollAgain = true;
      return;
    }
    await this.runExclusive(async () => {
      await this.pollTickInner();
      while (this.pollAgain) {
        this.pollAgain = false;
        await this.pollTickInner();
      }
    });
  }

  /** 再生の確認とスキップが同時に動かないように、1つだけ実行する(呼ぶ前に pollBusy でないことを確かめる) */
  async runExclusive(fn) {
    this.pollBusy = true;
    let done;
    this.busyRun = new Promise((r) => (done = r));
    try {
      return await fn();
    } finally {
      this.pollBusy = false;
      done();
      // 確認の途中で連携が解除された場合、その確認が書き戻した再生状態を消し直す
      if (this.disconnectedDuringPoll) {
        this.disconnectedDuringPoll = false;
        if (!this.tokens) {
          this.resetHostRuntime();
          this.onChange();
        }
      }
    }
  }

  get isPlaying() {
    return !!(this.playback && this.playback.active && this.playback.isPlaying);
  }

  // -------------------------------------------------------------------------
  // 画面に配る状態
  // -------------------------------------------------------------------------

  stateJson() {
    const qt = this.queuedTrack;
    const fb = this.fallback;
    return {
      version: APP_VERSION,
      notice: this.notice && this.now() - this.notice.at < 3 * 60 * 1000 ? this.notice.text : null,
      authorized: !!this.tokens,
      host: this.hostProfile ? this.hostProfile.display_name : null,
      authError: this.authError,
      pollError: this.pollErr,
      playback: this.playback,
      queuedTrack: publicItem(qt),
      pending: this.pending.map((t) => ({ ...publicItem(t), queued: !!(qt && qt.id === t.id) })),
      preview: this.computePreview(10).map(publicItem),
      history: this.history.slice(0, 10).map(publicItem),
      fallback: fb
        ? {
            id: fb.id,
            name: fb.name,
            image: fb.image,
            count: fb.tracks.length,
            pointer: fb.pointer,
            localCount: fb.tracks.filter((t) => t.local).length,
            skippedCount: fb.tracks.filter((t) => !isPlayableEntry(t)).length,
          }
        : null,
      // Spotifyに止められている間は、再開までの残り時間を画面に出す
      rateLimitMs: this.rateLimitRemainingMs() || null,
      // ホスト画面で消された端末(公開してよい印だけ)。本人の画面が「外されました」と気づくため
      removed: Object.entries(this.removedMembers)
        .filter(([, at]) => this.now() - at < REMOVED_NOTICE_MS)
        .map(([key]) => key)
        .slice(-50),
    };
  }

  // -------------------------------------------------------------------------
  // HTTPリクエストの処理(実行環境に依存しない形で受け取り、返す)
  //
  // req: { method, path, query, body, origin, code }
  // 戻り値: { status, json } | { status, html } | { status, redirect }
  // -------------------------------------------------------------------------

  /**
   * 合言葉の確認。'host'(ホスト用の合言葉) / 'guest'(みんな用の合言葉) / null(どちらでもない)。
   * - ホスト用の合言葉はみんな用の代わりにも使える
   * - ホスト用の合言葉が未設定なら、みんな用の合言葉でホストの操作もできる(以前と同じ動き)
   * - みんな用が未設定なら誰でも使える(PC版で同じWi-Fi内だけで使う場合など)
   */
  accessLevel(code, hostCode) {
    const isHostCode = (c) => !!this.hostCode && !!c && safeEqual(c, this.hostCode);
    if (isHostCode(hostCode) || isHostCode(code)) return 'host';
    const guestOk = !this.accessCode || safeEqual(code, this.accessCode) || safeEqual(hostCode, this.accessCode);
    if (!guestOk) return null;
    return this.hostCode ? 'guest' : 'host';
  }

  checkAccess(code, hostCode) {
    return this.accessLevel(code, hostCode) !== null;
  }

  /** ホスト用の合言葉が必要な操作か */
  isHostOnly(path, query) {
    return (
      path.startsWith('/api/host/') ||
      path === '/api/playlist' ||
      path === '/api/skip' ||
      path === '/api/debug/playlist' ||
      (path === '/login' && query.role !== 'guest')
    );
  }

  /**
   * 友だちのメールアドレスを見てよいか。ホスト用の合言葉が設定されていればそれで判断し、
   * 未設定(みんな用の合言葉でホスト画面が開ける)なら、ホストとしてログインした端末だけにする
   */
  canSeePrivate(level, cid) {
    return (!!this.hostCode && level === 'host') || this.isHostDevice(cid);
  }

  redirectUriFor(origin) {
    return this.fixedRedirectUri || `${origin}/callback`;
  }

  async handle(req) {
    const { method, path } = req;
    const query = req.query || {};
    const body = req.body || {};

    // Spotifyから戻ってくるURLは合言葉を付けられないので、OAuthのstateで本人確認する
    if (path === '/callback') return this.handleCallback(query);

    const level = this.accessLevel(req.code, req.hostCode);
    if (!level) {
      if (path === '/login') return htmlPage(401, '合言葉が違います。トップページで合言葉を入れ直してください。');
      return json({ error: '合言葉が違います', needCode: true }, 401);
    }
    if (level !== 'host' && this.isHostOnly(path, query)) {
      if (path === '/login') {
        return htmlPage(403, 'ホスト用の合言葉が必要です。ホスト画面で合言葉を入れてから、もう一度押してください。');
      }
      return json({ error: 'ホスト用の合言葉が必要です', needHostCode: true }, 403);
    }

    // 「今アプリを開いている人」の把握(端末の印だけ記録する)
    const cid = body.clientId || query.clientId;
    if (cid && path !== '/login') this.touchPresence(cid);

    try {
      if (path === '/login' && method === 'GET') return this.handleLogin(query, req.origin);
      if (path === '/api/state' && method === 'GET') return json(this.stateJson());
      if (path === '/api/search' && method === 'GET') return await this.search(query);
      if (path === '/api/me' && method === 'GET') return this.guestStatus(query);
      if (path === '/api/name' && method === 'POST') return this.setName(body);
      if (path === '/api/handoff' && method === 'POST') return this.createHandoff(body);
      if (path === '/api/handoff/claim' && method === 'POST') return this.claimHandoff(body);
      if (path === '/api/me/disconnect' && method === 'POST') return this.guestDisconnect(body);
      if (path === '/api/my/liked' && method === 'GET') return await this.guestLiked(query);
      if (path === '/api/my/playlists' && method === 'GET') return await this.guestPlaylists(query);
      if (path === '/api/my/playlist-tracks' && method === 'GET') return await this.guestPlaylistTracks(query);
      if (path === '/api/my/save' && method === 'POST') return await this.guestSave(body);
      if (path === '/api/my/saved' && method === 'GET') return await this.guestSaved(query);
      if (path === '/api/queue' && method === 'POST') return this.addRequest(body);
      let m = path.match(/^\/api\/queue\/([^/]+)$/);
      if (m && method === 'DELETE') return this.removeRequest(decodeURIComponent(m[1]), body.clientId || query.clientId);
      m = path.match(/^\/api\/queue\/([^/]+)\/move$/);
      if (m && method === 'POST') return this.moveRequest(decodeURIComponent(m[1]), body);
      if (path === '/api/host/playlists' && method === 'GET') return await this.hostPlaylists(query);
      if (path === '/api/host/disconnect' && method === 'POST') return this.hostDisconnect();
      if (path === '/api/host/members' && method === 'GET') return await this.hostMembers(query, level);
      if (path === '/api/host/register-done' && method === 'POST') return this.registerDone(body, level);
      if (path === '/api/host/kick' && method === 'POST') return this.hostKick(body, level);
      if (path === '/api/host/remove' && method === 'POST') return this.hostRemove(body, level);
      if (path === '/api/host/clear-requests' && method === 'POST') return this.hostClearRequests(body, level);
      if (path === '/api/register-request' && method === 'POST') return this.registerRequest(body);
      if (path === '/api/playlist' && method === 'POST') return await this.setPlaylist(body);
      if (path === '/api/skip' && method === 'POST') return await this.skip();
      if (path === '/api/host/player' && method === 'POST') return await this.hostPlayer(body);
      if (path === '/api/debug/playlist' && method === 'GET') return await this.debugPlaylist(query);
      return json({ error: 'not found' }, 404);
    } catch (e) {
      if (e && e.busy) return json({ error: e.message, busy: true, retryMs: e.retryMs }, 503);
      return json({ error: String((e && e.message) || e) }, e && e.status === 429 ? 429 : 500);
    }
  }

  // ---- OAuth ----

  handleLogin(query, origin) {
    if (!this.clientId || !this.clientSecret) {
      return htmlPage(500, 'SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET が設定されていません。');
    }
    const role = query.role === 'guest' ? 'guest' : 'host';
    if (role === 'guest' && !query.clientId) return htmlPage(400, 'clientId がありません');
    if (role === 'guest' && this.isRemoved(String(query.clientId))) {
      return htmlPage(403, REMOVED_MSG + '。アプリに戻って名前を入れてから、もう一度押してください。');
    }
    const state = crypto.randomUUID().replace(/-/g, '');
    const redirectUri = this.redirectUriFor(origin);
    this.pruneOauthStates();
    this.oauthStates[state] = {
      role,
      clientId: query.clientId ? String(query.clientId).slice(0, 100) : null,
      // ホストが「この端末はホストの端末」と確かめるためだけのログイン(別の人のアカウントなら差し替えない)
      verify: role === 'host' && query.verify === '1',
      redirectUri,
      ts: this.now(),
    };
    this.persist();
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      scope: role === 'guest' ? GUEST_SCOPES : HOST_SCOPES,
      redirect_uri: redirectUri,
      state,
      show_dialog: role === 'guest' ? 'true' : 'false',
    });
    return { status: 302, redirect: `${this.accountsBase}/authorize?${params}` };
  }

  async handleCallback(query) {
    const st = this.oauthStates[query.state];
    try {
      if (query.error) throw new Error('Spotify側で連携がキャンセルされました: ' + query.error);
      if (!query.code || !st) throw new Error('ログイン手続きの有効期限が切れました。もう一度お試しください');
      delete this.oauthStates[query.state];
      const j = await this.tokenRequest({
        grant_type: 'authorization_code',
        code: query.code,
        redirect_uri: st.redirectUri,
      });
      const t = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: this.now() + j.expires_in * 1000 };
      if (st.role === 'guest') {
        const me = await this.apiWith(t, '/me', { priority: 'play' }); // ログインの途中は断ると手続きがやり直しになるので常に通す
        this.guests[st.clientId] = { ...t, name: me.display_name || 'guest', id: me.id, scope: j.scope || '' };
        // 連携できた = Dashboardへの登録が済んだので、登録のお願い(メールアドレス)は消す
        delete this.regRequests[ownerKey(st.clientId)];
        this.persist();
        return { status: 302, redirect: '/#connected' };
      }
      if (st.verify && this.tokens) {
        // 「この端末はホストの端末」の確認だけ。別の人のアカウントだったら、今のホストを差し替えない
        await this.warmUp();
        const me = await this.apiWith(t, '/me', { priority: 'play' }); // ログインの途中は断ると手続きがやり直しになるので常に通す
        if (!this.hostProfile || me.id !== this.hostProfile.id) {
          return htmlPage(403, HOST_VERIFY_FAILED_HTML);
        }
        this.addHostDevice(st.clientId);
        this.persist();
        return { status: 302, redirect: '/#host' };
      }
      this.tokens = t;
      this.authError = null;
      this.hostProfile = null;
      this.persist();
      await this.warmUp();
      this.addHostDevice(st.clientId);
      this.onChange();
      this.schedulePoll(500);
      return { status: 302, redirect: '/#host' };
    } catch (e) {
      const msg = String(e.message || e);
      if (st && st.role === 'guest') {
        // 審査前(Development mode)のSpotifyアプリは、Dashboardに登録された人しか連携できない
        if (/not registered/i.test(msg)) return htmlPage(403, GUEST_NOT_REGISTERED_HTML);
        return htmlPage(500, 'Spotifyとの連携に失敗しました: ' + escapeHtml(msg));
      }
      this.authError = msg;
      this.persist();
      return htmlPage(500, 'ログインに失敗しました: ' + escapeHtml(this.authError));
    }
  }

  /**
   * ホストのSpotify連携を解除する。保存していたログイン情報を消すので、
   * この後アプリはSpotifyの再生を一切操作しない(Spotifyアプリで自由に曲順を変えられる)。
   * リクエスト待ちの曲とプレイリストの設定は残し、もう一度ログインすれば続きから再開する。
   */
  hostDisconnect() {
    if (!this.tokens) return json({ ok: true });
    this.tokens = null;
    this.authError = null;
    this.hostDevices = [];
    this.resetHostRuntime();
    if (this.pollBusy) this.disconnectedDuringPoll = true;
    this.notice = {
      text: 'ホストのSpotify連携を解除しました。このアプリはSpotifyを操作しません（また使うときはホスト設定からログイン）',
      at: this.now(),
    };
    this.persist();
    this.onChange();
    return json({ ok: true });
  }

  // ---- 参加者の把握(ホスト画面) ----

  presenceOf(cid) {
    const key = ownerKey(String(cid).slice(0, 100));
    let p = this.presence.get(key);
    if (!p) {
      if (this.presence.size >= MAX_MEMBERS) this.prunePresence();
      p = { open: 0, lastReq: 0, lastSeen: 0 };
      this.presence.set(key, p);
    }
    return p;
  }

  /** その端末がアプリにアクセスしたことを記録する(保存しない) */
  touchPresence(cid) {
    const p = this.presenceOf(cid);
    p.lastReq = p.lastSeen = this.now();
    return p;
  }

  /** ライブ配信がつながった・切れた(PC版・クラウド版の配信処理から呼ばれる) */
  streamOpened(cid) {
    if (cid) this.touchPresence(cid).open++;
  }

  streamClosed(cid) {
    if (!cid) return;
    const p = this.presenceOf(cid);
    p.open = Math.max(0, p.open - 1);
    p.lastSeen = this.now();
    // 画面を閉じたら、すぐ「開いていない」にする(最後のアクセスからの猶予は使わない)
    if (!p.open) p.lastReq = 0;
  }

  prunePresence() {
    const now = this.now();
    for (const [k, p] of this.presence) {
      if (!p.open && now - p.lastSeen > NAME_HOLD_MS) this.presence.delete(k);
    }
    while (this.presence.size >= MAX_MEMBERS) this.presence.delete(this.presence.keys().next().value);
  }

  addHostDevice(cid) {
    if (!cid || !this.hostProfile || !this.hostProfile.id) return;
    const key = ownerKey(cid);
    const hostId = this.hostProfile.id;
    this.hostDevices = this.hostDevices.filter((d) => d && d.hostId === hostId && d.key !== key).slice(-9);
    this.hostDevices.push({ key, hostId });
  }

  /** ホストの端末か(ホストとしてログインした端末、またはホスト本人のアカウントでゲスト連携した端末) */
  isHostDevice(cid) {
    if (!cid || !this.hostProfile || !this.hostProfile.id) return false;
    const key = ownerKey(String(cid).slice(0, 100));
    if (this.hostDevices.some((d) => d && d.key === key && d.hostId === this.hostProfile.id)) return true;
    return this.isHostAccount(this.guests[String(cid)]);
  }

  pruneRegRequests() {
    const now = this.now();
    for (const [k, r] of Object.entries(this.regRequests)) {
      if (!r || now - r.at > REG_REQUEST_TTL_MS) delete this.regRequests[k];
    }
  }

  /** ホスト画面の参加者一覧。メールアドレスはホストの端末にだけ返す */
  async hostMembers(query, level = 'host') {
    if (this.tokens && !this.hostProfile) await this.warmUp();
    const viewer = String(query.clientId || '');
    const isHost = this.canSeePrivate(level, viewer);
    const now = this.now();
    this.pruneRegRequests();
    const rows = new Map();
    const row = (key) => {
      if (!rows.has(key)) {
        rows.set(key, { key, name: null, spotify: null, host: false, online: false, lastSeen: 0, pending: 0, played: 0, regRequested: false });
      }
      return rows.get(key);
    };
    for (const [key, m] of Object.entries(this.members)) {
      if (!m) continue;
      const r = row(key);
      r.name = m.name;
      r.lastSeen = Math.max(r.lastSeen, m.at || 0);
    }
    for (const [cid, g] of Object.entries(this.guests)) {
      if (!g) continue;
      const r = row(ownerKey(cid));
      r.spotify = g.name || 'Spotify';
      if (this.isHostAccount(g)) r.host = true;
    }
    for (const t of this.pending) {
      if (!t.clientId) continue;
      const r = row(ownerKey(t.clientId));
      r.pending++;
      if (!r.name) r.name = t.addedBy;
    }
    for (const t of this.history) if (t.clientId) row(ownerKey(t.clientId)).played++;
    for (const [key, p] of this.presence) {
      const online = p.open > 0 || now - p.lastReq < ONLINE_MS;
      // 名前も連携も無く、今も開いていない端末は出さない(一度ページを見ただけの人など)
      if (!online && !rows.has(key)) continue;
      const r = row(key);
      r.online = online;
      r.lastSeen = Math.max(r.lastSeen, p.lastSeen);
    }
    for (const key of Object.keys(this.regRequests)) row(key).regRequested = true;
    if (this.hostProfile) {
      for (const d of this.hostDevices) if (d && d.hostId === this.hostProfile.id && rows.has(d.key)) rows.get(d.key).host = true;
    }
    this.pruneRemoved();
    for (const key of Object.keys(this.removedMembers)) rows.delete(key);
    const members = [...rows.values()].sort(
      (a, b) => Number(b.online) - Number(a.online) || b.lastSeen - a.lastSeen
    );
    const requests = Object.entries(this.regRequests)
      .sort((a, b) => a[1].at - b[1].at)
      .map(([key, r]) => ({ key, name: (this.members[key] && this.members[key].name) || r.name || null, at: r.at, email: isHost ? r.email : null }));
    return json({ members, requests, isHostDevice: isHost, hostCodeSet: !!this.hostCode, now, usage: isHost ? this.usageStats() : null });
  }

  /** Spotifyへのアクセス回数と、止められたときの記録(本番で止められたときの原因調べ用) */
  usageStats() {
    const now = this.now();
    while (this.callLog.length && now - this.callLog[0].at >= CALL_WINDOW_MS) this.callLog.shift();
    this.rollCallStats();
    return {
      today: { ...this.callStats },
      last30s: this.callLog.length,
      lastHour: this.callsThisHour(),
      rateLimitMs: this.rateLimitRemainingMs() || null,
      lastRateLimit: this.lastRateLimit,
    };
  }

  /** 友だちが「Dashboardに登録してほしい」とメールアドレスを送る */
  registerRequest(body) {
    const cid = String(body.clientId || '').slice(0, 100);
    if (!cid) return json({ error: 'clientId がありません' }, 400);
    if (this.isRemoved(cid)) return json({ error: REMOVED_MSG, removed: true }, 403);
    const email = String(body.email || '').trim();
    if (email.length > 254 || !EMAIL_RE.test(email)) return json({ error: 'メールアドレスの形が正しくありません' }, 400);
    this.pruneRegRequests();
    const key = ownerKey(cid);
    if (!this.regRequests[key] && Object.keys(this.regRequests).length >= MAX_REG_REQUESTS) {
      return json({ error: '登録のお願いがいっぱいです。ホストに直接伝えてください' }, 429);
    }
    const name = (this.members[key] && this.members[key].name) || String(body.name || '').trim().slice(0, 40) || null;
    this.regRequests[key] = { email, name, at: this.now() };
    this.persist();
    return json({ ok: true });
  }

  /** ホストが「Dashboardに登録した」を押した(または不要になった)お願いを消す */
  registerDone(body, level = 'host') {
    if (!this.canSeePrivate(level, String(body.clientId || ''))) {
      return json({ error: 'ホストの端末からだけ操作できます' }, 403);
    }
    const key = String(body.key || '');
    if (this.regRequests[key]) {
      delete this.regRequests[key];
      this.persist();
    }
    return json({ ok: true });
  }

  /**
   * ホスト画面から、その人(端末)のSpotify連携を解除する(勝手にログアウトさせる)。
   * 本人はまた連携し直せる(完全に締め出すには、DashboardのUser Managementから外す)
   */
  hostKick(body, level = 'host') {
    // ホスト用の合言葉が未設定の間は、みんな用の合言葉でホスト画面が開けるので、ホストの端末だけに絞る
    if (!this.canSeePrivate(level, String(body.clientId || ''))) {
      return json({ error: 'ホストの端末からだけ操作できます' }, 403);
    }
    const key = String(body.key || '');
    let removed = 0;
    for (const cid of Object.keys(this.guests)) {
      if (ownerKey(cid) === key) {
        delete this.guests[cid];
        removed++;
      }
    }
    if (!removed) return json({ error: 'この人はSpotifyと連携していません' }, 404);
    this.persist();
    return json({ ok: true });
  }

  /**
   * ホスト画面から、その人(端末)を参加者一覧から消す。Spotify連携の有無に関係なく使える。
   * 名前・Spotify連携・登録のお願いを消し、本人が名前を入れ直すまで一覧に出さず、曲も追加できなくする。
   * songs: true なら、まだ流れていないその人のリクエストも消す(Spotifyに送り済みの1曲は除く)
   */
  hostRemove(body, level = 'host') {
    const viewer = String(body.clientId || '');
    if (!this.canSeePrivate(level, viewer)) return json({ error: 'ホストの端末からだけ操作できます' }, 403);
    const key = String(body.key || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) return json({ error: '消す人が指定されていません' }, 400);
    if (key === ownerKey(viewer)) return json({ error: '自分自身は消せません' }, 400);
    if (this.hostDevices.some((d) => d && d.key === key)) return json({ error: 'ホストの端末は消せません' }, 400);
    for (const cid of Object.keys(this.guests)) if (ownerKey(cid) === key) delete this.guests[cid];
    delete this.members[key];
    delete this.regRequests[key];
    let removedSongs = 0;
    if (body.songs) {
      const keep = (t) =>
        !t.clientId || ownerKey(t.clientId) !== key || (this.queuedTrack && this.queuedTrack.id === t.id) || this.sendingId === t.id;
      const before = this.pending.length;
      this.pending = this.pending.filter(keep);
      removedSongs = before - this.pending.length;
    }
    this.removedMembers[key] = this.now();
    this.pruneRemoved();
    this.persist();
    this.onChange();
    return json({ ok: true, removedSongs });
  }

  isRemoved(cid) {
    return !!(cid && this.removedMembers[ownerKey(cid)]);
  }

  pruneRemoved() {
    const now = this.now();
    for (const [k, at] of Object.entries(this.removedMembers)) if (!at || now - at > REMOVED_TTL_MS) delete this.removedMembers[k];
    const keys = Object.keys(this.removedMembers);
    if (keys.length > MAX_REMOVED) {
      keys
        .sort((a, b) => this.removedMembers[a] - this.removedMembers[b])
        .slice(0, keys.length - MAX_REMOVED)
        .forEach((k) => delete this.removedMembers[k]);
    }
  }

  /** ホストのSpotifyに紐づく、その場限りの再生状態を消す */
  resetHostRuntime() {
    this.hostProfile = null;
    this.playback = { active: false };
    this.pollErr = null;
    this.localCheck = null;
    this.lastTrackUri = null;
    this.lastProgressMs = null;
    this.enqueuedThisTrack = 0;
    this.enqueueFail = null;
    this.correctionCooldownUntil = 0;
    this.skipSettle = null;
    this.playSettle = null;
    this.seekSettle = null;
    this.nowItemId = null;
    this.lastDeviceId = null;
    // Spotifyの「次に再生」に入れた曲はSpotify側に残る(APIでは消せない)。
    // リクエスト曲はリクエスト待ちに残っているので、再ログイン後にあらためて流す
    if (this.queuedTrack) {
      this.queuedTrack = null;
      this.persist();
    }
  }

  // ---- 検索(ホストのトークンを使用。ゲストのログインは不要) ----

  async search(query) {
    if (!this.tokens) return json({ error: 'ホストがまだSpotifyにログインしていません' }, 409);
    const q = String(query.q || '').trim().slice(0, 100);
    if (!q) return json({ tracks: [] });
    // 同じ言葉の検索は、誰が検索してもSpotifyへ聞き直さない
    const key = q.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
    const hit = this.searchCache.get(key);
    if (hit && this.now() - hit.at < SEARCH_CACHE_MS) return json({ tracks: hit.tracks });
    const r = await this.api(`/search?type=track&limit=${SEARCH_LIMIT}&q=` + encodeURIComponent(q), { priority: 'browse' });
    const tracks = ((r && r.tracks && r.tracks.items) || []).map(trackInfo);
    this.searchCache.delete(key);
    this.searchCache.set(key, { at: this.now(), tracks });
    while (this.searchCache.size > MAX_SEARCH_CACHE) this.searchCache.delete(this.searchCache.keys().next().value);
    return json({ tracks });
  }

  // ---- ゲストの自分ライブラリ(要ゲストのSpotify連携) ----

  guestOf(query) {
    return this.guests[String(query.clientId || '')] || null;
  }

  /** 保存済みのゲスト情報にSpotifyのユーザーIDが無ければ補う(旧バージョンからの移行用) */
  async ensureGuestId(g) {
    if (g.id) return;
    const me = await this.apiWith(g, '/me', { priority: 'user' });
    g.id = me.id;
    if (!g.name) g.name = me.display_name;
    this.persist();
  }

  guestStatus(query) {
    const g = this.guestOf(query);
    const cid = String(query.clientId || '').slice(0, 100);
    return json({
      connected: !!g,
      name: g ? g.name : null,
      canSave: g ? this.guestCanSave(g) : false,
      regRequested: !!(cid && this.regRequests[ownerKey(cid)]),
      removed: this.isRemoved(cid),
    });
  }

  /** お気に入りへの追加を許可されているか(古いバージョンで連携した人は不明 = null) */
  guestCanSave(g) {
    if (g.scope == null) return null;
    return String(g.scope).split(' ').includes('user-library-modify');
  }

  /**
   * ゲスト自身のお気に入り(Liked Songs)に曲を追加する。
   * 2026年2月の仕様変更で PUT /me/tracks は PUT /me/library?uris=... に置き換わった。
   */
  async guestSave(body) {
    const g = this.guestOf(body);
    if (!g) return json({ error: 'お気に入りに追加するには、あなたのSpotifyとの連携が必要です', needConnect: true }, 409);
    const uri = String(body.uri || '');
    if (!TRACK_URI_RE.test(uri)) return json({ error: '曲のURIが不正です' }, 400);
    const reconnect = {
      error: 'お気に入りに追加するには、Spotifyとの連携をやり直してください(追加の許可が必要です)',
      needReconnect: true,
    };
    if (this.guestCanSave(g) === false) return json(reconnect, 403);
    try {
      await this.apiWith(g, '/me/library?uris=' + encodeURIComponent(uri), { method: 'PUT', priority: 'user' });
    } catch (e) {
      if (e.status === 404 || e.status === 405) {
        // 新しいAPIが使えない場合は旧API
        await this.apiWith(g, '/me/tracks?ids=' + uri.split(':')[2], { method: 'PUT', priority: 'user' });
      } else if (e.status === 401 || e.status === 403) {
        this.log.warn('[guest] お気に入り追加を拒否された:', e.message);
        return json(reconnect, 403);
      } else {
        throw e;
      }
    }
    this.forgetGuestCache(g, 'liked:');
    return json({ ok: true });
  }

  /** ゲストのお気に入りに入っているか(最大40曲まとめて確認) */
  async guestSaved(query) {
    const g = this.guestOf(query);
    if (!g) return json({ saved: {} });
    const uris = [...new Set(String(query.uris || '').split(','))].filter((u) => TRACK_URI_RE.test(u)).slice(0, 40);
    if (!uris.length) return json({ saved: {} });
    let flags = null;
    try {
      flags = await this.apiWith(g, '/me/library/contains?uris=' + uris.map(encodeURIComponent).join(','), { priority: 'browse' });
    } catch (e) {
      if (e.status === 404 || e.status === 405) {
        try {
          flags = await this.apiWith(g, '/me/tracks/contains?ids=' + uris.map((u) => u.split(':')[2]).join(','), { priority: 'browse' });
        } catch {
          flags = null;
        }
      }
      // 確認できなくても致命的ではない(♡のまま表示する)
    }
    const saved = {};
    if (Array.isArray(flags)) uris.forEach((u, i) => (saved[u] = !!flags[i]));
    return json({ saved });
  }

  guestDisconnect(body) {
    delete this.guests[String(body.clientId || '')];
    this.persist();
    return json({ ok: true });
  }

  async guestLiked(query) {
    const g = this.guestOf(query);
    if (!g) return json({ error: 'Spotify未連携です' }, 409);
    const offset = Math.max(0, Math.floor(Number(query.offset) || 0));
    const result = await this.guestCached(g, `liked:${offset}`, async () => {
      const r = await this.apiWith(g, `/me/tracks?limit=50&offset=${offset}`, { priority: 'browse' });
      const items = (r && r.items) || [];
      return {
        tracks: extractTracks(r),
        total: r && r.total,
        // limitが自動で下げられてもページ送りがずれないよう、実際の取得件数で進める
        nextOffset:
          items.length && r && (r.next || (typeof r.total === 'number' && offset + items.length < r.total)) ? offset + items.length : null,
      };
    });
    return json(result);
  }

  async guestPlaylists(query) {
    const g = this.guestOf(query);
    if (!g) return json({ error: 'Spotify未連携です' }, 409);
    const offset = Math.max(0, Math.floor(Number(query.offset) || 0));
    await this.ensureGuestId(g);
    const result = await this.guestCached(g, `playlists:${offset}`, async () => {
      const r = await this.apiWith(g, `/me/playlists?limit=50&offset=${offset}`, { priority: 'browse' });
      const own = ownPlaylistsOnly(r.items, g.id);
      return {
        playlists: own.map((p) => ({
          id: p.id,
          name: p.name,
          image: p.images && p.images.length ? p.images[p.images.length - 1].url : null,
          count: playlistTrackCount(p),
        })),
        // 他の人が作ったプレイリスト(フォロー中など)はSpotifyの制限で中身を読めないため隠した件数
        hidden: (r.items || []).filter(Boolean).length - own.length,
        nextOffset: r.next ? offset + ((r.items || []).length || 50) : null,
      };
    });
    return json(result);
  }

  async guestPlaylistTracks(query) {
    const g = this.guestOf(query);
    if (!g) return json({ error: 'Spotify未連携です' }, 409);
    const id = String(query.id || '');
    const offset = Math.max(0, Math.floor(Number(query.offset) || 0));
    if (!/^[A-Za-z0-9]{1,40}$/.test(id)) return json({ error: 'プレイリストIDが不正です' }, 400);
    const result = await this.guestCached(g, `pl:${id}:${offset}`, async () => {
      const page = await this.fetchPlaylistPage(g, id, offset, 50, 'browse');
      return { tracks: extractPlaylistEntries(page, offset, id), nextOffset: nextPlaylistOffset(page, offset) };
    });
    if (this.tokens && !this.hostProfile) await this.warmUp();
    return json({
      tracks: result.tracks,
      // ローカルファイルの曲はホストの端末にしか無いので、ホスト本人のプレイリストからだけ追加できる
      localAllowed: this.isHostAccount(g),
      nextOffset: result.nextOffset,
    });
  }

  /** このゲスト連携が、音楽を流しているホストと同じSpotifyアカウントか */
  isHostAccount(g) {
    return !!(g && g.id && this.hostProfile && this.hostProfile.id && g.id === this.hostProfile.id);
  }

  // ---- 名前(同じ名前を別の人が使えないようにする) ----

  /** その名前を、別の端末の人が最近使っているか */
  nameTaken(name, cid) {
    const n = normName(name);
    const mine = ownerKey(cid);
    const now = this.now();
    for (const [key, m] of Object.entries(this.members)) {
      if (key !== mine && m && normName(m.name) === n && now - m.at < NAME_HOLD_MS) return true;
    }
    return this.pending.some((t) => t.clientId && t.clientId !== cid && normName(t.addedBy) === n);
  }

  /**
   * 名前を登録する。別の人が使っている名前ならエラー。
   * 名前を変えたら、まだ流れていない自分のリクエストの表示名も変える。
   */
  claimName(rawName, cid, rejoin = false) {
    const name = String(rawName || '').trim().slice(0, 40);
    if (!name) return { error: '名前を入れてください', status: 400 };
    // ホスト画面で消された人は、本人が名前を入れ直したとき(rejoin)だけ戻れる。
    // (画面を開き直したときの自動の登録し直しや、曲の追加では戻らない)
    if (this.isRemoved(cid) && !rejoin) return { error: REMOVED_MSG, status: 403, removed: true };
    if (this.nameTaken(name, cid)) {
      return { error: `「${name}」は他の人が使っています。別の名前にしてください`, status: 409 };
    }
    const key = ownerKey(cid);
    const wasRemoved = !!this.removedMembers[key];
    delete this.removedMembers[key];
    const prev = this.members[key];
    this.members[key] = { name, at: this.now() };
    if (!prev || prev.name !== name || wasRemoved) {
      for (const t of this.pending) if (t.clientId === cid) t.addedBy = name;
      if (this.queuedTrack && this.queuedTrack.clientId === cid) this.queuedTrack.addedBy = name;
      this.pruneMembers();
      this.persist();
      this.onChange();
    } else if (this.now() - prev.at > 60 * 1000) {
      this.persist(); // 最終利用時刻の更新(毎回は保存しない)
    }
    return { name };
  }

  pruneMembers() {
    const now = this.now();
    const active = new Set(this.pending.map((t) => t.clientId && ownerKey(t.clientId)));
    for (const [key, m] of Object.entries(this.members)) {
      if (!active.has(key) && (!m || now - m.at > NAME_HOLD_MS * 2)) delete this.members[key];
    }
    const keys = Object.keys(this.members);
    if (keys.length > MAX_MEMBERS) {
      keys
        .sort((a, b) => this.members[a].at - this.members[b].at)
        .slice(0, keys.length - MAX_MEMBERS)
        .forEach((k) => delete this.members[k]);
    }
  }

  /**
   * LINEの中から外のブラウザへ移るときの合図を作る。
   * 端末のID(本人だけが知っている秘密)そのものはURLに入れない。入れると、誰かが自分のIDを入れたリンクを配って、
   * 開いた人にそのIDを使わせ、その人のSpotify連携などを横から使えてしまうため
   */
  createHandoff(body) {
    const cid = String(body.clientId || '').slice(0, 100);
    if (!cid) return json({ error: 'clientId がありません' }, 400);
    this.pruneOauthStates();
    const keys = Object.keys(this.handoffs);
    if (keys.length >= MAX_HANDOFFS) keys.slice(0, keys.length - MAX_HANDOFFS + 1).forEach((k) => delete this.handoffs[k]);
    const token = crypto.randomUUID().replace(/-/g, '');
    this.handoffs[token] = { cid, at: this.now() };
    this.persist();
    return json({ ok: true, token });
  }

  /**
   * 外のブラウザで合図を受け取る。LINEの中で使っていた名前・リクエスト・連携などを、このブラウザの新しいIDへ移す。
   * 古いIDは使えなくなるので、合図入りのリンクを他人に開かせても、作った人が相手のIDを知ることはない
   */
  claimHandoff(body) {
    const token = String(body.token || '');
    const cid = String(body.clientId || '').slice(0, 100);
    this.pruneOauthStates();
    const h = Object.prototype.hasOwnProperty.call(this.handoffs, token) ? this.handoffs[token] : null;
    if (!h || !cid) return json({ error: '引き継ぎの期限が切れました。名前を入れ直してください' }, 410);
    // このブラウザに前から名前がある場合は、LINEの中で同じ名前を使っていたとき(=同じ人)だけまとめる
    const old = this.members[ownerKey(h.cid)];
    if (body.name && !(old && normName(old.name) === normName(body.name))) {
      return json({ error: 'LINEの中で使っていた名前と違うため、引き継げません' }, 409);
    }
    delete this.handoffs[token]; // 1回だけ
    if (h.cid !== cid) this.moveDevice(h.cid, cid);
    this.persist();
    const m = this.members[ownerKey(cid)];
    return json({ ok: true, name: (m && m.name) || null });
  }

  /** 端末のIDを付け替える(名前・リクエスト・再生の記録・Spotify連携・ホストの端末の印など、IDで覚えているものを全部) */
  moveDevice(oldCid, newCid) {
    const oldKey = ownerKey(oldCid);
    const newKey = ownerKey(newCid);
    const move = (obj, from, to) => {
      if (obj && Object.prototype.hasOwnProperty.call(obj, from)) {
        obj[to] = obj[from];
        delete obj[from];
      }
    };
    // 移す先のブラウザで前から連携・お願いをしていたら、そちらを残す(他人の連携で上書きされないように)
    const moveIfEmpty = (obj, from, to) => (obj && obj[to] ? delete obj[from] : move(obj, from, to));
    moveIfEmpty(this.guests, oldCid, newCid);
    move(this.members, oldKey, newKey);
    moveIfEmpty(this.regRequests, oldKey, newKey);
    move(this.removedMembers, oldKey, newKey);
    move(this.userLastPlayedAt, 'd:' + oldKey, 'd:' + newKey);
    if (this.lastPlayedBy === 'd:' + oldKey) this.lastPlayedBy = 'd:' + newKey;
    for (const d of this.hostDevices) if (d && d.key === oldKey) d.key = newKey;
    for (const t of [...this.pending, this.queuedTrack, ...this.history]) if (t && t.clientId === oldCid) t.clientId = newCid;
    for (const st of Object.values(this.oauthStates)) if (st && st.clientId === oldCid) st.clientId = newCid;
    this.log.log('[handoff] 外のブラウザへ引き継ぎました');
    this.onChange();
  }

  setName(body) {
    if (!body.clientId) return json({ error: 'clientId がありません' }, 400);
    const r = this.claimName(body.name, String(body.clientId).slice(0, 100), body.rejoin === true);
    if (r.error) return json({ error: r.error, nameTaken: r.status === 409, removed: !!r.removed }, r.status);
    return json({ ok: true, name: r.name });
  }

  // ---- リクエストキュー操作 ----

  addRequest(body) {
    const { uri, name, artists, image, durationMs, user, clientId } = body;
    if (!uri || !clientId) return json({ error: 'uri / user / clientId は必須です' }, 400);
    const isLocal = LOCAL_URI_RE.test(String(uri));
    if (!TRACK_URI_RE.test(String(uri)) && !isLocal) return json({ error: '曲のURIが不正です' }, 400);
    const cid = String(clientId).slice(0, 100);
    if (this.pending.length >= MAX_PENDING_TOTAL) {
      return json({ error: `リクエストが${MAX_PENDING_TOTAL}曲たまっています。流れるまで少し待ってください` }, 429);
    }
    if (this.pending.filter((t) => t.clientId === cid).length >= MAX_PENDING_PER_USER) {
      return json({ error: `1人がリクエストできるのは${MAX_PENDING_PER_USER}曲までです` }, 429);
    }
    let local = null;
    if (isLocal) {
      // ローカルファイルは、音楽を流している端末(ホストのPC・スマホ)にしか無い。
      // ホスト本人が、自分のプレイリストに入れたものだけ受け付ける
      if (!this.isHostAccount(this.guests[cid])) {
        return json({ error: 'ローカルファイルの曲は、ホスト本人が自分のプレイリストから追加したときだけ流せます' }, 403);
      }
      const pos = Number(body.pos);
      if (!PLAYLIST_URI_RE.test(String(body.contextUri || '')) || !Number.isInteger(pos) || pos < 0 || pos > 100000) {
        return json({ error: 'ローカルファイルの曲の情報が足りません。プレイリストから選び直してください' }, 400);
      }
      local = { local: true, pos, contextUri: String(body.contextUri) };
    }
    const who = this.claimName(user, cid);
    if (who.error) return json({ error: who.error, needName: true, removed: !!who.removed }, who.status);
    const ms = Number(durationMs);
    const item = {
      id: crypto.randomUUID(),
      uri: String(uri),
      trackId: isLocal ? null : String(uri).split(':')[2],
      name: String(name || uri).slice(0, 200),
      artists: String(artists || '').slice(0, 200),
      image: image ? safeImageUrl(image) : null,
      durationMs: Number.isFinite(ms) && ms > 0 && ms < 24 * 3600e3 ? Math.round(ms) : null,
      addedBy: who.name,
      clientId: cid,
      addedAt: this.now(),
      ...(local || {}),
    };
    this.pending.push(item);
    this.persist();
    this.onChange();
    // 何もキューに載っていない状態なら、すぐに投入されるようポーリングを前倒しする
    if (!this.queuedTrack) this.schedulePoll(300);
    return json({ ok: true, id: item.id, position: this.positionOf(item.id) });
  }

  /** 「次に再生」の何番目か(画面の番号と同じ。投入済みの1曲が1番目)。順番は公平になるよう後から変わることがある */
  positionOf(id) {
    const i = this.computePreview(this.pending.length + 2).findIndex((t) => t.id === id);
    return i >= 0 ? i + 1 : null;
  }

  /**
   * ホスト画面から、リクエスト待ちの曲を全部消す(前の会の残りを片付けるときなど)。
   * Spotifyに投入済み(送信中)の1曲はSpotify側に残るので、記録もそのままにする
   */
  hostClearRequests(body, level = 'host') {
    if (!this.canSeePrivate(level, String(body.clientId || ''))) return json({ error: 'ホストの端末からだけ操作できます' }, 403);
    const keep = (t) => (this.queuedTrack && this.queuedTrack.id === t.id) || this.sendingId === t.id;
    const before = this.pending.length;
    this.pending = this.pending.filter(keep);
    const removed = before - this.pending.length;
    if (removed) {
      this.log.log(`[queue] ホスト画面からリクエストを全部消しました(${removed}曲)`);
      this.persist();
      this.onChange();
    }
    return json({ ok: true, removed, kept: this.pending.length });
  }

  removeRequest(id, clientId) {
    const item = this.pending.find((t) => t.id === id);
    if (!item) return json({ error: 'not found' }, 404);
    if ((this.queuedTrack && this.queuedTrack.id === item.id) || this.sendingId === item.id) {
      return json({ error: 'この曲はすでにSpotifyのキューに送られたため取り消せません' }, 409);
    }
    if (item.clientId !== clientId) return json({ error: '自分が追加した曲だけ削除できます' }, 403);
    this.pending = this.pending.filter((t) => t.id !== item.id);
    this.persist();
    this.onChange();
    return json({ ok: true });
  }

  /** 自分のリクエスト内での順序入れ替え(他人の曲との相対位置には影響しない) */
  moveRequest(id, body) {
    const { clientId, dir } = body;
    const item = this.pending.find((t) => t.id === id);
    if (!item) return json({ error: 'not found' }, 404);
    if (item.clientId !== clientId) return json({ error: '自分が追加した曲だけ並べ替えできます' }, 403);
    const qt = this.queuedTrack;
    if ((qt && qt.id === item.id) || this.sendingId === item.id) {
      return json({ error: 'この曲はすでにSpotifyのキューに送られたため動かせません' }, 409);
    }
    const mine = this.pending
      .filter((t) => t.clientId === clientId && !(qt && qt.id === t.id))
      .sort((a, b) => a.addedAt - b.addedAt);
    const i = mine.findIndex((t) => t.id === item.id);
    const j = dir === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= mine.length) return json({ ok: true }); // 端なので変化なし
    const other = mine[j];
    // addedAtを入れ替えることで自分の中の順序だけが変わる
    [item.addedAt, other.addedAt] = [other.addedAt, item.addedAt];
    this.persist();
    this.onChange();
    return json({ ok: true });
  }

  // ---- ホスト操作 ----

  async hostPlaylists(query) {
    if (!this.tokens) return json({ error: 'ホストがまだSpotifyにログインしていません' }, 409);
    await this.warmUp();
    const offset = Math.max(0, Math.floor(Number(query.offset) || 0));
    const hostKey = { id: 'host:' + ((this.hostProfile && this.hostProfile.id) || '') };
    const result = await this.guestCached(hostKey, `hostlists:${offset}`, async () => {
      const r = await this.api(`/me/playlists?limit=50&offset=${offset}`, { priority: 'browse' });
      const own = ownPlaylistsOnly(r.items, this.hostProfile && this.hostProfile.id);
      return {
        playlists: own.map((p) => ({
          id: p.id,
          name: p.name,
          image: p.images && p.images.length ? p.images[p.images.length - 1].url : null,
          count: playlistTrackCount(p),
          owner: p.owner ? p.owner.display_name : null,
        })),
        hidden: (r.items || []).filter(Boolean).length - own.length,
        nextOffset: r.next ? offset + ((r.items || []).length || 50) : null,
      };
    });
    return json(result);
  }

  async setPlaylist(body) {
    if (!this.tokens) return json({ error: 'ホストがまだSpotifyにログインしていません' }, 409);
    const id = parsePlaylistId(body.playlist);
    if (!id) return json({ error: 'プレイリストのURLまたはIDを指定してください' }, 400);
    // 一覧から選んだ場合は名前と画像が既に分かっているので、メタ取得APIを呼ばずに済ませる
    const knownMeta = body.name ? { name: String(body.name), image: body.image || null } : null;
    await this.loadPlaylist(id, knownMeta);
    this.onChange();
    if (!this.queuedTrack) this.schedulePoll(300);
    return json({ ok: true, name: this.fallback.name, count: this.fallback.tracks.length });
  }

  /** スキップ・戻る・一時停止・再生。続けて押されても、前の操作(次の曲の投入まで)が終わってから順番に行う */
  control(fn) {
    const run = this.controlChain.then(async () => {
      while (this.pollBusy) await this.busyRun;
      return this.runExclusive(async () => {
        if (!this.tokens) return json({ error: 'ホストがまだSpotifyにログインしていません' }, 409);
        const now = this.now();
        this.controlLog = this.controlLog.filter((at) => now - at < CALL_WINDOW_MS);
        if (this.controlLog.length >= CONTROLS_PER_WINDOW) throw this.busyError(this.controlLog[0] + CALL_WINDOW_MS - now);
        this.controlLog.push(now);
        try {
          return await fn();
        } finally {
          // 失敗したときも、今の本当の状態をすぐ確かめて画面を合わせる
          this.pollAgain = false; // 操作の間に来た確認の依頼は、下の予定でまとめて行う
          this.schedulePoll(800);
        }
      });
    });
    this.controlChain = run.catch(() => {});
    return run;
  }

  skip() {
    return this.control(() => this.skipOne());
  }

  /** 「再生中」の欄のボタン(スキップは /api/skip) */
  async hostPlayer(body) {
    const actions = {
      pause: () => this.setPlaying(false),
      resume: () => this.setPlaying(true),
      back: () => this.goBack(),
    };
    const action = String(body.action || '');
    if (!Object.prototype.hasOwnProperty.call(actions, action)) return json({ error: '不明な操作です' }, 400);
    try {
      return await this.control(actions[action]);
    } catch (e) {
      if (e.status === 404 && /NO_ACTIVE_DEVICE|device/i.test(String(e.message))) {
        return json({ error: '音楽を流す端末が見つかりません。ホストのSpotifyアプリを開いて、そこで再生を始めてください' }, 409);
      }
      throw e;
    }
  }

  /** 今の曲の再生位置の見込み(最後に確かめた位置に、その後の時間を足す) */
  positionNow() {
    const p = this.playback;
    if (!p || !p.active) return 0;
    const pos = (p.progressMs || 0) + (p.isPlaying ? this.now() - (p.fetchedAt || this.now()) : 0);
    return p.track && p.track.durationMs ? Math.min(pos, p.track.durationMs) : pos;
  }

  /** ボタンを押した結果を、Spotifyへの確認を待たずに画面へ出す */
  showPlayback(patch) {
    const p = this.playback;
    if (!p || !p.active) return;
    this.playback = { ...p, progressMs: this.positionNow(), fetchedAt: this.now(), ...patch };
  }

  /** アプリから流した曲(履歴の記録)を「再生中」に出す */
  showItem(t) {
    this.showPlayback({
      isPlaying: true,
      progressMs: 0,
      track: {
        uri: t.uri,
        trackId: t.local ? null : String(t.uri).split(':')[2],
        name: t.name,
        artists: t.artists,
        image: t.image || null,
        imageLarge: t.imageLarge || t.image || null,
        durationMs: t.durationMs || null, // 分からなければ次の確認で入る
        ...(t.local ? { local: true } : {}),
      },
      addedBy: t.addedBy || null,
      owner: t.addedBy && t.clientId ? ownerKey(t.clientId) : null,
    });
  }

  async setPlaying(want) {
    const opts = { method: 'PUT' };
    const onLastDevice = '/me/player/play?device_id=' + encodeURIComponent(this.lastDeviceId || '');
    try {
      if (!want) {
        await this.api('/me/player/pause', opts);
      } else if (!this.playback.active && this.lastDeviceId) {
        await this.api(onLastDevice, opts);
      } else {
        try {
          await this.api('/me/player/play', opts);
        } catch (e) {
          // 止めてしばらくたつと「流している端末が無い」と言われることがある。最後に流していた端末を指定してやり直す
          if (e.status !== 404 || !this.lastDeviceId) throw e;
          await this.api(onLastDevice, opts);
        }
      }
    } catch (e) {
      // すでにその状態のとき(Spotifyアプリ側で先に止めた等)も403になる。確認し直して画面を合わせる
      if (e.status === 403 && !/premium/i.test(String(e.message))) return json({ ok: true });
      throw e;
    }
    this.playSettle = { want, until: this.now() + SKIP_SETTLE_MS };
    this.showPlayback({ isPlaying: want });
    this.onChange();
    return json({ ok: true });
  }

  /**
   * 「戻る」。曲の頭のほうで押したら1つ前の曲、途中で押したら今の曲の頭へ戻す。
   * 前の曲は、このアプリの再生の記録から選ぶ(Spotifyの「前へ」は、キューから流した曲を覚えていないため)
   */
  async goBack() {
    const h0 = this.history[0];
    const onH0 = !!h0 && (this.nowItemId === h0.id || sameUri(this.lastTrackUri, h0.uri));
    const prev = onH0 ? this.history[1] : h0;
    if (this.positionNow() > BACK_RESTART_MS || !prev) {
      await this.api('/me/player/seek?position_ms=0', { method: 'PUT' });
      this.seekSettle = { at: this.now(), until: this.now() + SKIP_SETTLE_MS };
      this.lastProgressMs = 0;
      this.showPlayback({ progressMs: 0 });
      this.onChange();
      return json({ ok: true, restarted: true });
    }
    try {
      if (prev.local) await this.playLocal(prev);
      else {
        await this.api('/me/player/play', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uris: [prev.uri] }),
        });
      }
    } catch (e) {
      if (!this.isTrackRejected(e, prev)) throw e;
      return json({ error: `前の曲「${prev.name}」は流せませんでした` }, 409);
    }
    // 今の曲はまだほとんど流れていない。リクエストなら、無くならないように待ちの列の先頭へ返す
    if (onH0) {
      this.history.shift();
      if (h0.source === 'request' && !this.pending.some((t) => t.id === h0.id)) {
        const { playedAt, source, ...t } = h0;
        this.pending.unshift(t);
        delete this.userLastPlayedAt[fairKey(t)]; // 順番もまだ使っていないことにする
      }
    }
    this.startedByControl(prev);
    this.lastPlayedBy = prev.source === 'request' ? fairKey(prev) : null;
    this.nowItemId = prev.id;
    this.localCheck = prev.local ? { id: prev.id, uri: prev.uri, name: prev.name, prevUri: null, at: this.now() } : null;
    this.persist();
    this.onChange();
    return json({ ok: true, name: prev.name });
  }

  /** ボタンで item が流れ始めた。Spotifyの返事に反映されるまでは、前の曲と言われても「想定外の曲」と判断しない */
  startedByControl(item) {
    const prev = this.skipSettle ? this.skipSettle.stale : [];
    this.skipSettle = {
      uri: item.uri,
      stale: [...prev, this.lastTrackUri].filter(Boolean).slice(-10),
      until: this.now() + SKIP_SETTLE_MS,
    };
    this.playSettle = null;
    this.seekSettle = null;
    this.lastTrackUri = item.uri;
    this.lastProgressMs = 0;
    this.enqueuedThisTrack = 0;
    this.showItem(item);
  }

  async skipOne() {
    this.playSettle = null;
    this.seekSettle = null;
    // スキップ前に、次の曲が未投入なら先に投入しておく(交通整理を維持するため)
    if (!this.queuedTrack) {
      const next = this.pickNext();
      if (next) await this.enqueueToSpotify(next);
    }
    const qt = this.queuedTrack;
    if (qt && qt.local) {
      // ローカルファイルの曲はキューに入っていないので、「次へ」ではなく直接切り替える
      await this.playNow(qt, this.lastTrackUri);
    } else {
      await this.api('/me/player/next', { method: 'POST' });
      if (qt) await this.afterSkipTo(qt);
    }
    return json({ ok: true });
  }

  /**
   * スキップで qt に進んだ。次の確認を待たずに、その次の曲もすぐSpotifyへ入れる
   * (待っていると、続けてスキップしたときに次の曲が無く、関係ない曲が流れてしまう)
   */
  async afterSkipTo(qt) {
    if (this.queuedTrack === qt) this.markQueuedAsPlayed();
    this.startedByControl(qt);
    this.onChange();
    const next = this.queuedTrack ? null : this.pickNext();
    if (!next) return;
    try {
      await this.enqueueToSpotify(next);
      this.onChange();
    } catch (e) {
      // スキップ自体はできている。次の曲は、この後の確認でもう一度入れる
      this.log.warn('[queue] スキップ直後の投入に失敗(あとでやり直します):', e.message);
    }
  }

  /** 診断用: プレイリスト関連APIの生の応答を確認する */
  async debugPlaylist(query) {
    if (!this.tokens) return json({ error: 'ホストがまだSpotifyにログインしていません' }, 409);
    const id = parsePlaylistId(query.id) || String(query.id || '');
    const results = {};
    for (const pathname of [
      `/playlists/${id}/items?limit=5&offset=0`,
      `/playlists/${id}/tracks?limit=5&offset=0`,
      `/playlists/${id}`,
      '/me/playlists?limit=5',
    ]) {
      try {
        const r = await this.api(pathname, { priority: 'browse' });
        const entries = extractPlaylistEntries(r);
        results[pathname] = {
          ok: true,
          topLevelKeys: Object.keys(r || {}),
          tracksFound: entries.length,
          localFiles: entries.filter((t) => t.local).length,
          sample: r,
        };
      } catch (e) {
        results[pathname] = { ok: false, error: String(e.message || e) };
      }
    }
    return json(results);
  }
}

module.exports = {
  JamRoom,
  APP_VERSION,
  ownerKey,
  publicItem,
  safeImageUrl,
  pickFrom,
  fairKey,
  normName,
  sameUri,
  trackInfo,
  extractTracks,
  extractPlaylistEntries,
  ownPlaylistsOnly,
  playlistTrackCount,
  parsePlaylistId,
  safeEqual,
  nextPlaylistOffset,
};
