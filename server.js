'use strict';

/**
 * PC版(自宅のPCなどでサーバーを動かす場合)。
 * 交通整理のロジックは core/room.js にあり、ここはHTTPとファイル保存の入れ物だけ。
 * クラウド版(Cloudflare Workers)は worker/index.js。
 */

// Node 18 では crypto がグローバルに無いので補う(共通ロジックが crypto.randomUUID を使う)
if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;

const path = require('path');
const fs = require('fs');
const express = require('express');
require('dotenv').config();
const { JamRoom } = require('./core/room.js');

const PORT = Number(process.env.PORT || 8888);
/** 再生中、画面を開いている人がいるときのポーリング間隔(いなければ3倍。曲の終わりの直後は必ず確かめる) */
const POLL_MS = Number(process.env.POLL_INTERVAL_MS || 10000);
const IDLE_POLL_MS = 30000;
/** 最後のアクセスからこの時間は「画面を開いている人がいる」とみなす */
const WATCH_GRACE_MS = Number(process.env.WATCH_GRACE_MS) || 60 * 1000;
/** 誰も使っておらずリクエストも無い状態がこれだけ続いたら、再生中でもポーリングを止める(次のアクセスで再開) */
const QUIET_STOP_MS = Number(process.env.QUIET_STOP_MS) || 20 * 60 * 1000;
let lastRequestAt = 0;

const DATA_DIR = process.env.JAM_DATA_DIR || path.join(__dirname, 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'tokens.json');
const GUESTS_FILE = path.join(DATA_DIR, 'guests.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
/** リクエスト・再生履歴・参加者なども含めた全部(再起動してもリクエストが消えないように) */
const ROOM_FILE = path.join(DATA_DIR, 'room.json');

// ---------------------------------------------------------------------------
// 保存(以前のバージョンと同じファイル形式なので、ログイン情報はそのまま引き継がれる)
// ---------------------------------------------------------------------------

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function persistToDisk(room) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(room.tokens, null, 2));
  fs.writeFileSync(GUESTS_FILE, JSON.stringify(room.guests, null, 2));
  const fb = room.fallback;
  const settings = fb ? { fallbackPlaylistId: fb.id, fallbackPointer: fb.pointer } : {};
  // Spotifyに止められている間に再起動しても、すぐ呼び直さないように残しておく
  if (room.rateLimitedUntil > Date.now()) settings.rateLimitedUntil = room.rateLimitedUntil;
  // 止められたときの記録(原因の確認用)
  if (room.lastRateLimit) settings.lastRateLimit = room.lastRateLimit;
  fs.writeFileSync(STATE_FILE, JSON.stringify(settings, null, 2));
  fs.writeFileSync(ROOM_FILE, JSON.stringify(room.snapshot()));
}

// ---------------------------------------------------------------------------
// SSE(状態のライブ配信)
// ---------------------------------------------------------------------------

const sseClients = new Set();

function broadcast() {
  if (!sseClients.size) return;
  const data = `data: ${JSON.stringify(room.stateJson())}\n\n`;
  for (const res of sseClients) res.write(data);
}

const room = new JamRoom({
  clientId: process.env.SPOTIFY_CLIENT_ID,
  clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
  fixedRedirectUri: process.env.SPOTIFY_REDIRECT_URI,
  accessCode: process.env.ACCESS_CODE,
  hostCode: process.env.HOST_CODE,
  accountsBase: process.env.SPOTIFY_ACCOUNTS_BASE, // テスト用(通常は未設定)
  apiBase: process.env.SPOTIFY_API_BASE, // テスト用(通常は未設定)
  onChange: broadcast,
  onPersist: () => persistToDisk(room),
  schedulePoll: (ms) => setTimeout(() => room.pollTick(), ms),
});

{
  const saved = readJson(ROOM_FILE);
  const tokens = readJson(TOKEN_FILE);
  const guests = readJson(GUESTS_FILE) || {};
  // ログイン情報は以前からのファイル(tokens.json / guests.json)を正とする
  room.restore(saved ? { ...saved, tokens, guests } : { tokens, guests, settings: readJson(STATE_FILE) || {} });
}

// ---------------------------------------------------------------------------
// HTTP サーバー
// ---------------------------------------------------------------------------

const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function originOf(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

function accessCodeOf(req) {
  return req.get('x-access-code') || req.query.code || '';
}

function hostCodeOf(req) {
  return req.get('x-host-code') || req.query.hostCode || '';
}

app.get('/api/events', (req, res) => {
  lastRequestAt = Date.now();
  ensurePolling();
  if (!room.checkAccess(accessCodeOf(req), hostCodeOf(req))) {
    return res.status(401).json({ error: '合言葉が違います', needCode: true });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`data: ${JSON.stringify(room.stateJson())}\n\n`);
  sseClients.add(res);
  const cid = req.query.clientId ? String(req.query.clientId).slice(0, 100) : null;
  room.streamOpened(cid);
  req.on('close', () => {
    sseClients.delete(res);
    room.streamClosed(cid);
  });
});

// ホスト画面(同じ画面のホスト用の表示)
app.get(['/host', '/host/'], (req, res) => res.redirect('/#host'));

app.all(['/login', '/callback', '/api/*'], async (req, res) => {
  lastRequestAt = Date.now();
  const r = await room.handle({
    method: req.method,
    path: req.path,
    query: req.query,
    body: req.body,
    origin: originOf(req),
    code: accessCodeOf(req),
    hostCode: hostCodeOf(req),
  });
  ensurePolling();
  if (r.redirect) return res.redirect(r.status || 302, r.redirect);
  if (r.html !== undefined) return res.status(r.status).type('html').send(r.html);
  return res.status(r.status).json(r.json);
});

// ---------------------------------------------------------------------------
// 再生監視ループ(クラウド版のアラームと同じ考え方で間隔を決める)
// ---------------------------------------------------------------------------

let pollTimer = null;
function schedulePolling(ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollLoop, ms);
}
function ensurePolling() {
  if (!pollTimer && room.tokens) schedulePolling(300);
}
async function pollLoop() {
  pollTimer = null;
  try {
    await room.pollTick();
  } catch (e) {
    console.error('[poll] 失敗:', e && e.message);
  }
  if (!room.tokens) return; // ホスト未ログイン(ログインで再開)
  // Spotifyに止められている間は呼ばずに、解けるまで待つ
  const blocked = room.rateLimitRemainingMs();
  if (blocked > 0) return schedulePolling(blocked + 2000);
  const now = Date.now();
  const watched = sseClients.size > 0 || now - lastRequestAt < WATCH_GRACE_MS;
  if (!watched && !room.hasWork && now - lastRequestAt > QUIET_STOP_MS) {
    console.log('[poll] しばらく誰も使っていないためポーリングを停止(次のアクセスで再開)');
    return;
  }
  schedulePolling(room.isPlaying ? room.nextPollDelay(POLL_MS, watched) : IDLE_POLL_MS);
}

// ---------------------------------------------------------------------------

if (require.main === module) {
  lastRequestAt = Date.now(); // 起動直後は少し見張る
  schedulePolling(300);
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Jam Queue Manager: http://127.0.0.1:${PORT}`);
    console.log(`スマホからは http://<このPCのLAN IP>:${PORT} でアクセスしてください`);
  });
}

module.exports = { app, room };
