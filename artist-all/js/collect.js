// collect.js — Spotify からのデータ収集と、プレイリストへの書き込み
//
// 収集の流れ(ルール2〜3・6・9 に必要な情報を集める):
//   1. GET /artists/{id}/albums  … 作品一覧(limit 最大10。next が null になるまで)
//   2. GET /albums?ids=          … 収録曲(20作品ずつ。tracks.next がある作品だけ続きを取得)
//   3. GET /tracks?ids=          … ISRC(external_ids.isrc)と is_playable(50曲ずつ)
// 3 は対象アーティストが参加している曲だけに絞って呼ぶ(クォータは1曲1単位で消費されるため)。

import { apiFetch, getAllPages, chunk, ApiError } from './api.js';

const ALBUMS_PER_REQUEST = 20; // GET /albums の ids 上限
const TRACKS_PER_REQUEST = 50; // GET /tracks はページ間で上限の記載が食い違うため安全側の50
const ITEMS_PER_WRITE = 100;   // POST /playlists/{id}/items の1回あたり上限

// market パラメータ:
// "from_token" は「アクセストークンのユーザーの国」を意味する指定。これを付けると
// トラックの再生可否(is_playable)がその国基準で返る。ユーザートークンの国設定は
// market より優先されるので、国コードを直接書く必要はない。
// 万一 400 で拒否された場合は market なしに切り替える(この場合 is_playable が
// 返らないことがあり、画面に「再生可否不明」として件数を出す)。
let marketMode = 'from_token';
function withMarket(path) {
  if (marketMode !== 'from_token') return path;
  return path + (path.includes('?') ? '&' : '?') + 'market=from_token';
}
async function fetchWithMarket(path) {
  try {
    return await apiFetch(withMarket(path));
  } catch (e) {
    if (e instanceof ApiError && e.status === 400 && marketMode === 'from_token') {
      marketMode = 'none';
      return apiFetch(path);
    }
    throw e;
  }
}
export function marketUsed() { return marketMode; }

export const getMe = () => apiFetch('/me');

// ---- ルール1: アーティスト検索と候補のプレビュー ----

// 検索結果は最大10件(Search の limit 上限)。
// フォロワー数・人気度は 2026年2月に API から削除されたため取得できない。
export async function searchArtists(query) {
  const q = encodeURIComponent(query);
  const res = await apiFetch(`/search?q=${q}&type=artist&limit=10`);
  return (res?.artists?.items || []).filter(Boolean);
}

// 候補の見分け用に、本人名義の作品を数件だけ取る(タップされたときだけ呼ぶ)
export async function previewAlbums(artistId) {
  const res = await apiFetch(`/artists/${artistId}/albums?include_groups=album,single&limit=4`);
  return (res?.items || []).filter(Boolean);
}

// ---- ルール2: 作品一覧(全ページ) ----

export async function fetchAllAlbums(artistId, onProgress) {
  marketMode = 'from_token'; // 収集のたびに market 指定から試し直す
  const first = `/artists/${artistId}/albums?include_groups=album,single,compilation,appears_on&limit=10`;
  const seen = new Map(); // album.id → 作品(ページ境界で同じ作品が重複して返っても1件に)
  let page = await fetchWithMarket(first);
  for (;;) {
    for (const a of page?.items || []) {
      if (a && a.id && !seen.has(a.id)) seen.set(a.id, a);
    }
    if (onProgress) onProgress(seen.size, page?.total ?? seen.size);
    if (!page?.next) break;
    page = await apiFetch(page.next); // next の URL には market を含む元のクエリが引き継がれている
  }
  return [...seen.values()];
}

// ---- 収録曲(GET /albums?ids=) ----
// 戻り値: entry の配列(rules.js 冒頭のコメント参照)
export async function fetchAlbumTracks(albums, onProgress) {
  // 作品一覧の album_group(対象アーティストとの関係)は GET /albums の応答には無いので、
  // 作品一覧側の値を ID で引けるようにしておく
  const groupOf = new Map(albums.map((a) => [a.id, a.album_group]));
  const entries = [];
  let done = 0;

  for (const ids of chunk(albums.map((a) => a.id), ALBUMS_PER_REQUEST)) {
    const res = await fetchWithMarket(`/albums?ids=${ids.join(',')}`);
    for (const album of res?.albums || []) {
      if (!album) continue; // 取得できなかった作品は null で返る
      const meta = {
        id: album.id,
        name: album.name,
        albumType: album.album_type,
        albumGroup: groupOf.get(album.id) || album.album_type,
        releaseDate: album.release_date,
        releaseDatePrecision: album.release_date_precision,
        image: smallestImage(album.images),
        url: album.external_urls?.spotify,
      };
      // 1回目の応答に入っている曲 + tracks.next があれば続きのページ
      const tracks = [...(album.tracks?.items || [])];
      let next = album.tracks?.next;
      while (next) {
        const page = await apiFetch(next);
        tracks.push(...(page?.items || []));
        next = page?.next;
      }
      for (const t of tracks) {
        if (!t || t.is_local || !t.id) continue;
        entries.push(toEntry(t, meta));
      }
    }
    done += ids.length;
    if (onProgress) onProgress(done, albums.length);
  }
  return entries;
}

function toEntry(t, album) {
  return {
    key: `${album.id}:${t.disc_number}:${t.track_number}:${t.id}`,
    id: t.id,
    uri: t.uri,
    name: t.name,
    durationMs: t.duration_ms,
    discNumber: t.disc_number,
    trackNumber: t.track_number,
    artistIds: (t.artists || []).map((a) => a.id),
    artistNames: (t.artists || []).map((a) => a.name),
    isrc: null,                 // GET /tracks で埋める
    isPlayable: t.is_playable,  // GET /tracks の値で上書きする
    url: t.external_urls?.spotify,
    album,
  };
}

function smallestImage(images) {
  if (!images || !images.length) return '';
  return [...images].sort((a, b) => (a.width || 0) - (b.width || 0))[0].url;
}

// ---- ISRC と再生可否(GET /tracks?ids=) ----
// 応答の tracks[] は「要求した ids と同じ順番」で返る(取得できない曲は null)。
// 再生できない曲が同じ録音の別トラックに差し替えられる(Track Relinking)と、返る
// track.id は要求した ID と変わる。元の ID を示す linked_from は API から削除済み
// なので、ID ではなく「順番」で対応付ける。
export async function enrichWithTrackDetails(entries, onProgress) {
  const ids = [...new Set(entries.map((e) => e.id))];
  const detail = new Map(); // 要求した ID → 返ってきた Track
  let done = 0;
  for (const part of chunk(ids, TRACKS_PER_REQUEST)) {
    const res = await fetchWithMarket(`/tracks?ids=${part.join(',')}`);
    const tracks = res?.tracks || [];
    part.forEach((id, i) => { if (tracks[i]) detail.set(id, tracks[i]); });
    done += part.length;
    if (onProgress) onProgress(done, ids.length);
  }
  for (const e of entries) {
    const t = detail.get(e.id);
    if (!t) continue;
    e.isrc = t.external_ids?.isrc || null;
    if (t.is_playable !== undefined) e.isPlayable = t.is_playable;
    if (t.uri) e.uri = t.uri; // 差し替え後(再生可能な方)の URI を追加に使う
    if (Array.isArray(t.artists) && t.artists.length) {
      e.artistIds = t.artists.map((a) => a.id);
      e.artistNames = t.artists.map((a) => a.name);
    }
  }
  return entries;
}

// ---- プレイリスト ----

// 新規作成。public は省略すると true(公開)になるので false を明示する。
export function createPlaylist(name, description) {
  return apiFetch('/me/playlists', { method: 'POST', body: { name, public: false, description } });
}

// 末尾に追加(100件ずつ、順番に)。途中で失敗したら、そこまでの件数を付けて投げ直す。
export async function addItems(playlistId, uris, onProgress) {
  let added = 0;
  for (const part of chunk(uris, ITEMS_PER_WRITE)) {
    try {
      await apiFetch(`/playlists/${playlistId}/items`, { method: 'POST', body: { uris: part } });
    } catch (e) {
      e.addedBeforeFailure = added;
      throw e;
    }
    added += part.length;
    if (onProgress) onProgress(added, uris.length);
  }
  return added;
}

// 自分が所有するプレイリストの一覧(追加モードの選択肢)。
// 共同編集プレイリストの一覧取得には別スコープが要るため、対象は自分の所有分だけにする。
export async function fetchMyPlaylists(meId) {
  const all = await getAllPages('/me/playlists?limit=50');
  return all.filter((p) => p && p.owner?.id === meId);
}

// 既存プレイリストに入っている曲の URI と ISRC の集合
export async function fetchPlaylistContents(playlistId, onProgress) {
  const uris = new Set();
  const isrcs = new Set();
  const items = await getAllPages(`/playlists/${playlistId}/items?limit=100`, { onPage: onProgress });
  for (const it of items) {
    // 2026年2月に track → item へ改名。旧名で返る場合にも対応しておく
    const track = it?.item ?? it?.track;
    if (!track || it.is_local || track.is_local || track.type !== 'track') continue;
    if (track.uri) uris.add(track.uri);
    const isrc = track.external_ids?.isrc;
    if (isrc) isrcs.add(isrc.trim().toUpperCase());
  }
  return { uris, isrcs, total: items.length };
}
