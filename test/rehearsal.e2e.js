'use strict';

/**
 * 本番リハーサル: 集まり1回分を、実際の画面(スマホ3台)で最初から最後まで通す。
 * 偽のSpotifyを使うので、本物のSpotify・Cloudflareには一切つながない。
 *
 *   npm run test:rehearsal               … PC版
 *   npm run test:rehearsal -- --worker   … クラウド版(Cloudflareと同じ実行環境)
 *
 * ホストの準備 → 友だちの参加とリクエスト → 端末が無いとき → 取り消し → 再生 → スキップ →
 * 放置して戻る → Spotifyに止められる → 再起動、の順に確かめる。
 * 画面のスクリーンショットは環境変数 REHEARSAL_SHOTS にフォルダを指定したときだけ保存する。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
let playwright;
try {
  playwright = require('playwright');
} catch {
  console.log('Playwright が入っていないため、リハーサルを飛ばします(npm i -D playwright && npx playwright install chromium で入ります)');
  process.exit(0);
}
const { chromium, devices } = playwright;
const { fake, player, FAKE_PORT, BASE, CODE, HOST_CODE, startServer, waitForWorker, stopWorker } = require('./worker.e2e.js');
const SHOTS = process.env.REHEARSAL_SHOTS || '';
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, name) }) : Promise.resolve());
const TARGET = process.argv.includes('--worker') ? 'worker' : 'pc';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXTRA = { QUIET_STOP_MS: '8000', WATCH_GRACE_MS: '3000' };

// 偽Spotifyへのアクセスを記録する
const log = [];
const orig = fake.listeners('request')[0];
fake.removeAllListeners('request');
const TRACK_MS = 6000;
fake.on('request', (req, res) => {
  const u = new URL(req.url, 'http://x');
  // 「途中で切った」= 今の曲が3秒以上残っているのに、別の曲を直接流した
  const elapsed = Date.now() - player.current.startedAt;
  const entry = { at: Date.now(), call: `${req.method} ${u.pathname}`, q: u.search, prev: player.current.uri, elapsed, cut: !player.current.stoppedAt && elapsed < TRACK_MS - 3000 };
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => (entry.body = body));
  log.push(entry);
  return orig(req, res);
});
const cuts = (t) => log.filter((c) => c.at >= t && /PUT \/v1\/me\/player\/play/.test(c.call) && c.cut);
const describe = (t) => JSON.stringify(log.filter((c) => c.at >= t && /PUT \/v1\/me\/player\/play/.test(c.call)).map((c) => ({ prev: c.prev.split(':').pop(), elapsed: c.elapsed, body: (c.body || '').slice(0, 80) })));
const since = (t, re) => log.filter((c) => c.at >= t && re.test(c.call));

async function waitFor(fn, ms, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch { /* まだ */ }
    await sleep(step);
  }
  return null;
}

async function newPhone(browser, device) {
  const ctx = await browser.newContext({ ...devices[device], timezoneId: 'Asia/Tokyo', locale: 'ja-JP' });
  // Spotifyのログイン画面の代わり: すぐに「許可」して戻ってくる
  // (転送先はPlaywrightで差し替えられないので、/login の応答の転送先を書き換える)
  await ctx.route(`${BASE}/login**`, async (route) => {
    const resp = await route.fetch({ maxRedirects: 0 });
    const loc = resp.headers()['location'] || '';
    if (resp.status() === 302 && loc.includes('/authorize')) {
      const u = new URL(loc);
      return route.fulfill({ status: 302, headers: { location: `${u.searchParams.get('redirect_uri')}?code=OK&state=${u.searchParams.get('state')}` } });
    }
    return route.fulfill({ response: resp });
  });
  const page = await ctx.newPage();
  page.errors = [];
  page.dialogs = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('dialog', (d) => {
    page.dialogs.push(d.message());
    d.accept();
  });
  return { ctx, page };
}

/** 友だちが初めて開く: 合言葉 → 名前 */
async function join(page, name) {
  await page.goto(BASE + '/');
  await page.waitForSelector('#code-modal:not(.hidden)', { timeout: 8000 });
  await page.fill('#code-input', CODE);
  await page.click('#code-save');
  await page.waitForSelector('#name-modal:not(.hidden)', { timeout: 8000 });
  await page.fill('#name-input', name);
  await page.click('#name-save');
  await page.waitForSelector('#name-modal', { state: 'hidden', timeout: 8000 });
}

async function searchAndAdd(page, q, index = 0) {
  await page.fill('#search-input', q);
  await page.waitForSelector('#search-results [data-add]', { timeout: 8000 });
  const btn = page.locator('#search-results [data-add]').nth(index);
  await btn.click();
  await waitFor(async () => (await btn.textContent()) === '✓', 5000, 100);
}

const previewTags = (page) => page.$$eval('#preview li', (lis) => lis.map((li) => [...li.querySelectorAll('.tag')].map((t) => t.textContent).join('/')));

(async () => {
  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jam-rh-'));
  let server = startServer(TARGET, dir, EXTRA);
  const out = [];
  const check = (ok, msg, extra = '') => {
    out.push(`${ok ? '✅' : '❌'} ${msg}${extra ? ' ' + extra : ''}`);
    console.log(out[out.length - 1]);
  };
  const section = (t) => {
    out.push('■ ' + t);
    console.log('■ ' + t);
  };
  let browser;
  try {
    await waitForWorker(server);
    player.autoContinue = true; // ホストのSpotifyでは何かが流れている(本物はキューが空でも止まらない)
    browser = await chromium.launch();
    const host = await newPhone(browser, 'iPhone 13');
    const aya = await newPhone(browser, 'Pixel 7');
    const ken = await newPhone(browser, 'iPhone 13');

    // ------------------------------------------------------------------
    section('1. ホストの準備(初めて開く → 合言葉 → ホスト用の合言葉 → Spotifyでログイン → 予備のプレイリスト)');
    await host.page.goto(BASE + '/#host');
    await host.page.waitForSelector('#code-modal:not(.hidden)', { timeout: 8000 });
    await host.page.fill('#code-input', CODE);
    await host.page.click('#code-save');
    await host.page.waitForSelector('#host-code-modal:not(.hidden)', { timeout: 8000 });
    await host.page.fill('#host-code-input', HOST_CODE);
    await host.page.click('#host-code-save');
    await host.page.waitForSelector('#host-code-modal', { state: 'hidden', timeout: 8000 });
    check(true, 'みんな用 → ホスト用の合言葉の順に聞かれて入れる');
    await host.page.click('#auth-area a.btn-primary');
    await waitFor(() => /#host$/.test(host.page.url()) && !/callback|login/.test(host.page.url()), 8000);
    const authed = await waitFor(async () => /Spotify連携済み/.test(await host.page.textContent('#auth-area')), 8000);
    check(!!authed, '「Spotifyでログイン」→ 連携済みになって、ホスト画面に戻る');
    const playing = await waitFor(async () => !/取得中|見つかりません|ありません/.test(await host.page.textContent('#now-playing')), 10000);
    check(!!playing, 'ホストのSpotifyで流れている曲が「再生中」に出る', JSON.stringify((await host.page.textContent('#now-playing')).trim().slice(0, 40)));
    await host.page.click('#host-pl-browse');
    await host.page.waitForSelector('#host-pl-list li[data-pick="MYPLAYLIST000000001"]', { timeout: 8000 });
    await host.page.click('#host-pl-list li[data-pick="MYPLAYLIST000000001"]');
    const plSet = await waitFor(async () => /設定中: Mine（4曲）/.test(await host.page.textContent('#playlist-info')), 8000);
    check(!!plSet, '自分のプレイリスト一覧から予備のプレイリストを選べる', await host.page.textContent('#playlist-info'));
    const upNext = await waitFor(async () => (await previewTags(host.page)).some((t) => t.includes('プレイリスト')), 8000);
    check(!!upNext, 'リクエストが無い間は、予備のプレイリストの曲が「次に再生」に出る');
    await shot(host.page, `rh-${TARGET}-1-host.png`);

    // ------------------------------------------------------------------
    section('2. 友だちの参加(合言葉 → 名前 → 検索して追加)と、公平な順番');
    await join(aya.page, 'あや');
    await join(ken.page, 'けん');
    check(true, '2人とも合言葉と名前を入れて参加できる');
    await searchAndAdd(aya.page, 'yoasobi', 0);
    await searchAndAdd(aya.page, 'yoasobi', 1);
    await searchAndAdd(ken.page, 'ado', 0);
    await sleep(1500);
    const tags = (await previewTags(ken.page)).map((t) => t.replace(/\/?投入済み/, ''));
    const reqOrder = tags.filter((t) => t === 'あや' || t === 'けん');
    check(JSON.stringify(reqOrder) === JSON.stringify(['あや', 'けん', 'あや']), '同じ人の曲が続かない順番(あや→けん→あや)になる', JSON.stringify(tags));
    await shot(ken.page, `rh-${TARGET}-2-friend.png`);

    // ------------------------------------------------------------------
    section('2b. ホストがSpotifyアプリを閉じてしまった(流している端末が無い)ときにリクエストが来る');
    player.noDevice = true;
    const bannerSays = async (page, re) => (await page.locator('#banner').isVisible()) && re.test(await page.textContent('#banner'));
    const noDev = await waitFor(() => bannerSays(ken.page, /デバイスが見つかりません/), 40000);
    check(!!noDev, '「Spotifyで再生中のデバイスが見つかりません」と案内が出る');
    const t2b = Date.now();
    await sleep(20000);
    const tries = since(t2b, /\/v1\/me\/player/).length;
    check(tries <= 12, `端末が無い間、Spotifyを呼びすぎない(20秒で${tries}回)`);
    const pendBefore = (await previewTags(ken.page)).filter((t) => /あや|けん/.test(t)).length;
    player.noDevice = false;
    player.current = { uri: 'spotify:track:HOSTPICK', startedAt: Date.now() };
    player.playLog.push('spotify:track:HOSTPICK');
    const devBack = await waitFor(async () => !(await bannerSays(ken.page, /デバイスが見つかりません/)), 40000);
    check(!!devBack, 'ホストがSpotifyで再生を始めると、案内が消える', `${((Date.now() - t2b - 20000) / 1000).toFixed(0)}秒後`);
    const reqQueued = await waitFor(() => player.queue.some((u) => /track:S[12]$/.test(u)), 15000);
    check(!!reqQueued && pendBefore > 0, 'その間のリクエストが、すぐ「次に再生」に入る');

    // ------------------------------------------------------------------
    section('3. 自分の曲の取り消し');
    const before = (await previewTags(aya.page)).filter((t) => t.startsWith('あや')).length;
    const removable = aya.page.locator('#preview [data-remove]');
    const nRemovable = await removable.count();
    if (nRemovable) {
      await removable.last().click();
      const after = await waitFor(async () => (await previewTags(aya.page)).filter((t) => t.startsWith('あや')).length === before - 1, 5000);
      check(!!after, '✕で自分の曲を取り消せる');
    } else check(false, '取り消しボタンが無い', JSON.stringify(await previewTags(aya.page)));
    check((await ken.page.locator('#preview [data-remove]').count()) <= 1, '他人の曲には✕が出ない');
    await searchAndAdd(aya.page, 'yoasobi', 1); // 入れ直す

    // ------------------------------------------------------------------
    section('4. 曲が順番に流れる(画面を開いたまま)');
    const t4 = Date.now();
    const played = await waitFor(() => {
      const reqs = player.playLog.filter((u) => /track:S[12]$/.test(u));
      return reqs.length >= 3 ? reqs : null;
    }, 40000);
    check(!!played, 'リクエストした3曲がSpotifyで流れた', JSON.stringify(player.playLog.slice(-6)));
    check(player.dupeQueueEvents.length === 0, '同じ曲を二重にキューへ入れていない');
    const histText = await ken.page.textContent('#history');
    check(/あや/.test(histText) && /けん/.test(histText), '再生履歴に誰のリクエストか出る');
    check(cuts(t4).length === 0, '流れている曲を途中で切っていない(ローカルファイルへの切り替えは曲の終わり際だけ)', describe(t4));

    // ------------------------------------------------------------------
    section('5. ホストのスキップ');
    await searchAndAdd(ken.page, 'ado', 1);
    await waitFor(async () => (await previewTags(host.page)).some((t) => t.includes('けん') && t.includes('投入済み')), 15000);
    const cur5 = player.current.uri;
    await host.page.click('#skip-btn');
    const skipped = await waitFor(() => player.current.uri !== cur5, 5000);
    check(!!skipped && host.page.dialogs.some((d) => d.includes('スキップしますか')), '確認のあと、次の曲(けんのリクエスト)へ進む', player.current.uri);
    const nowText = await waitFor(async () => /けん/.test(await aya.page.textContent('#now-playing-card')), 8000);
    check(!!nowText, '友だちの画面にも「けん」のリクエストが再生中と出る');

    // ------------------------------------------------------------------
    section('6. みんなが画面を閉じて放置 → 見張りが止まる → 戻ってきても古い曲が割り込まない');
    await waitFor(async () => (await previewTags(host.page)).every((t) => !/あや|けん/.test(t)), 20000);
    await host.ctx.close();
    await aya.ctx.close();
    await ken.ctx.close();
    const t6 = Date.now();
    await sleep(8000 + 3000 + 6000);
    const quiet = await waitFor(() => since(Date.now() - 8000, /GET \/v1\/me\/player$/).length === 0, 15000, 1000);
    check(!!quiet, '誰も使っていない状態が続くと、Spotifyの確認(見張り)を止める', `(止まるまでの確認 ${since(t6, /GET \/v1\/me\/player$/).length}回)`);
    await sleep(8000); // その間もSpotifyでは曲が進む(偽のSpotifyは次に呼ばれたときに、経過時間の分だけ進める)
    const aya2 = await newPhone(browser, 'Pixel 7');
    await aya2.ctx.addInitScript(([c]) => localStorage.setItem('jam.code', c), [CODE]);
    const t6b = Date.now();
    await aya2.page.goto(BASE + '/');
    await aya2.page.waitForSelector('#name-modal:not(.hidden)', { timeout: 8000 });
    await aya2.page.fill('#name-input', 'あや2');
    await aya2.page.click('#name-save');
    const resumed = await waitFor(() => since(t6b, /GET \/v1\/me\/player$/).length > 0, 8000);
    check(!!resumed, '誰かが開くと、見張りがすぐ再開する');
    await sleep(2500);
    check(cuts(t6b).length === 0, '再開しても、流れている曲を切って古い曲を流さない', describe(t6b));
    const npOk = await waitFor(async () => (await aya2.page.textContent('#now-playing')).includes(player.current.uri.split(':').pop()), 8000);
    check(!!npOk, '再生中の表示が今のSpotifyの曲に合う', player.current.uri);
    await searchAndAdd(aya2.page, 'yoasobi', 0);
    const t6c = Date.now();
    const playedAgain = await waitFor(() => player.playLog.slice(-3).includes('spotify:track:S1') && player.current.uri === 'spotify:track:S1', 20000);
    check(!!playedAgain, '再開後のリクエストも、次の曲として流れる', `${((Date.now() - t6c) / 1000).toFixed(1)}秒`);

    // ------------------------------------------------------------------
    section('7. パーティー中にSpotifyに止められる(429) → お知らせ → 解けたら自動で再開');
    player.blockSeconds = 20;
    console.log('   止められる前の「次に再生」:', JSON.stringify(await aya2.page.evaluate(() => state.preview.map((t) => (t.addedBy || 'PL') + ':' + t.name).slice(0, 3))));
    const banner = await waitFor(async () => {
      const b = aya2.page.locator('#banner');
      return (await b.isVisible()) && /自動で再開します/.test(await b.textContent()) ? await b.textContent() : null;
    }, 20000);
    check(!!banner, '止められたことと再開の時刻が画面に出る', banner ? banner.slice(0, 60) + '…' : '');
    await searchAndAdd(aya2.page, 'yoasobi', 1);
    check(true, '止められている間も、リクエストは受け付ける');
    const blockedAt = Date.now();
    await sleep(8000);
    const during = since(blockedAt, /\/v1\//).length;
    check(during === 0, '止められている間は、Spotifyを一切呼ばない', `(${during}回)`);
    player.blockSeconds = 0;
    const logLen7 = player.playLog.length;
    const back = await waitFor(() => player.playLog.slice(logLen7).includes('spotify:track:S2'), 60000);
    check(!!back, '時間が来たら自動で再開し、止められている間のリクエストも流れる', `${((Date.now() - blockedAt) / 1000).toFixed(0)}秒後 ${JSON.stringify(player.playLog.slice(logLen7 - 1).map((u) => u.split(':').pop()))}`);
    const bannerGone = await waitFor(async () => !(await aya2.page.locator('#banner').isVisible()) || !/自動で再開/.test(await aya2.page.textContent('#banner')), 15000);
    check(!!bannerGone, '再開したらお知らせが消える');

    // ------------------------------------------------------------------
    section('8. パーティー中にサーバーが再起動(更新の反映など)しても続く');
    await searchAndAdd(aya2.page, 'ado', 0);
    const pend8 = await aya2.page.evaluate(() => state.preview.map((t) => (t.addedBy || 'PL') + ':' + t.name + (t.queued ? '(投入済)' : '')).slice(0, 4));
    console.log('   再起動の前の「次に再生」:', JSON.stringify(pend8));
    await stopWorker(server);
    server = startServer(TARGET, dir, EXTRA);
    await waitForWorker(server);
    const t8 = Date.now();
    const reconnected = await waitFor(async () => {
      const v = await aya2.page.evaluate(() => (state && state.playback ? state.playback.fetchedAt : 0));
      return v && v > t8 - 1000;
    }, 30000);
    check(!!reconnected, '開いている画面は自動でつなぎ直して、最新の状態が届く');
    const logLen8 = player.playLog.length;
    const afterRestart = await waitFor(() => player.playLog.slice(logLen8 - 1).includes('spotify:track:S1'), 40000);
    check(!!afterRestart, '再起動の前に入れたリクエストも流れる', JSON.stringify(player.playLog.slice(logLen8 - 3).map((u) => u.split(':').pop())));
    if (!afterRestart) {
      const st = await (await fetch(BASE + '/api/state', { headers: { 'x-access-code': CODE } })).json();
      console.log('   state.preview:', JSON.stringify(st.preview.slice(0, 4).map((t) => [t.addedBy, t.name, t.id && t.id.slice(0, 6)])), 'pollErr:', st.pollError || st.error);
      console.log('   server log:\n' + server.getLog().split('\n').filter((l) => /queue|player|playlist|local|resync|流れ|投入|補正/.test(l)).slice(-40).join('\n'));
    }
    check(cuts(t8).length === 0, '再起動の後に、流れている曲を切っていない', describe(t8));

    // ------------------------------------------------------------------
    section('9. 全体');
    const allErrors = [host, aya, ken, aya2].flatMap((p) => p.page.errors);
    check(allErrors.length === 0, '画面のJSエラーなし', allErrors.join(' / '));
    const unexpectedAlerts = [aya2, ken, aya].flatMap((p) => p.page.dialogs).filter((d) => !/スキップ/.test(d));
    check(unexpectedAlerts.length === 0, '友だちの画面にエラーのポップアップが出ていない', unexpectedAlerts.join(' / '));
    await shot(aya2.page, `rh-${TARGET}-9-end.png`);
    console.log(`(参考) 偽Spotifyへのアクセス合計 ${log.length}回 / ${((Date.now() - log[0].at) / 60000).toFixed(1)}分`);
  } catch (e) {
    check(false, '途中で止まった: ' + (e.stack || e).toString().slice(0, 600));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopWorker(server).catch(() => {});
    fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const bad = out.filter((l) => l.startsWith('❌')).length;
  console.log(bad ? `\n${bad}件失敗` : '\nすべて成功');
  process.exit(bad ? 1 : 0);
})();
