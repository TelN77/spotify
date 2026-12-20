# 🎵 全曲プレイリストメーカー

アーティスト名から、そのアーティストの曲を**漏れなく・重複なく**集めたプレイリストを、自分の Spotify アカウントに作る静的 Web アプリです。

- HTML / CSS / 素の JavaScript だけで動きます(サーバー・ビルド・npm は不要)
- スマホ(Galaxy S24 の Chrome など)と PC のブラウザの両方で使えます。スマホの縦画面を優先した1カラムの画面です
- 認証は Authorization Code with PKCE(Client Secret は使いません)
- 同じリポジトリの直下にある「Album Shuffle」とは独立しています(`artist-all/` 配下だけで完結)

公開 URL(GitHub Pages を有効にした後): **https://teln77.github.io/spotify/artist-all/**

---

## 1. GitHub Pages で公開する

このアプリは `artist-all/` フォルダにあり、作業ブランチ `claude/nifty-noether-3k10f3` に入っています。GitHub Pages は「1つのブランチ」から公開するため、Pages の公開元ブランチにこのフォルダが入っている必要があります。

### 1-1. 作業ブランチを公開元ブランチに取り込む

1. ブラウザで https://github.com/TelN77/spotify を開く
2. **Pull requests** タブ → **New pull request**
3. **base** に既定ブランチ(現在は `claude/spotify-album-shuffle-app-tsg25v`)、**compare** に `claude/nifty-noether-3k10f3` を選ぶ
4. **Create pull request** → 内容を確認して **Merge pull request** → **Confirm merge**

### 1-2. Pages の設定を確認する

1. リポジトリの **Settings** → 左メニュー **Pages**
2. **Build and deployment** の **Source** が **Deploy from a branch** になっていることを確認
3. **Branch** で手順 1-1 でマージしたブランチ、フォルダ `/ (root)` を選んで **Save**
   (Album Shuffle で既に Pages を使っている場合は、同じ設定のままで構いません)
4. 1〜2 分待ってから https://teln77.github.io/spotify/artist-all/ を開き、「初期設定」画面が出れば公開完了です

リポジトリ直下に空の `.nojekyll` ファイルがあるので、Jekyll による変換は行われず、ファイルがそのまま配信されます。

---

## 2. Spotify 開発者ダッシュボードでアプリを登録する

前提: アプリの所有者(あなた)のアカウントが **Spotify Premium** であること。新しいアプリは **Personal** tier(旧 Development Mode)になります。

### 2-1. 既存のアプリに Redirect URI を追加する場合(Album Shuffle と同じ Client ID を使う)

1. https://developer.spotify.com/dashboard を開いてログイン
2. Album Shuffle 用に作ったアプリを選ぶ → **Basic Information** の **Edit**
3. **Redirect URIs** の欄に次の URL を**そのまま**入力して **Add**(末尾の `/` を含めて完全一致が必要です)

   ```
   https://teln77.github.io/spotify/artist-all/
   ```

4. 画面下の **Save**

### 2-2. 新しいアプリを作る場合

1. https://developer.spotify.com/dashboard を開いてログイン → **Create app**
2. **App name**: 例 `全曲プレイリストメーカー` / **App description**: 例 `指定アーティストの全曲プレイリストを作る個人用ツール`
3. **Redirect URIs** に次の URL を入力して **Add**

   ```
   https://teln77.github.io/spotify/artist-all/
   ```

4. **Which API/SDKs are you planning to use?** で **Web API** にチェック
5. 利用規約とデザインガイドラインに同意して **Save**
6. アプリの画面に表示される **Client ID**(32文字の英数字)を控える

※ Personal tier のアプリは開発者アカウント1つにつき25個まで作れます。API の利用量(クォータ)は、同じ開発者アカウントのアプリ全体で共有されます。

### 2-3. アプリ側の設定

1. https://teln77.github.io/spotify/artist-all/ を開く
2. 初期設定画面に Client ID を貼り付けて **保存**
3. **Spotify でログイン** → Spotify の許可画面で **同意する**
   要求する権限(scope)は次の3つだけです。
   - `playlist-modify-private`(非公開プレイリストの作成・追加)
   - `playlist-read-private`(既存プレイリストの一覧と中身の確認)
   - `playlist-modify-public`(既存の公開プレイリストへの追加)

---

## 3. 使い方

1. **アーティストを選ぶ**: 名前で検索 → 候補ごとに「作品を見る」で本人か確認 → **この人に決定**
   (2026年2月の API 変更でフォロワー数は取得できなくなったため、画像と作品名で見分けます)
2. **曲を集める**: アルバム・シングル・コンピレーション・参加作品をすべて調べます
3. **結果を確認**:
   - **重複候補**: ISRC は違うが曲名と長さがほぼ同じ曲。入れないものはチェックを外す
   - **ライブとして除外**: 誤判定のものは「含める」にチェック
   - **再生不可で除外** / **プレイリストに入れる曲**: 一覧で確認
4. **プレイリストに出力**:
   - **新しく作る**: 名前の初期値は「<アーティスト名> 全曲（YYYY-MM-DD）」。非公開で作成
   - **既存に追加**: 自分のプレイリストを選ぶと、まだ入っていない曲だけを末尾に追加(新曲が出たときの更新用)

ログアウトボタンで、ブラウザに保存したトークンを削除します(Client ID は残ります)。ログインの有効期間は、Spotify の仕様で**許可した日から6か月**です。期限が切れたらログイン画面に戻るので、もう一度ログインしてください。

---

## 4. 収録ルールと実装の対応

| ルール | 内容 | 実装 |
|---|---|---|
| 1 | 検索して候補から本人を選ぶ | `GET /search?type=artist&limit=10`。候補の作品は「作品を見る」を押したときだけ `GET /artists/{id}/albums?limit=4` で取得 |
| 2 | アルバム・シングル・コンピ・参加作品 | `GET /artists/{id}/albums?include_groups=album,single,compilation,appears_on&limit=10` を `next` が無くなるまで |
| 3 | `artists[]` に本人の ID を含む曲だけ | `rules.js` `buildPlan` 冒頭 |
| 4 | ライブ版の除外と一覧表示 | 曲名・アルバム名に単語の `live`(大文字小文字を区別しない。全角も可)、または「ライブ」「ライヴ」を含むもの。`Alive` などは対象外。誤判定は画面で「含める」にできる |
| 5 | リミックス等は別曲 | ISRC が違えば別曲。曲名の正規化でも括弧内の語は残すので、`曲 (Remix)` と `曲` は別名扱い |
| 6 | ISRC で1曲に | 代表の優先順位: 再生可能 > 本人のアルバム > シングル > コンピ > 参加作品(その作品のアルバム > シングル > コンピ)> リリースが古い方 |
| 7 | ISRC 無しに限り曲名+長さ±2秒で統合 | 曲名は NFKC 正規化・小文字化・記号除去・`(feat. …)` 除去で比較 |
| 8 | 重複候補をチェックボックスで | ISRC が違い、曲名(正規化後)が同じで長さ±2秒。`remix / remaster / edit / inst / ver.` とその日本語表記(リミックス・リマスター・インスト・バージョン)を含む曲は候補にしない |
| 9 | 再生不可の除外と件数 | `GET /tracks` の `is_playable === false`。同じ録音に再生可能な盤があればそちらを残し、全盤が再生不可のときだけ除外 |
| 10 | リリース日順 → ディスク → トラック | 代表に選ばれた盤のリリース日・ディスク番号・トラック番号で並べる |

## 5. 使っている API(2026年12月時点の Personal tier)

| 用途 | エンドポイント | 上限 |
|---|---|---|
| アーティスト検索 | `GET /search` | limit 最大10 |
| 作品一覧 | `GET /artists/{id}/albums` | limit 最大10(全ページ取得) |
| 収録曲 | `GET /albums?ids=`(+ `tracks.next`) | ids 最大20 |
| ISRC・再生可否 | `GET /tracks?ids=` | 50件ずつ(リファレンス上の上限は100だが、ページ間で記載が食い違うため安全側) |
| 自分の情報 | `GET /me` | |
| プレイリスト作成 | `POST /me/playlists`(`public: false` を明示) | |
| 自分のプレイリスト一覧 | `GET /me/playlists` | limit 最大50 |
| プレイリストの中身 | `GET /playlists/{id}/items` | limit 最大100 |
| 曲の追加 | `POST /playlists/{id}/items` | 1回100件 |

- `market=from_token` を付けて、アカウントの国で再生できるかどうか(`is_playable`)を返させています
- 429 エラー: 応答本文の `error.reason` が `"QUOTA_EXCEEDED"` なら自動では再試行せず、画面に知らせます。それ以外(レート制限)は `Retry-After` 秒待って最大5回まで再試行します
- 401 エラー: アクセストークンを更新して1回だけ再試行します。新しい `refresh_token` が返ってきたら必ず上書き保存します

## 6. ローカルで試す(PC)

1. ダッシュボードの Redirect URIs に `http://127.0.0.1:8080/artist-all/` も追加しておく(ループバックアドレスに限り http を使えます。`localhost` は不可)
2. リポジトリ直下で:

   ```bash
   python3 -m http.server 8080 --bind 127.0.0.1
   ```

3. ブラウザで `http://127.0.0.1:8080/artist-all/` を開く(`localhost` ではなく `127.0.0.1`)

## 7. テスト

```bash
node --test artist-all/tests/rules.test.mjs
```

収録ルールの単体テストです(Node.js だけで動きます)。`artist-all/tests/e2e.mjs` は Spotify API を模擬して画面操作を通すテストで、Playwright が入っている環境で使います(アプリの動作には不要)。

## ファイル構成

```
artist-all/
  index.html        画面
  css/style.css     スタイル
  js/main.js        画面制御
  js/auth.js        PKCE 認証・トークン保存
  js/api.js         API 呼び出し共通処理(401/429 の扱い)
  js/collect.js     収集とプレイリスト書き込み
  js/rules.js       収録ルール(通信・画面に依存しない純粋関数)
  tests/            テスト
```
