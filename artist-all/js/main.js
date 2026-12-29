// main.js — 画面制御
//
// 画面の状態は state にまとめて持つ。収集したデータ(entries)は変えずに、
// 利用者がチェックボックスを変えるたびに rules.js の buildPlan() で計画を作り直して
// 再描画する(計算は数百曲でも一瞬で終わる)。
//
// 文字列の表示は必ず textContent 経由で行う(曲名などに HTML が含まれていても
// タグとして解釈させないため)。innerHTML は使わない。

import {
  getClientId, setClientId, redirectUri, beginLogin, handleRedirect,
  isLoggedIn, logout, AuthError,
} from './auth.js';
import { QuotaError, setWaitListener } from './api.js';
import {
  getMe, searchArtists, previewAlbums, fetchAllAlbums, fetchAlbumTracks,
  enrichWithTrackDetails, createPlaylist, addItems, fetchMyPlaylists,
  fetchPlaylistContents, marketUsed,
} from './collect.js';
import { buildPlan, isDupExcluded } from './rules.js';

const $ = (id) => document.getElementById(id);

const state = {
  me: null,
  artist: null,         // 選んだアーティスト(Search の ArtistObject)
  albums: [],           // 取得した作品
  entries: [],          // 収録曲の出現リスト(rules.js 参照)
  plan: null,           // buildPlan の結果
  liveIncluded: new Set(), // ライブ判定を利用者が取り消した出現の key
  dupExcluded: new Set(),  // 重複候補で利用者がチェックを外したグループの全メンバーの key
  playlists: null,      // 自分のプレイリスト一覧(追加モードで初回だけ取得)
  busy: false,
};

// ---------------------------------------------------------------------------
// 小さな DOM ヘルパ
// ---------------------------------------------------------------------------

// el('div', { className: 'x', onclick: f }, 子要素または文字列...)
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function show(id, visible = true) { $(id).classList.toggle('hidden', !visible); }

function showScreen(name) {
  for (const s of ['setup', 'login', 'app']) show(`screen-${s}`, s === name);
  const loggedIn = name === 'app';
  show('btn-logout', loggedIn);
  if (!loggedIn) $('user-name').textContent = '';
}

function setProgress(msg) {
  if (msg === null) { show('progress', false); return; }
  $('progress-msg').textContent = msg;
  show('progress', true);
}

let toastTimer = null;
function toast(msg, ms = 4000) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

// API から受け取ったリンクは、Spotify の公式ページ(https://open.spotify.com/…)のときだけ使う。
// それ以外(想定外の値)は ID から組み立てたURLに置き換える(javascript: などを href に入れないため)。
function spotifyUrl(url, fallbackPath) {
  if (typeof url === 'string' && /^https:\/\/open\.spotify\.com\//.test(url)) return url;
  return `https://open.spotify.com/${encodeURI(fallbackPath)}`;
}

const fmtDuration = (ms) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// 端末のローカル日付で YYYY-MM-DD
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const GROUP_LABEL = { album: 'アルバム', single: 'シングル', compilation: 'コンピ', appears_on: '参加作品' };

// 曲1件の説明(曲名 + 作品名・日付・種類・長さ)
function trackLabel(e, { withIsrc = false } = {}) {
  const sub = [
    e.album.name,
    e.album.releaseDate,
    GROUP_LABEL[e.album.albumGroup] || e.album.albumType,
    fmtDuration(e.durationMs),
  ];
  if (withIsrc) sub.push(e.isrc ? `ISRC ${e.isrc}` : 'ISRCなし');
  const others = e.artistNames.filter((n) => n !== state.artist?.name);
  return [
    el('span', { className: 'track-title' }, e.name, others.length ? ` / ${others.join(', ')}` : ''),
    el('span', { className: 'track-sub' }, sub.join(' · ')),
  ];
}

// ---------------------------------------------------------------------------
// エラー処理
// ---------------------------------------------------------------------------
function handleError(e) {
  console.error(e);
  setProgress(null);
  if (e instanceof AuthError && e.needLogin) {
    showScreen('login');
    $('login-error').textContent = e.message;
    show('login-error', true);
    return;
  }
  if (e instanceof QuotaError) {
    // クォータ超過は自動再試行しない。利用者にはっきり知らせる
    alert(e.message);
    return;
  }
  toast(e.message || String(e), 6000);
}

// ---------------------------------------------------------------------------
// 起動
// ---------------------------------------------------------------------------
async function init() {
  $('redirect-uri-display').textContent = redirectUri();

  // レート制限で待つ間は、待ち時間を表示する
  setWaitListener((sec, n) => {
    if (!$('progress').classList.contains('hidden')) {
      $('progress-msg').textContent = `混雑のため ${sec} 秒待っています(再試行 ${n}/5)`;
    }
  });

  try {
    await handleRedirect();
  } catch (e) {
    handleError(e);
    return;
  }

  if (!getClientId()) { showScreen('setup'); return; }
  if (!isLoggedIn()) { showScreen('login'); return; }

  try {
    state.me = await getMe();
    $('user-name').textContent = state.me.display_name || state.me.id;
    showScreen('app');
  } catch (e) {
    handleError(e);
    if (!(e instanceof AuthError)) showScreen('app');
  }
}

// ---------------------------------------------------------------------------
// 初期設定・ログイン
// ---------------------------------------------------------------------------
$('btn-copy-uri').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(redirectUri());
    toast('コピーしました');
  } catch {
    toast('コピーできませんでした。長押しで選択してコピーしてください');
  }
});

$('form-client-id').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const id = $('input-client-id').value.trim();
  if (!/^[0-9a-f]{32}$/i.test(id)) {
    toast('Client ID は32文字の英数字です。コピーし直してください');
    return;
  }
  setClientId(id);
  showScreen('login');
});

$('btn-login').addEventListener('click', () => beginLogin().catch(handleError));

$('btn-change-client').addEventListener('click', () => {
  $('input-client-id').value = getClientId();
  showScreen('setup');
});

$('btn-logout').addEventListener('click', () => {
  logout();
  state.me = null;
  state.playlists = null;
  show('login-error', false);
  showScreen('login');
  // この端末のトークンは消えるが、Spotify 側の許可は残る(取り消す API が無いため)。完全に無効にする方法を案内する
  toast('ログアウトしました(この端末のトークンを削除)。Spotify 側の許可も取り消すには spotify.com/account/apps で「アクセス権を削除」してください', 10000);
});

// ---------------------------------------------------------------------------
// STEP 1: アーティスト検索と選択(ルール1)
// ---------------------------------------------------------------------------
$('form-search').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const q = $('input-artist').value.trim();
  if (!q) return;
  try {
    setProgress('検索中…');
    const artists = await searchArtists(q);
    setProgress(null);
    renderCandidates(artists);
  } catch (e) { handleError(e); }
});

function artistImage(a) {
  const imgs = [...(a.images || [])].sort((x, y) => (x.width || 0) - (y.width || 0));
  // 表示は 64px なので、160px 以上の最小の画像(高密度画面向け)。無ければ最大のもの
  return (imgs.find((i) => (i.width || 0) >= 160) || imgs[imgs.length - 1])?.url || '';
}

function renderCandidates(artists) {
  const ul = $('candidates');
  ul.replaceChildren();
  show('candidates', true);
  if (!artists.length) {
    ul.append(el('li', { className: 'note' }, '見つかりませんでした。表記を変えて検索してください。'));
    return;
  }
  for (const a of artists) {
    const preview = el('ul', { className: 'preview hidden' });
    const previewBtn = el('button', { type: 'button', className: 'btn btn-small' }, '作品を見る');
    previewBtn.addEventListener('click', async () => {
      // 候補ごとの作品取得はタップされたときだけ(API の利用量を抑えるため)
      previewBtn.disabled = true;
      try {
        const albums = await previewAlbums(a.id);
        preview.replaceChildren(...(albums.length
          ? albums.map((al) => el('li', {}, `${(al.release_date || '').slice(0, 4)} ${al.name}(${GROUP_LABEL[al.album_type] || al.album_type})`))
          : [el('li', {}, '本人名義の作品がありません')]));
        preview.classList.remove('hidden');
        previewBtn.classList.add('hidden');
      } catch (e) {
        previewBtn.disabled = false;
        handleError(e);
      }
    });

    const img = artistImage(a);
    ul.append(el('li', { className: 'candidate' },
      el('div', { className: 'candidate-head' },
        img ? el('img', { className: 'candidate-img', src: img, alt: '', loading: 'lazy' })
            : el('div', { className: 'candidate-img' }),
        el('div', {},
          el('div', { className: 'candidate-name' }, a.name),
          el('a', { href: spotifyUrl(a.external_urls?.spotify, `artist/${a.id}`), target: '_blank', rel: 'noopener', className: 'candidate-meta' }, 'Spotify で開く'),
        ),
      ),
      preview,
      el('div', { className: 'candidate-actions' },
        previewBtn,
        el('button', { type: 'button', className: 'btn btn-primary btn-small', onclick: () => selectArtist(a) }, 'この人に決定'),
      ),
    ));
  }
}

function selectArtist(a) {
  // 収集・出力の処理中に選び直すと、処理中のデータが別のアーティストに混ざるので受け付けない
  if (state.busy) { toast('処理中です。終わってから選び直してください'); return; }
  state.artist = a;
  resetCollected();
  show('candidates', false);
  const img = artistImage(a);
  $('selected-artist').replaceChildren(
    img ? el('img', { src: img, alt: '' }) : el('div', { className: 'candidate-img' }),
    el('div', { className: 'grow' },
      el('div', { className: 'candidate-name' }, a.name),
      el('a', { href: spotifyUrl(a.external_urls?.spotify, `artist/${a.id}`), target: '_blank', rel: 'noopener', className: 'candidate-meta' }, 'Spotify で開く'),
    ),
    el('button', {
      type: 'button', className: 'btn btn-ghost btn-small',
      onclick: () => { show('selected-artist', false); show('candidates', true); },
    }, '選び直す'),
  );
  show('selected-artist', true);
  show('step-collect', true);
  $('step-collect').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function resetCollected() {
  state.albums = [];
  state.entries = [];
  state.plan = null;
  state.liveIncluded = new Set();
  state.dupExcluded = new Set();
  state.lastAdded = undefined;
  show('step-review', false);
  show('step-output', false);
  show('run-result', false);
}

// ---------------------------------------------------------------------------
// STEP 2: 収集
// ---------------------------------------------------------------------------
$('btn-collect').addEventListener('click', async () => {
  if (!state.artist || state.busy) return;
  state.busy = true;
  const artistId = state.artist.id;
  try {
    resetCollected();
    setProgress('作品一覧を取得中…');
    state.albums = await fetchAllAlbums(artistId, (n, total) => setProgress(`作品一覧を取得中… ${n} / ${total}`));

    setProgress('収録曲を取得中…');
    const entries = await fetchAlbumTracks(state.albums, (n, total) => setProgress(`収録曲を取得中… 作品 ${n} / ${total}`));

    // ISRC・再生可否は対象アーティストが参加している曲だけ取る(不要な曲の分のクォータを使わない)
    const own = entries.filter((e) => e.artistIds.includes(artistId));
    setProgress('ISRC と再生可否を取得中…');
    await enrichWithTrackDetails(own, (n, total) => setProgress(`ISRC と再生可否を取得中… ${n} / ${total} 曲`));

    // 念のため: 収集中に対象が変わっていたら結果を捨てる
    if (state.artist?.id !== artistId) { setProgress(null); return; }
    state.entries = entries;
    setProgress(null);
    recompute();
    show('step-review', true);
    show('step-output', true);
    $('input-playlist-name').value = `${state.artist.name} 全曲（${today()}）`;
    $('step-review').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    handleError(e);
  } finally {
    state.busy = false;
  }
});

// ---------------------------------------------------------------------------
// STEP 3: 計画の計算と表示
// ---------------------------------------------------------------------------
function recompute() {
  state.plan = buildPlan(state.entries, state.artist.id, {
    liveIncluded: state.liveIncluded,
    dupExcluded: state.dupExcluded,
  });
  renderReview();
}

function renderReview() {
  const { stats, dupGroups, live, unplayable, finalGroups } = state.plan;

  // 注意書き
  const warnings = [];
  if (stats.ownEntries && stats.isrcCoverage < 0.9) {
    warnings.push(`ISRC を取得できた曲が ${Math.round(stats.isrcCoverage * 100)}% です。ISRC の無い曲は「曲名＋長さ±2秒」で統合しています。`);
  }
  if (marketUsed() !== 'from_token' || stats.playableUnknown > 0) {
    warnings.push(`再生可否が分からなかった曲が ${stats.playableUnknown} 曲あります(再生可能として扱っています)。`);
  }
  $('warnings').replaceChildren(...warnings.map((w) => el('div', { className: 'warning' }, w)));

  // まとめ
  const rows = [
    ['取得した作品数', state.albums.length],
    ['収録トラック数(全作品の合計)', stats.totalEntries],
    ['うち本人が参加している曲', stats.ownEntries],
    ['ISRC で統合した数', stats.isrcMergedCount],
    ['曲名＋長さで統合した数(ISRC なし)', stats.nameMergedCount],
    ['ライブとして除外', stats.liveExcluded],
    ['再生不可で除外', stats.unplayableGroups],
    ['重複候補で外した数', stats.dupExcludedCount],
  ];
  const dl = $('summary');
  dl.replaceChildren();
  for (const [k, v] of rows) dl.append(el('dt', {}, k), el('dd', {}, v));
  dl.append(el('dt', { className: 'total' }, 'プレイリストに入れる曲数'), el('dd', { className: 'total' }, stats.finalCount));
  if (state.lastAdded !== undefined) {
    dl.append(el('dt', {}, '追加した数(前回の実行)'), el('dd', {}, state.lastAdded));
  }

  // 重複候補(ルール8)
  $('dup-count').textContent = `${dupGroups.length} 組`;
  const dupList = $('dup-list');
  dupList.replaceChildren();
  if (!dupGroups.length) dupList.append(el('p', { className: 'note' }, '重複候補はありません。'));
  for (const cluster of dupGroups) {
    dupList.append(el('div', { className: 'dup-group' },
      cluster.map((g) => {
        const keys = g.members.map((m) => m.key);
        const cb = el('input', { type: 'checkbox', checked: !isDupExcluded(g, state.dupExcluded) });
        cb.addEventListener('change', () => {
          for (const k of keys) { if (cb.checked) state.dupExcluded.delete(k); else state.dupExcluded.add(k); }
          recompute();
        });
        return el('label', { className: 'check-row' }, cb, el('div', { className: 'grow' }, trackLabel(g.rep, { withIsrc: true })));
      }),
    ));
  }

  // ライブ除外(ルール4)。誤判定は「含める」で救済できる
  $('live-count').textContent = `${stats.liveExcluded} 曲`;
  const liveList = $('live-list');
  liveList.replaceChildren();
  if (!live.length) liveList.append(el('li', { className: 'note' }, 'ありません。'));
  for (const l of live) {
    const key = l.entry.key;
    const cb = el('input', { type: 'checkbox', checked: l.included });
    cb.addEventListener('change', () => {
      if (cb.checked) state.liveIncluded.add(key); else state.liveIncluded.delete(key);
      recompute();
    });
    liveList.append(el('li', {},
      el('label', { className: 'check-row' },
        cb,
        el('div', { className: 'grow' },
          trackLabel(l.entry),
          el('span', { className: 'tag tag-warn' }, `${l.where}に「${l.matched}」`),
          el('span', { className: 'tag' }, '含める'),
        ),
      ),
    ));
  }

  // 再生不可(ルール9)
  $('unplayable-count').textContent = `${stats.unplayableGroups} 曲`;
  const upList = $('unplayable-list');
  upList.replaceChildren();
  if (!unplayable.length) upList.append(el('li', { className: 'note' }, 'ありません。'));
  for (const g of unplayable) {
    upList.append(el('li', {}, trackLabel(g.rep),
      g.members.length > 1 ? el('span', { className: 'tag' }, `同じ録音 ${g.members.length} 盤すべて再生不可`) : null));
  }

  // 最終リスト(ルール10の順)
  $('final-count').textContent = `${finalGroups.length} 曲`;
  $('final-list').replaceChildren(...finalGroups.map((g) => el('li', {}, trackLabel(g.rep))));
}

// ---------------------------------------------------------------------------
// STEP 4: 出力
// ---------------------------------------------------------------------------
for (const r of document.querySelectorAll('input[name="mode"]')) {
  r.addEventListener('change', async () => {
    const existing = r.value === 'existing' && r.checked;
    show('mode-new', !existing);
    show('mode-existing', existing);
    if (existing && !state.playlists) await loadPlaylists();
  });
}

async function loadPlaylists() {
  try {
    setProgress('プレイリスト一覧を取得中…');
    if (!state.me) state.me = await getMe();
    state.playlists = await fetchMyPlaylists(state.me.id);
    setProgress(null);
    const sel = $('select-playlist');
    sel.replaceChildren(...(state.playlists.length
      ? state.playlists.map((p) => {
          const n = p.items?.total ?? p.tracks?.total;
          return el('option', { value: p.id }, n !== undefined ? `${p.name}(${n}曲)` : p.name);
        })
      : [el('option', { value: '' }, '自分のプレイリストがありません')]));
  } catch (e) { handleError(e); }
}

$('btn-run').addEventListener('click', async () => {
  if (!state.plan || state.busy) return;
  const mode = document.querySelector('input[name="mode"]:checked').value;
  state.busy = true;
  $('btn-run').disabled = true; // 連打による二重作成を防ぐ
  try {
    if (mode === 'new') await runNew(); else await runExisting();
  } catch (e) {
    handleError(e);
  } finally {
    setProgress(null);
    state.busy = false;
    $('btn-run').disabled = false;
  }
});

function showResult(nodes, isError = false) {
  const box = $('run-result');
  box.classList.toggle('error-box', isError);
  box.replaceChildren(...nodes);
  show('run-result', true);
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function playlistLink(p, text = 'Spotify で開く') {
  return el('a', { href: spotifyUrl(p.external_urls?.spotify, `playlist/${p.id}`), target: '_blank', rel: 'noopener' }, text);
}

async function runNew() {
  const name = $('input-playlist-name').value.trim();
  if (!name) { toast('プレイリスト名を入力してください'); return; }
  const uris = state.plan.finalGroups.map((g) => g.rep.uri);

  setProgress('プレイリストを作成中…');
  const playlist = await createPlaylist(name, `${state.artist.name} の全曲(全曲プレイリストメーカーで作成)`);
  state.playlists = null; // 一覧が変わったので、追加モードに切り替えたときに取り直す
  try {
    const added = await addItems(playlist.id, uris, (n, t) => setProgress(`曲を追加中… ${n} / ${t}`));
    state.lastAdded = added;
    renderReview();
    showResult([
      el('p', {}, `「${name}」を作成し、${added} 曲を追加しました。`),
      playlistLink(playlist),
    ]);
  } catch (e) {
    // 途中で失敗: 作成済みのプレイリストと、どこまで入ったかを示す
    const added = e.addedBeforeFailure ?? 0;
    showResult([
      el('p', {}, `プレイリストは作成しましたが、曲の追加が途中で止まりました(${added} / ${uris.length} 曲まで追加済み)。`),
      el('p', {}, '「既存に追加」でこのプレイリストを選んで実行すると、残りの曲だけを追加できます。'),
      playlistLink(playlist),
    ], true);
    throw e;
  }
}

async function runExisting() {
  const id = $('select-playlist').value;
  const playlist = state.playlists?.find((p) => p.id === id);
  if (!playlist) {
    // 一覧が未取得(取得中・取得失敗・新規作成後の取り直し前)の場合は取り直す
    if (!state.playlists) await loadPlaylists();
    toast('追加先のプレイリストを選んでから、もう一度実行してください');
    return;
  }

  setProgress('プレイリストの中身を確認中…');
  const have = await fetchPlaylistContents(id, (n, t) => setProgress(`プレイリストの中身を確認中… ${n} / ${t}`));

  // 既に入っているかの判定: その録音のどれかの盤の URI(差し替え前後とも)または ISRC が含まれていれば入っている
  const missing = [];
  let already = 0;
  for (const g of state.plan.finalGroups) {
    const inByUri = g.members.some((m) => have.uris.has(m.uri) || have.uris.has(`spotify:track:${m.id}`));
    const inByIsrc = [...g.isrcs].some((i) => have.isrcs.has(i.trim().toUpperCase()));
    if (inByUri || inByIsrc) already++; else missing.push(g.rep.uri);
  }

  if (!missing.length) {
    state.lastAdded = 0;
    renderReview();
    showResult([el('p', {}, `追加する曲はありません(${already} 曲はすでに入っています)。`), playlistLink(playlist)]);
    return;
  }
  try {
    const added = await addItems(id, missing, (n, t) => setProgress(`曲を追加中… ${n} / ${t}`));
    state.lastAdded = added;
    renderReview();
    showResult([
      el('p', {}, `「${playlist.name}」に ${added} 曲を末尾に追加しました(${already} 曲はすでに入っていたのでスキップ)。`),
      playlistLink(playlist),
    ]);
  } catch (e) {
    const added = e.addedBeforeFailure ?? 0;
    showResult([
      el('p', {}, `追加が途中で止まりました(${added} / ${missing.length} 曲まで追加済み)。もう一度実行すると残りだけを追加します。`),
      playlistLink(playlist),
    ], true);
    throw e;
  }
}

// クリックジャッキング対策: 他のサイトの枠(iframe)の中で開かれたら、画面を出さずに止める。
// (GitHub Pages ではレスポンスヘッダを設定できず、<meta> の CSP では frame-ancestors が効かないため)
if (window.top !== window.self) {
  document.body.replaceChildren(el('p', { className: 'note' }, 'このページは直接開いてください。'));
} else {
  init();
}
