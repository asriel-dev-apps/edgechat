// WebSocket メッセージプロトコルと内部データモデルの型定義。

// 接続時の cf スナップショット。
// IP / User-Agent はプライバシー配慮で取得しない。ローカル dev では一部が undefined。
export type CfInfo = {
  city?: string;
  region?: string;
  timezone?: string;
  asOrganization?: string;
  asn?: number;
  tlsVersion?: string;
  httpProtocol?: string;
};

// 接続ごとのメタデータ（WebSocket attachment）。
// hibernation を跨いで保持するため serializeAttachment に格納する。
export type ConnMeta = {
  connId: string; // ソケット識別子
  userId: string; // サーバー採番のユーザー ID
  clientId?: string; // クライアント安定 ID（入室時 dedup 用。hello で受領）
  name: string; // 表示名（hello 受領後にセット。未入室は ""）
  country: string; // request.cf.country
  colo: string; // request.cf.colo（例: NRT）
  joinedAt: number; // epoch ms
  lastSeen: number; // 最終アクティビティ
  msgs: number; // 送信メッセージ数
  // inspector 購読状態。hibernation 復帰後も購読を復元するため attachment に含める。
  inspect: boolean;
} & CfInfo;

// DO 内 SQLite の messages 行の API 表現（camelCase）。
export type StoredMessage = {
  id: string;
  userId: string;
  name: string;
  text: string;
  ts: number;
};

// SQLite の生行（snake_case）。
export type MessageRow = {
  id: string;
  user_id: string;
  name: string;
  text: string;
  ts: number;
};

// presence（在席メンバー一覧）の 1 メンバー。
export type Member = { userId: string; name: string; online: boolean };

// inspector（接続状態の可視化）が表示する接続カード。
export type InspectorConn = {
  connId: string;
  userId: string; // アバター色のシード（メッセージ/メンバーと一致させる）
  name: string;
  country: string;
  colo: string;
  joinedAt: number;
  lastSeen: number;
  msgs: number;
  idle: boolean;
} & CfInfo;

// inspector が表示する DO サマリ。
export type InspectorDO = {
  channel: string;
  socketCount: number;
  state: "awake"; // push できるのは稼働中のみなので常に awake
  storedMessages: number;
  fanOuts: number;
};

// クライアント → サーバー
export type ClientMsg =
  | { type: "hello"; name: string; clientId?: string; token?: string }
  | { type: "send"; text: string }
  | { type: "history"; before?: string; limit?: number }
  | { type: "inspect"; on: boolean }
  | { type: "close"; connId: string } // 指定接続を手動クローズ
  | { type: "closeAll" } // 要求元以外の全接続を手動クローズ
  | { type: "ping" }; // keepalive（自動応答対象）

// サーバー → クライアント
export type ServerMsg =
  | { type: "welcome"; connId: string; userId: string; channel: string }
  | ({ type: "message" } & StoredMessage)
  | { type: "history"; messages: StoredMessage[] }
  | { type: "presence"; members: Member[] }
  | { type: "inspector"; do: InspectorDO; conns: InspectorConn[] }
  | { type: "event"; kind: string; detail?: unknown; ts: number }
  | { type: "error"; code: string; message: string }
  | { type: "pong" };
