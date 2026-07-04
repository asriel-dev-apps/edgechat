# EdgeChat ⚡

Discord風リアルタイムチャット ＋ WebSocket状態の可視化（学習用計器つき）。
Cloudflare Workers / Durable Objects（SQLite, WebSocket Hibernation）/ 静的アセットで構築。

> 設計の核: **1 チャンネル = 1 Durable Object**。同じチャンネル ID は常に同一インスタンスへ集約され、
> メッセージ順序が保証され、接続一覧（可視化の元データ）が 1 箇所に集まる。

## 特徴

- **リアルタイムチャット**: 送信 → 全参加者へ即時 fan-out、SQLite に履歴保持（ローテーション）。
- **L1 presence**: 誰がオンラインか（Discord 的メンバー一覧）。
- **L2 WS inspector**: 各ソケットの id・地域(colo/country)・接続時刻・送信数など生の接続状態。
- **WebSocket Hibernation**: 待機中は実行時間課金が発生しない（`acceptWebSocket` + `serializeAttachment`）。
- ping/pong は `setWebSocketAutoResponse` で DO を起こさず自動応答。

## 構成

```
src/
  index.ts     Worker（Hono ルーター）: /ws/:channel を DO へ転送、/api/channels
  channel.ts   ChannelDurableObject: 接続保持・SQLite保存・fan-out・presence・inspector
  types.ts     プロトコル/データモデルの型
  ulid.ts      時系列ソート可能 ID
  util.ts      チャンネル名の正規化
public/        静的フロント（チャットUI + 計器UI）
test/          vitest（@cloudflare/vitest-pool-workers）
```

## 開発

```bash
npm install
npm run cf-typegen   # wrangler types で worker-configuration.d.ts を生成
npm run dev          # http://localhost:8787
npm run typecheck
npm test
```

ローカル dev では `request.cf` が無いため、inspector の地域は `colo=local / country=??` と表示される
（本番のエッジでは実際の colo/country が出る）。

## デプロイ

```bash
npx wrangler login
npx wrangler secret put GATE_PASSWORD   # アクセスゲートのパスワードを設定（下記）
npm run deploy
```

Workers Free プランの範囲で動作（待機中は Hibernation で無課金、効くのはメッセージ頻度）。

### アクセスゲート（非公開化）

`GATE_PASSWORD`（Worker secret）を設定すると、**パスワードを知っている人だけ**が閲覧できる。
静的アセット・WebSocket・API すべてがゲート対象（`assets.run_worker_first: true`）。未ログインは
`/login` にリダイレクトされ、正しいパスワードで HttpOnly Cookie（HTTPS では Secure）が発行される。

- **重要**: `GATE_PASSWORD` が**未設定だとゲート無効＝公開**になる。非公開にしたい場合は必ず
  `wrangler secret put GATE_PASSWORD` を実行すること。
- ローカル `npm run dev` は既定でゲート無効（開発の便宜）。ローカルでゲートを試すには
  `npx wrangler dev --var GATE_PASSWORD:任意のパス` で起動する。
- 共有パスワード方式のため、本人ごとの認証が必要なら独自ドメイン＋Cloudflare Access への移行を推奨。

## プロトコル（要約）

クライアント → サーバー: `hello` / `send` / `history` / `inspect` / `ping`
サーバー → クライアント: `welcome` / `message` / `history` / `presence` / `inspector` / `event` / `error` / `pong`

## 既知の制約

- 休眠中の DO はコードを実行できないため「リアルタイムに hibernation 状態を push」はできない。
  inspector の状態は「最後に起きていた時点のスナップショット＋次に起きた時の更新」。
  UI は最後の更新からの経過時間で休眠を**推定表示**する（眠っている計器は自分の眠りを実況できない）。
- デプロイ時は全 WebSocket が切断される → クライアントは指数バックオフで自動再接続。
- inspector(L2) は内部情報を含む。公開運用ではアクセス制御を推奨。
