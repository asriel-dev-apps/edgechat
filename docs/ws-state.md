# WS state（L2 WS inspector）に表示しているもの

右パネルの「WS state」タブは、L2 inspector（生のソケット状態）を可視化したもの。
データ源はすべて Channel Durable Object が把握済みの情報で、`inspect:{on:true}` を
送った購読者にのみ `inspector` イベントとして配信される（`src/channel.ts` の `buildInspector()`）。

## 見方（一瞥で分かるための UI）
- パネルは **Durable Object（チャンネル＝1 DO）** と **接続 sockets（1本単位）** の 2 セクションに分かれる。
- 冒頭に「**sockets は接続数（人数ではない）**」を明示。Members タブの在席人数とは一致しない（タブ/再読込ごとにソケットが増えるため）。
- sockets 数の下に内訳を**色分け**表示: **入室済み（緑）/ idle（橙）/ 未入室（灰）**。
- 各接続カードは状態色の左帯＋状態バッジで、主要情報（名前・状態・地域・msgs・経過）を常時表示。
  詳細（connId・地域・TZ・AS・TLS 等）は**カードをクリックで展開**する。
- `DO state` は live なら緑、推定 hibernating なら橙で表示。

接続の 3 状態の定義:
- **未入室（connecting）**: ソケットは繋がったが `hello` 未送信（`name` が空）。presence(L1) には出ない。
- **idle**: 入室済みだが `now - lastSeen > 60s`。
- **入室済み**: 入室済み・アクティブ。

`inspector` ペイロードの形:

```ts
{
  do:    { channel, socketCount, state, storedMessages, fanOuts },
  conns: [{ connId, name, country, colo, joinedAt, lastSeen, msgs, idle }, ...]
}
```

## DO サマリ（上段の統計）

| 表示 | 元フィールド | 意味 | 取得元 |
|---|---|---|---|
| sockets | `do.socketCount` | この DO が保持中の WebSocket 数 | `ctx.getWebSockets().length` |
| state | `do.state` | DO の状態。push できる＝起きているので常に `awake`。UIは無通信が続くと「awake?(推定:hibernating)」へ | 固定 `"awake"` ＋ クライアント推定 |
| stored | `do.storedMessages` | SQLite に保存中のメッセージ件数（最大 1000 でローテーション） | `SELECT COUNT(*) FROM messages` |
| fan-outs | `do.fanOuts` | これまでの fan-out 送信の累計回数（1メッセージ×受信者数を加算）。hibernation を跨いで保持するため meta テーブルに永続化 | `meta` テーブル |

その下の **hibernation 注記** はサーバー値ではなくクライアント側の推定。
「最後に inspector が更新されてからの経過秒数」で live / 休眠の可能性を表示する。
休眠中の DO はコードを実行できず、自分の休眠を push できない（＝眠っている計器は自分の眠りを実況できない）という制約をそのまま表現している。

## 接続カード（conns、各ソケット1枚）

| 表示 | 元フィールド | 意味 |
|---|---|---|
| 名前 | `name` | hello で受け取った表示名（未入室は "(connecting)"） |
| 地域 | `colo` · `country` | 接続時の `request.cf.colo`（例 NRT/KIX/SIN）と国コード。ローカル dev は `local` / `??` |
| connId | `connId` | ソケット識別子（ULID） |
| msgs | `msgs` | そのソケットが送信したメッセージ数 |
| since | `joinedAt` から算出 | 接続からの経過時間 |
| idle バッジ | `idle` | `now - lastSeen` がしきい値(60s)超で true＝「眠りかけ」の目安 |

さらに接続時の cf スナップショットを詳細行として表示する（存在するフィールドのみ）:

| 行 | 元フィールド | 意味 |
|---|---|---|
| 地域 | `city`, `region` | 都市・地域 |
| TZ | `timezone` | タイムゾーン（IANA 形式） |
| AS | `asOrganization`, `asn` | 接続元ネットワーク（ISP 等。例 "&lt;ISP名&gt; · AS&lt;番号&gt;"） |
| 接続 | `tlsVersion`, `httpProtocol` | TLS バージョン・HTTP プロトコル |

接続カードは `ctx.getWebSockets()` ＋ 各ソケットの `deserializeAttachment()`（ConnMeta）から組み立てる。
cf 情報は接続受理時に `request.cf` から取得し attachment に保存する（hibernation を跨いで保持）。
**IP / User-Agent はプライバシー配慮で取得しない。** 一方で都市・ISP は取得・表示するため、
inspector(L2) は内部情報として公開運用ではアクセス制御必須。ローカル dev でも実接続の cf が入る。

## イベントログ

ライフサイクルイベント（`event` 型）を inspector 購読者にのみ配信し、新しい順に最大60件表示。
現在発火しているのは:

- `connect` — ソケット受理時（connId / colo / country）
- `join` — hello 受領時（name / connId）
- `close` — 切断時（connId / name）

---

# 現在は表示していない情報（あるが未公開 / 取得すれば出せる）

## DO が既に持っているのに出していない
- **`lastSeen`（最終アクティビティの生の時刻）** — idle 判定には使うが値は非表示。「最後の送信からの経過」を出せる。
- **`userId`** — サーバー採番のユーザーID。今は connId のみ表示。
- **inspector 購読状態（`ConnMeta.inspect`）** — どの接続が WS state を見ているか。
- **inspector 購読者数（`this.inspectors.size`）** — 何人が計器を見ているか。

## 取得すれば出せる（DO/プラットフォーム由来）
- **SQLite サイズ** — `ctx.storage.sql.databaseSize`（保存バイト数）。
- **Durable Object の ID** — 実際の DO id（hex）/ 名前。
- **WebSocket の readyState** — 各ソケットの接続状態。
- **WebSocket タグ** — `ctx.getTags(ws)`（今はソケットに tag を付けていないので空）。
- **ping/pong 自動応答の回数** — `setWebSocketAutoResponse` の応答はコード実行を伴わず未計測。
- **接続ごとの送受信バイト / スループット / メッセージレート（時系列）** — 未計測。
- **さらに細かい cf 情報** — postalCode / latitude / longitude / continent / tlsCipher / clientTcpRtt など（`request.cf` に含まれるが未取得）。IP / User-Agent は方針として取得しない。

> 注: city / region / timezone / asOrganization / asn / tlsVersion / httpProtocol は **表示済み**（上記「接続カード」参照）。

## 原理的に出せない / 注意
- **「いま休眠中」のリアルタイム push** — 休眠中の DO はコードを動かせないため不可。最終既知状態＋クライアント推定で代替。
- **`hibernating` イベント** — 概念としては定義しているが、休眠突入の確実なフックが無いため実際には発火していない。
