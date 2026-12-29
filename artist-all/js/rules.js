// rules.js — 収録ルール(3〜10)を適用する純粋関数群
//
// このファイルは DOM にも通信にも触れません。入力(曲の出現リスト)から
// 出力(プレイリストに入れる曲と、除外・統合の内訳)を決定的に計算するだけです。
// そのため Node の組み込みテストランナー(node --test)で単体テストできます。
//
// 用語:
//   entry(出現)  … 「ある作品のある位置に収録されている1トラック」。同じ録音が
//                   アルバムとシングルに入っていれば entry は2つになる。
//   group(グループ) … 同じ録音とみなした entry の集まり。代表(rep)1件だけを
//                   プレイリストに入れる。
//
// entry の形(collect.js が組み立てる):
// {
//   key: string,            // 出現ごとに一意なキー(作品ID:ディスク:トラック:曲ID)
//   id: string, uri: string, name: string, durationMs: number,
//   discNumber: number, trackNumber: number,
//   artistIds: string[], artistNames: string[],
//   isrc: string|null,      // GET /tracks で取得。無ければ null
//   isPlayable: boolean|undefined, // GET /tracks の is_playable。返らなければ undefined
//   album: { id, name, albumType, albumGroup, releaseDate, releaseDatePrecision }
// }

// 曲名+長さで同一とみなす許容差(ルール7・8)。±2秒。
export const DURATION_TOLERANCE_MS = 2000;

// ---------------------------------------------------------------------------
// ルール4: ライブ版の判定
// ---------------------------------------------------------------------------
// 「live」は単語として含む場合だけ一致させる(\b は単語境界)。
//   一致する例: "Live at 日本武道館" "Live from Tokyo" "(Live)" "- LIVE" "Live Ver."
//   一致しない例: "Alive" "Lively" "Deliver" "Olive"
// 日本語は「ライブ」「ライヴ」を部分一致で判定する。
// 判定は NFKC 正規化後に行う(全角の「ＬＩＶＥ」も半角 "LIVE" として扱うため)。
// "Live Forever" のようなスタジオ曲も一致しうるので、除外一覧を画面に出し、
// 利用者が「含める」を選べるようにしている(main.js)。
const LIVE_PATTERNS = [
  /\blive\b/i,
  /\blive(?=[\d_])/i, // "LIVE2023" "LIVE_2020" のように数字や _ が直後に続く表記(\b では区切れないため)
  /ライブ|ライヴ/,
];

// 一致した場合は { where: '曲名' | 'アルバム名', matched: 一致した文字列 } を返す。
export function detectLive(entry) {
  const targets = [
    ['曲名', entry.name],
    ['アルバム名', entry.album?.name],
  ];
  for (const [where, text] of targets) {
    if (!text) continue;
    const s = text.normalize('NFKC');
    for (const re of LIVE_PATTERNS) {
      const m = s.match(re);
      if (m) return { where, matched: m[0] };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// ルール8の除外語: remix / remaster / edit / inst / ver.
// ---------------------------------------------------------------------------
// 指定された英語の語に加え、同じ意味の日本語表記(リミックス等)も対象にする。
// \bedit\b は "Radio Edit" に一致し "Edition" には一致しない。
// \binst(rumental)?\b は "Inst." "Instrumental" に一致し "Instinct" には一致しない。
// \bver\b は "Ver." "ver" に、\bver(?=\d) は "Ver2" に一致する。"Version" は version で拾う。
const VERSION_RE = /remix|remaster|\bedit\b|\binst(?:rumental)?\b|\bver\b|\bver(?=\d)|version|リミックス|リマスター|インスト|バージョン|ヴァージョン/i;

export function hasVersionWord(name) {
  return VERSION_RE.test((name || '').normalize('NFKC'));
}

// ---------------------------------------------------------------------------
// 曲名の正規化(ルール7・8の「曲名が同じ」判定に使う)
// ---------------------------------------------------------------------------
// 1. NFKC: 全角英数・全角括弧を半角に、半角カナを全角に揃える
// 2. 小文字化
// 3. 括弧で囲まれた客演表記 "(feat. X)" "[ft. X]" を除去
//    (片方の盤にだけ客演表記が付く表記ゆれを吸収するため)
// 4. 文字(\p{L})・数字(\p{N})・結合文字(\p{M}: 濁点やタイ語の母音記号など)以外を除去
//    → 空白・記号・括弧・波ダッシュ「〜」・各種ダッシュの違いを無視する
// 括弧の中身(remix 等の語)は残すので、"曲 (Remix)" と "曲" は別名のまま。
// 記号だけの曲名("!" と "?" など)は 4 で空になり別曲どうしが一致してしまうため、
// その場合は NFKC+小文字化しただけの表記を返す。
export function normalizeTitle(name) {
  const base = (name || '').normalize('NFKC').toLowerCase();
  const stripped = base
    .replace(/[([](?:feat\.?|ft\.?|featuring)\s[^)\]]*[)\]]/gu, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '');
  return stripped || base.trim();
}

// ---------------------------------------------------------------------------
// 代表を選ぶ優先順位(ルール6)
// ---------------------------------------------------------------------------
// 対象アーティスト本人の作品: album(0) > single(1) > compilation(2)
// 他アーティスト作品への参加(appears_on): その作品の種類で album(3) > single(4) > compilation(5)
// album_group は GET /artists/{id}/albums が返す「対象アーティストとその作品の関係」。
// 欠けていたら album_type で代用する。
const TYPE_RANK = { album: 0, single: 1, compilation: 2 };

export function albumRank(album) {
  const group = album?.albumGroup || album?.albumType;
  const typeRank = TYPE_RANK[album?.albumType] ?? 2;
  if (group === 'appears_on') return 3 + typeRank;
  return TYPE_RANK[group] ?? typeRank;
}

// release_date は精度により "2020" / "2020-05" / "2020-05-01" の3形式がある。
// 文字列比較で正しく並ぶよう "YYYY-MM-DD" に揃える(不明な月日は 00)。
export function normalizeDate(date) {
  const [y = '0000', m = '00', d = '00'] = (date || '').split('-');
  return `${y.padStart(4, '0')}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

// 代表選びの比較関数(小さい方が優先)。
//   1. 再生可能なもの(is_playable が false でないもの)を優先
//      → 同じ録音の盤が1つでも再生可能なら、その盤を残す(ルール9との両立)
//   2. 作品の優先順位(albumRank)
//   3. リリース日が古い方
//   4. 作品ID・ディスク番号・トラック番号(結果を毎回同じにするための最終手段)
export function compareForRepresentative(a, b) {
  const pa = a.isPlayable === false ? 1 : 0;
  const pb = b.isPlayable === false ? 1 : 0;
  if (pa !== pb) return pa - pb;
  const ra = albumRank(a.album);
  const rb = albumRank(b.album);
  if (ra !== rb) return ra - rb;
  const da = normalizeDate(a.album?.releaseDate);
  const db = normalizeDate(b.album?.releaseDate);
  if (da !== db) return da < db ? -1 : 1;
  return compareStr(a.album?.id, b.album?.id)
    || (a.discNumber - b.discNumber)
    || (a.trackNumber - b.trackNumber)
    || compareStr(a.key, b.key);
}

// 並び順(ルール10): リリース日 → 同じ日の作品は作品IDでまとめる → ディスク番号 → トラック番号
export function compareForPlaylistOrder(a, b) {
  const da = normalizeDate(a.album?.releaseDate);
  const db = normalizeDate(b.album?.releaseDate);
  if (da !== db) return da < db ? -1 : 1;
  return compareStr(a.album?.id, b.album?.id)
    || (a.discNumber - b.discNumber)
    || (a.trackNumber - b.trackNumber)
    || compareStr(a.key, b.key);
}

function compareStr(x, y) {
  x = x || ''; y = y || '';
  return x < y ? -1 : x > y ? 1 : 0;
}

// グループを作る。代表(rep)は members を優先順位で並べた先頭。
function makeGroup(members) {
  const g = { members: [...members], rep: null, isrcs: new Set(), uris: new Set() };
  refreshGroup(g);
  return g;
}

function refreshGroup(g) {
  g.members.sort(compareForRepresentative);
  g.rep = g.members[0];
  g.isrcs = new Set(g.members.map((m) => m.isrc).filter(Boolean));
  g.uris = new Set(g.members.map((m) => m.uri).filter(Boolean));
}

// ---------------------------------------------------------------------------
// 本体: 収録ルールを順に適用して計画を作る
// ---------------------------------------------------------------------------
// options:
//   liveIncluded: Set<entry.key>  … ライブ判定されたが利用者が「含める」にした出現
//   dupExcluded:  Set<entry.key>  … 重複候補で利用者がチェックを外したグループの全メンバーの key
//                                   (代表だけで覚えると、ライブ判定の取り消しなどで代表が
//                                    入れ替わったときに、外したはずの曲が復活してしまうため)
// 利用者がチェックを変えるたびに、同じ entries でこの関数を呼び直す(計算は軽い)。
export function buildPlan(entries, targetArtistId, options = {}) {
  const liveIncluded = options.liveIncluded || new Set();
  const dupExcluded = options.dupExcluded || new Set();

  // --- ルール3: artists[] に対象アーティストのIDを含む曲だけ残す ---
  const own = [];
  const otherArtist = [];
  for (const e of entries) {
    (e.artistIds.includes(targetArtistId) ? own : otherArtist).push(e);
  }

  // --- ルール4: ライブ版を除外(利用者が「含める」にしたものは残す) ---
  const live = [];        // { entry, where, matched, included }
  const studio = [];
  for (const e of own) {
    const hit = detectLive(e);
    if (hit) {
      const included = liveIncluded.has(e.key);
      live.push({ entry: e, ...hit, included });
      if (included) studio.push(e);
    } else {
      studio.push(e);
    }
  }

  // --- ルール6: ISRC で同一録音をまとめる ---
  const byIsrc = new Map();
  const noIsrc = [];
  for (const e of studio) {
    const isrc = (e.isrc || '').trim().toUpperCase();
    if (!isrc) { noIsrc.push(e); continue; }
    if (!byIsrc.has(isrc)) byIsrc.set(isrc, []);
    byIsrc.get(isrc).push(e);
  }
  const groups = [...byIsrc.values()].map(makeGroup);
  const isrcMerged = groups
    .filter((g) => g.members.length > 1)
    .map((g) => ({ kept: g.rep, dropped: g.members.slice(1) }));

  // --- ルール7: ISRC が無い曲に限り、曲名(正規化)+長さ±2秒で統合 ---
  // 長さはグループの「全員」と±2秒以内であることを条件にする(代表とだけ比べると、
  // 統合を重ねるうちに差が積み上がり ±2秒を超える組がまとまってしまうため)。
  // 一致する既存グループが複数あれば、長さの差(最大値)が最小のもの → 代表の優先順位が高いもの を選ぶ。
  // 一致が無ければ、その曲だけで新しいグループを作る(後続の ISRC 無し曲の統合先になりうる)。
  const nameMerged = [];  // { into: グループ代表(統合時点), entry }
  noIsrc.sort(compareForRepresentative);
  for (const e of noIsrc) {
    const title = normalizeTitle(e.name);
    let best = null;
    let bestDiff = Infinity;
    for (const g of groups) {
      if (normalizeTitle(g.rep.name) !== title) continue;
      const diff = Math.max(...g.members.map((m) => Math.abs(m.durationMs - e.durationMs)));
      if (diff > DURATION_TOLERANCE_MS) continue;
      if (diff < bestDiff || (diff === bestDiff && compareForRepresentative(g.rep, best.rep) < 0)) {
        best = g; bestDiff = diff;
      }
    }
    if (best) {
      nameMerged.push({ into: best.rep, entry: e });
      best.members.push(e);
      refreshGroup(best); // ISRC 無しの盤の方が優先順位が高ければ代表が入れ替わる(ISRC 集合は保持)
    } else {
      groups.push(makeGroup([e]));
    }
  }

  // --- ルール9: 再生不可の除外 ---
  // 代表は再生可能な盤が優先されているので、代表が再生不可 = グループ全員が再生不可。
  const unplayable = [];
  const playableGroups = [];
  for (const g of groups) {
    (g.rep.isPlayable === false ? unplayable : playableGroups).push(g);
  }

  // --- ルール8: ISRC は違うが曲名(正規化)と長さ±2秒が同じ組を「重複候補」に ---
  // remix / remaster / edit / inst / ver. 等を含む曲は候補に入れない(=自動で残す)。
  // 曲名ごとに束ね、長さ順に並べて、候補グループの最短の曲との差が2秒以内のものを
  // 同じ候補グループにする(隣どうしでつなぐと、両端の差が2秒を超えることがあるため)。
  const byTitle = new Map();
  for (const g of playableGroups) {
    if (hasVersionWord(g.rep.name)) continue;
    const t = normalizeTitle(g.rep.name);
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(g);
  }
  const dupGroups = []; // 各要素: グループの配列(2件以上)
  for (const list of byTitle.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.rep.durationMs - b.rep.durationMs);
    let cluster = [list[0]];
    for (let i = 1; i < list.length; i++) {
      if (list[i].rep.durationMs - cluster[0].rep.durationMs <= DURATION_TOLERANCE_MS) {
        cluster.push(list[i]);
      } else {
        if (cluster.length > 1) dupGroups.push(cluster);
        cluster = [list[i]];
      }
    }
    if (cluster.length > 1) dupGroups.push(cluster);
  }
  // 画面表示用に候補グループ内をリリース順に
  for (const c of dupGroups) c.sort((a, b) => compareForPlaylistOrder(a.rep, b.rep));
  dupGroups.sort((a, b) => compareForPlaylistOrder(a[0].rep, b[0].rep));

  // 利用者がチェックを外した候補を除く
  const finalGroups = playableGroups.filter((g) => !isDupExcluded(g, dupExcluded));
  const dupExcludedCount = playableGroups.length - finalGroups.length;

  // --- ルール10: 並び順 ---
  finalGroups.sort((a, b) => compareForPlaylistOrder(a.rep, b.rep));

  // 再生可否が API から返らなかった代表の数(market 指定が効かなかった場合の目安)
  const playableUnknown = finalGroups.filter((g) => g.rep.isPlayable === undefined).length;

  return {
    finalGroups,
    otherArtist,
    live,
    isrcMerged,
    nameMerged,
    unplayable,
    dupGroups,
    stats: {
      totalEntries: entries.length,
      ownEntries: own.length,
      otherArtistCount: otherArtist.length,
      isrcCoverage: own.length ? own.filter((e) => (e.isrc || '').trim()).length / own.length : 0,
      liveExcluded: live.filter((l) => !l.included).length,
      isrcMergedCount: isrcMerged.reduce((n, m) => n + m.dropped.length, 0),
      nameMergedCount: nameMerged.length,
      unplayableGroups: unplayable.length,
      unplayableEntries: unplayable.reduce((n, g) => n + g.members.length, 0),
      dupCandidateGroups: dupGroups.length,
      dupExcludedCount,
      finalCount: finalGroups.length,
      playableUnknown,
    },
  };
}

// 重複候補で利用者がチェックを外したグループか(メンバーの誰かの key が含まれていれば外した扱い)
export function isDupExcluded(group, dupExcluded) {
  return group.members.some((m) => dupExcluded.has(m.key));
}
