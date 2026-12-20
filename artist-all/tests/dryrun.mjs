// dryrun.mjs — 実データでの試運転(読み取りのみ。プレイリストは作らない)
//
// アプリ本体の collect.js / rules.js をそのまま Node で動かし、指定アーティストの
// 集計結果(画面の「結果を確認」と同じ内容)をテキストで出力する。
// ブラウザ専用の localStorage は簡易の代替を用意し、アクセストークンを入れておく。
//
// トークン: 環境変数 SPOTIFY_TOKEN があればそれを使う。無ければ Client Credentials
// フロー(アプリ自身としての認証。ユーザーデータには触れない)で取得する。後者は
// Authorization: Basic ヘッダを自動で付けるプロキシ経由の環境を前提にしている。
//
// アプリ用トークンにはユーザーの国が無いので、market=from_token を market=JP に
// 置き換えて送る(実アプリではユーザーのアカウントの国が使われる)。
//
// 使い方: node artist-all/tests/dryrun.mjs <アーティストID> [出力ファイル]

import { writeFileSync } from 'node:fs';

const artistId = process.argv[2];
const outFile = process.argv[3];
if (!artistId) { console.error('usage: node dryrun.mjs <artistId> [outFile]'); process.exit(2); }

async function getToken() {
  if (process.env.SPOTIFY_TOKEN) return process.env.SPOTIFY_TOKEN;
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic placeholder' },
    body: 'grant_type=client_credentials',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`token error ${res.status} ${data.error || ''}`);
  return data.access_token; // 値は表示しない
}

// localStorage の簡易代替(auth.js が読む)
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
store.set('aa_access_token', await getToken());
store.set('aa_expires_at', String(Date.now() + 50 * 60 * 1000));

// 通信の差し替え: market の置き換えと、リクエスト数の記録
const realFetch = globalThis.fetch;
let requestCount = 0;
globalThis.fetch = (url, opts) => {
  requestCount++;
  return realFetch(String(url).replace('market=from_token', 'market=JP'), opts);
};

const { fetchAllAlbums, fetchAlbumTracks, enrichWithTrackDetails } = await import('../js/collect.js');
const { buildPlan } = await import('../js/rules.js');
const { apiFetch } = await import('../js/api.js');

const artist = await apiFetch(`/artists/${artistId}`);
const albums = await fetchAllAlbums(artistId);
const entries = await fetchAlbumTracks(albums);
await enrichWithTrackDetails(entries.filter((e) => e.artistIds.includes(artistId)));
const plan = buildPlan(entries, artistId);
const s = plan.stats;

const GROUP = { album: 'アルバム', single: 'シングル', compilation: 'コンピ', appears_on: '参加作品' };
const fmt = (ms) => `${Math.floor(ms / 60000)}:${String(Math.round(ms / 1000) % 60).padStart(2, '0')}`;
const line = (e) => `${e.name}${e.artistNames.length > 1 ? ' / ' + e.artistNames.filter((n) => n !== artist.name).join(', ') : ''}  〔${e.album.name} · ${e.album.releaseDate} · ${GROUP[e.album.albumGroup] || e.album.albumType} · ${fmt(e.durationMs)}${e.isrc ? ' · ' + e.isrc : ' · ISRCなし'}〕`;

const out = [];
out.push(`# ${artist.name} の試運転結果(market=JP, 読み取りのみ)`);
out.push('');
out.push('## まとめ');
out.push(`取得した作品数: ${albums.length}`);
const byGroup = {};
for (const a of albums) byGroup[a.album_group] = (byGroup[a.album_group] || 0) + 1;
out.push(`  内訳: ${Object.entries(byGroup).map(([k, v]) => `${GROUP[k] || k} ${v}`).join(' / ')}`);
out.push(`収録トラック数(全作品の合計): ${s.totalEntries}`);
out.push(`うち本人が参加している曲: ${s.ownEntries}(他アーティストの曲として除外: ${s.otherArtistCount})`);
out.push(`ISRC 取得率: ${Math.round(s.isrcCoverage * 1000) / 10}%`);
out.push(`ISRC で統合した数: ${s.isrcMergedCount}`);
out.push(`曲名＋長さで統合した数(ISRC なし): ${s.nameMergedCount}`);
out.push(`ライブとして除外: ${s.liveExcluded}`);
out.push(`再生不可で除外: ${s.unplayableGroups}(${s.unplayableEntries} 盤)`);
out.push(`重複候補: ${s.dupCandidateGroups} 組(初期状態では全部残す)`);
out.push(`再生可否が不明: ${s.playableUnknown}`);
out.push(`プレイリストに入れる曲数: ${s.finalCount}`);
out.push(`API リクエスト数: ${requestCount}(トークン取得を含む)`);
out.push('');
out.push('## 重複候補');
for (const c of plan.dupGroups) { out.push('- 組'); for (const g of c) out.push(`  - ${line(g.rep)}`); }
out.push('');
out.push('## ライブとして除外');
for (const l of plan.live) out.push(`- ${line(l.entry)}  ← ${l.where}に「${l.matched}」`);
out.push('');
out.push('## 再生不可で除外');
for (const g of plan.unplayable) out.push(`- ${line(g.rep)}`);
out.push('');
out.push('## ISRC で統合(残した盤 ← 統合した盤)');
for (const m of plan.isrcMerged) out.push(`- ${m.kept.name}: ${m.kept.album.name} ← ${m.dropped.map((d) => d.album.name).join(' / ')}`);
out.push('');
out.push('## 曲名＋長さで統合');
for (const m of plan.nameMerged) out.push(`- ${line(m.entry)} → ${m.into.album.name}`);
out.push('');
out.push('## プレイリストに入れる曲(この順で追加)');
plan.finalGroups.forEach((g, i) => out.push(`${i + 1}. ${line(g.rep)}`));

const text = out.join('\n');
if (outFile) writeFileSync(outFile, text);
console.log(out.slice(0, 18).join('\n'));
