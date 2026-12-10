# SEOと共有表示

公開サイトの正規URLは `https://yondetotte.oshi-katsu.com/`。公開中の紹介ページはトップページと物理かるたセットの事前登録ページ（`/set/`）の2件で、ログイン後の編集データや期限付き対戦URLはサイトマップに載せません。

## 実装

- 日本語のtitle・description、canonical、OGP、X/Twitterカード、favicon、Apple用アイコン
- `WebSite`と`WebApplication`のJSON-LD。架空の評価・価格・利用者数は記載しません
- JavaScriptなしでも読める遊び方・FAQと見出し構造
- `/sitemap.xml`は正規URLのみ。`/robots.txt`にSitemapを記載しAPIを除外
- `?room=...`はWorkerがHTTP `X-Robots-Tag: noindex, nofollow`とHTMLのrobotsメタタグを設定。ブラウザJavaScriptに依存しません
- 本番origin以外（workers.devのプレビュー、ローカル等）はnoindex、robotsもクロール拒否
- `/index.html`から`/`へ308リダイレクト。招待用クエリは保持します
- Workerが返すHTMLページには`X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`、`Permissions-Policy`（マイクのみ自サイト許可）、`Content-Security-Policy`を付与します（`src/seo.ts`の`contentSecurityPolicy`）。CSPは`default-src 'self'`を基本に、必要な外部だけを許可します
  - `script-src`: 自サイト、Clerk Frontend API（公開キーから求めたホストだけ。本番はカスタムドメイン、開発は`*.clerk.accounts.dev`の個別ホスト）、Clerkのボット対策用`https://challenges.cloudflare.com`。`'unsafe-inline'`と`'unsafe-eval'`は許可しません
  - `style-src`: 自サイト、`'unsafe-inline'`（Clerkが挿入するスタイルのため）、`https://fonts.googleapis.com`。`font-src`は`https://fonts.gstatic.com`
  - `img-src`: 自サイト、`data:`、`blob:`、`https://img.clerk.com`。`media-src`: 自サイト、`data:`、`blob:`
  - `connect-src`: 自サイト、`data:`と`blob:`（画像・録音を`fetch()`で読み出してからアップロードするため）、同じホストの`wss:`（対戦ルーム）、Clerk Frontend API。`worker-src`: 自サイト、`blob:`。`frame-src`: Turnstileのみ（Clerk未設定なら`'none'`）
  - `frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'`
  - インラインのJavaScriptは置きません。Google Fontsの非同期読み込みは`onload`属性をやめ、`/font-swap.js`が`link[data-font-swap]`を`rel="stylesheet"`に切り替えます。`/set/`のフォーム処理は`/set/form.js`です。JSON-LDの`<script type="application/ld+json">`は実行されないので対象外です
  - CSPはHTMLだけに付けます。TTSのモジュールWorker（`/tts-worker.js`）はWASMを使うため、文書用のポリシーを付けません
- Workerを通らない静的ファイル（`/app.js`、`/style.css`、画像、未知のパスで返す`404.html`）は`public/_headers`で`nosniff`、`Referrer-Policy`、厳しいCSP（`default-src 'none'`、スクリプトなし、`frame-ancestors 'none'`）を付けます。WASMを使うTTSのWorkerスクリプト（`/tts-worker.js`、`/vendor/*`）だけはCSPを外します。指紋つきでないアイコン・OGP画像・`site.webmanifest`は`Cache-Control: public, max-age=86400`、HTML・JS・CSSは既定の再検証のままです。APIのJSONにも`nosniff`を付けます
- `/set/`の事前登録フォームはJavaScriptなしでも送れます。`action="/api/set-requests" method="post"`で送ると、Workerが`application/x-www-form-urlencoded`をJSONと同じ検証・Originチェック・回数制限・honeypotで受け付けます。成功時は`303`で`/set/?registered=1#register`へ戻し、結果をHTMLRewriterで埋め込みます。エラー時は`/set/`のHTMLをそのまま返し（入力の誤りは400、大きすぎる送信は413、回数制限は429）、フォーム冒頭の警告欄にメッセージを入れて`autofocus`で表示位置まで移動し、入力した値（メールアドレス、選択肢、500字までのひと言、同意）を埋め戻します。どちらも`noindex`・`no-store`です
- フォントのCSS `@import`をやめ、headでpreconnectと`display=swap`付きstylesheetを読み込み

招待URLはrobots.txtでクロール拒否にしていません。検索エンジンがHTTPのnoindexを読めるようにするためです。noindexはアクセス制御ではありません。かるたの所有権は既存のClerk認証とD1の所有者検証で保護します。

## 公開後に行うこと

1. この変更を含めてCloudflareへデプロイします。HTML用のnoindexはWorkerルーティングも必要なので、静的ファイルだけをアップロードしないでください。
2. Google Search ConsoleでドメインまたはURLプレフィックスの所有権を確認します。所有権確認用の値は本リポジトリでは発行できません。
3. Search Consoleのサイトマップに `https://yondetotte.oshi-katsu.com/sitemap.xml` を送信します。
4. URL検査でトップページの公開URLをテストし、必要に応じてインデックス登録をリクエストします。招待URLは登録対象にしません。
5. リッチリザルトテストやSchema Markup Validatorで構造化データ、SNSの共有プレビューで画像を確認します。

検索エンジンへの登録・順位やリッチリザルト表示は保証されません。GA4はアクセス計測であり、Search Consoleへの登録とは別です。公開環境での検索登録は所有者が上記の確認を行ってください。

## 更新・検証

サイトのURLを変更する場合は、`src/seo.ts`の`SITE_ORIGIN`、HTMLのcanonical/OGP/JSON-LD、sitemap、robotsを一緒に変更します。公開ページを追加した場合だけsitemapへ追記してください。最終更新日は偽装せず、現在は`lastmod`を省略しています。

OGP画像は`public/og-image.svg`が編集用、`public/og-image.png`がSNS向けの1200×630 PNGです。SVGとfaviconの変更後は、Chromiumを導入した開発環境で `npm run seo:images` を実行してPNGをコミットします。CloudflareのビルドでChromiumを起動する必要はありません。

`npm run test:seo`は実ローカルWorkerでレスポンス・noindex・XML・メタデータを確認し、Chromiumでモバイル表示、FAQ、JavaScript無効時のコンテンツと事前登録、主要ページでCSP違反がないこと、PNGの寸法も検証します。Search Consoleや実SNSへの公開送信はしません。
