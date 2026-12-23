// api.js — Spotify Web API 呼び出しの共通処理
//
// エラー時の動き:
//   401 … アクセストークンを更新して1回だけ再試行
//   429 … 応答本文の error.reason で2種類を区別する
//          "QUOTA_EXCEEDED" … クォータ(利用量の上限)超過。自動では再試行しない
//          reason なし      … レート制限(短時間の送りすぎ)。Retry-After 秒待って
//                              最大5回まで再試行
//   その他 … ApiError を投げる(5xx を自動再試行しないのは、POST で二重追加を防ぐため)
//
// 呼び出しは常に1件ずつ順番に行い(並列にしない)、短時間に集中させない。

import { getAccessToken, refreshAccessToken } from './auth.js';

const BASE = 'https://api.spotify.com/v1';
const MAX_RATE_LIMIT_RETRIES = 5;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

// クォータ超過。retryAfter は再開できるまでの秒数(ヘッダが無ければ null)
export class QuotaError extends Error {
  constructor(retryAfter) {
    super(retryAfter != null
      ? `Spotify API の利用上限(クォータ)に達しました。約${formatSeconds(retryAfter)}後に再実行してください。`
      : 'Spotify API の利用上限(クォータ)に達しました。しばらく時間をおいて再実行してください。');
    this.name = 'QuotaError';
    this.retryAfter = retryAfter;
  }
}

function formatSeconds(s) {
  if (s < 60) return `${s}秒`;
  if (s < 3600) return `${Math.ceil(s / 60)}分`;
  return `${Math.ceil(s / 3600)}時間`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry-After ヘッダ(秒)。無い・数値でない場合は null
function readRetryAfter(res) {
  const v = Number(res.headers.get('Retry-After'));
  return Number.isFinite(v) && v >= 0 ? v : null;
}

// レート制限で待つときに画面へ知らせるためのフック(main.js が設定)
let onWait = null;
export function setWaitListener(fn) { onWait = fn; }

// path は "/me" のような相対パス、または next に入っている完全な URL
export async function apiFetch(path, { method = 'GET', body } = {}) {
  const url = path.startsWith('http') ? path : BASE + path;
  // アクセストークンを付けて送るのは Spotify Web API だけ。応答の next などに
  // 想定外のURLが入っていても、他のホストへトークンを送らない。
  if (!url.startsWith(BASE + '/')) throw new ApiError(0, `想定外の送信先のため中止しました: ${new URL(url).host}`);
  let authRetried = false;
  let rateRetries = 0;

  for (;;) {
    const token = await getAccessToken();
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (res.status === 401 && !authRetried) {
      authRetried = true;
      await refreshAccessToken(token); // このトークンが無効だったと伝えて更新
      continue;
    }

    if (res.status === 429) {
      const retryAfter = readRetryAfter(res);
      const data = await res.json().catch(() => ({}));
      if (data?.error?.reason === 'QUOTA_EXCEEDED') throw new QuotaError(retryAfter);
      if (rateRetries >= MAX_RATE_LIMIT_RETRIES) {
        throw new ApiError(429, 'Spotify API のレート制限が続いています。少し時間をおいて再実行してください。');
      }
      rateRetries++;
      const wait = retryAfter ?? 1;
      if (onWait) onWait(wait, rateRetries);
      await sleep(wait * 1000);
      continue; // 429 は「処理されなかった」応答なので、POST でも再送して安全
    }

    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        const data = await res.json();
        if (data?.error?.message) message = `${data.error.message} (HTTP ${res.status})`;
      } catch { /* 本文なし */ }
      throw new ApiError(res.status, message);
    }

    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
}

// ページング: page.next が null になるまで辿り、items を全部つなげて返す。
// pick はページ本体の取り出し方(例: 検索結果なら r => r.artists)
export async function getAllPages(firstPath, { pick = (r) => r, onPage } = {}) {
  const items = [];
  let url = firstPath;
  while (url) {
    const page = pick(await apiFetch(url));
    items.push(...(page.items || []));
    if (onPage) onPage(items.length, page.total ?? items.length);
    url = page.next;
  }
  return items;
}

// 配列を size 件ずつに分ける(API の1回あたり件数上限に合わせるため)
export function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
