# 残りのやること（運営者が対応する項目）

コードやテストでは済ませられない作業の一覧です。アカウント・契約・判断が必要なものを集めています。終わったら `[x]` にしてください。

## 1. 公開前に必須

### 法務・表記

- [ ] **運営者名と連絡先を `/set/` に書く**（`public/set/index.html:356` の TODO コメント）。メールアドレスか問い合わせフォームのどちらかを決める
- [ ] **アプリ本体のプライバシーポリシーを作る**。今は `/set/` の事前登録の取扱いしか書いていない。次を含める
  - Clerk のログイン情報、D1 に保存するかるた、R2 に保存する画像・音声
  - **かるたを削除しても、R2 の画像・音声は URL を知っていれば見られる**こと（または削除時に R2 も消す実装を追加する）
  - レート制限用に IP・利用者 ID の HMAC 値を 24 時間保存すること
  - GA4 / GTM の利用と Cookie の扱い
- [ ] **データの保存期間を決める**（かるた、音声、事前登録のメールアドレス）。決めたらプライバシーポリシーと `docs/SERVICE-PLAN.md` §8 に書く
- [ ] **VOICEVOX の音声利用条件を再確認する**（`docs/VOICEVOX-LICENSES.md`、`docs/voicevox-audit.json`）。選べる 37 キャラクターについて、Web サービスでの利用条件とクレジット表記を各規約ページで確認する

### 本番環境の設定（手順は `docs/DEPLOYMENT.md`）

- [ ] 公開ドメインを確定する（今の想定は `https://yondetotte.oshi-katsu.com`）。変える場合は `src/seo.ts` の `SITE_ORIGIN`、canonical・OGP・JSON-LD・sitemap・robots を一緒に直す（`docs/SEO.md`「更新・検証」）
- [ ] Cloudflare で本番の D1（`its-my-karta-db`）と R2（`its-my-karta-media`）、プレビュー用の D1・R2 を作り、`wrangler.jsonc` の ID と合っているか確認する
- [ ] Clerk の Production インスタンスを作り、secret を登録する
  - `npx wrangler secret put CLERK_PUBLISHABLE_KEY`（`pk_live_...`）
  - `npx wrangler secret put CLERK_JWT_KEY`（JWT public key の PEM）
  - `npx wrangler secret put CLERK_AUTHORIZED_PARTIES`（公開 origin。末尾の `/` なし）
  - Clerk 側の許可 origin も同じ値にする
- [ ] `npx wrangler secret put RATE_SALT` に長いランダム文字列を入れる（未設定でも動くが推奨）
- [ ] リモート D1 に migration を当てる：`npm run db:migrate:remote`（`0002_set_requests.sql`、`0003_set_request_hits.sql` を含む）
- [ ] Workers Builds を使う場合、ビルド環境変数 `NODE_VERSION=26.13.1` とビルド・デプロイコマンドを設定する。API トークンに D1 migration の権限を付ける
- [ ] プレビュー用に Clerk のテスト用キーを `wrangler preview base-config secret put` で登録する
- [ ] カスタムドメインで HSTS を有効にする（Cloudflare の SSL/TLS → Edge Certificates）。サブドメインを含めるか、preload に出すかは決めてから

### 公開後すぐの確認（`docs/DEPLOYMENT.md` §5）

- [ ] Clerk でログイン・ログアウトできる
- [ ] おためし札を作ってクラウド保存し、別のブラウザで復元できる
- [ ] ログインしていないブラウザから招待 URL で参加し、対戦を最後まで遊べる
- [ ] 終わった招待 URL で参加できず、ライブラリのかるたは残っている
- [ ] 録音した音声をアップロードし、対戦で再生できる

## 2. 公開後に行うこと

### 検索・計測

- [ ] Google Search Console で所有権を確認する（`docs/SEO.md`「公開後に行うこと」）
- [ ] サイトマップ `https://yondetotte.oshi-katsu.com/sitemap.xml` を送信し、トップページを URL 検査する
- [ ] リッチリザルトテストで構造化データを、SNS の共有プレビューで OGP 画像を確認する
- [ ] GTM / GA4 を設定する（`docs/ANALYTICS.md`）
- [ ] 印刷シートを開いた回数と読み上げ係モードの開始回数を GTM のカスタムイベントで計測する（`docs/SERVICE-PLAN.md` §6 で未計測のまま）
- [ ] 2〜4 週間後に検索順位と CTR を見て、title・description・見出しを見直す

### 任意の音声生成（使う場合だけ）

- [ ] VOICEVOX 生成：認証付き HTTPS エンジンを用意し、`VOICEVOX_ENGINE_URL` と `VOICEVOX_API_KEY` を secret に入れる
- [ ] ブラウザ内の音声生成（WASM）：本番モデルの利用条件を確認して `.cache/tts/approval.json` を作り、`node scripts/install-tts.mjs --model --remote --confirm-production-upload` で配置する（`docs/WASM-TTS.md`）。公開テスト用モデルは本番に置かない
- [ ] 本番モデルで日本語の読み・品質・速度・メモリ使用量を確かめる

## 3. 物理カルタ販売の準備（事前登録の結果を見てから）

判断の目安は `docs/SERVICE-PLAN.md` §6：事前登録 100 件、うち印刷セット希望 50 件。

- [ ] 事前登録の件数・希望プラン・希望部数を確認する（`docs/SERVICE-PLAN.md` §8 のコマンド）
- [ ] 印刷会社（イチカル、グランデザインなど）に問い合わせる（§4-1）
  - 最新の価格・納期
  - 継続発注の条件：請求書払い、利用者の住所へ直送できるか、販売してよいか
  - 著作権の規約と、素材の権利確認の責任分担（契約に入れる）
- [ ] 見積もりで §4 の原価の仮置きを置き換え、販売価格を決める（1 部ずつなら 9,800 円以上が目安）
- [ ] 発注先のテンプレートに合わせた入稿 PDF を作る（札の大きさが印刷シートの 52×73mm と違う）
- [ ] 試作を 1 セット注文して、QR 読み取りと音声再生を確かめる
- [ ] NFC シールを小ロットで作れる業者を調べる（§4-1 で未調査）
- [ ] 販売前に法務を整える（§5）
  - 特定商取引法に基づく表記を作る。住所・電話番号を「請求があれば遅滞なく開示」にするか決める
  - 価格は税込の総額で表示し、送料・制作日数・キャンセル条件を申込ボタンの近くに書く
  - 印刷前の権利確認チェック（他人の肖像・キャラクター・ロゴは受け付けない）
  - 物理商品に使えない VOICEVOX 音声をセット注文で選べないようにする。クレジットを箱か説明書に印刷する
- [ ] 決済（Stripe など）と注文フローを作る（Phase 2）

## 4. 保留中

- [ ] 読み上げスピーカーの同梱（Phase 3）：microSD 再生の既製品を探す。PSE・電波法・電池表示の適合証明を調達先から取る

## 5. 任意のコード改善（レビューで指摘、減点なし）

- [ ] `saveCloud` で、応答に `saved.id` がない場合はエラーにする（`public/app.js`）
- [ ] Clerk のキーが不正なとき、Clerk の英語のエラーメッセージがそのまま出るので日本語にする
