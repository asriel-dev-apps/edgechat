import { DurableObject } from "cloudflare:workers";
import { ulid } from "./ulid";
import { normalizeChannel } from "./util";
import type {
  ClientMsg,
  ConnMeta,
  InspectorConn,
  Member,
  MessageRow,
  ServerMsg,
  StoredMessage,
} from "./types";

const MAX_MESSAGES = 1000; // 履歴ローテーション上限
const MAX_TEXT = 2000; // メッセージ長上限（スパム対策）
const MAX_NAME = 32;
const RATE_WINDOW = 3_000; // レート制御ウィンドウ
const RATE_MAX = 8; // ウィンドウ内の最大 send 数
const IDLE_MS = 60_000; // この時間 無通信なら inspector で idle 表示

// keepalive の ping/pong。setWebSocketAutoResponse で自動応答し、
// hibernation を起こさずに接続を維持する（無課金）。
const PING = JSON.stringify({ type: "ping" });
const PONG = JSON.stringify({ type: "pong" });

/**
 * チャンネル = 1 Durable Object。
 * 全 WebSocket 接続を保持し、メッセージを SQLite に保存して全員へ fan-out。
 * WebSocket Hibernation API を使い、待機中は無課金。
 */
export class ChannelDurableObject extends DurableObject<Env> {
  // メモリ上の状態（hibernation で失われ得るため、復帰時に再構築する）
  private sessions = new Map<WebSocket, ConnMeta>();
  private inspectors = new Set<WebSocket>();
  private sendLog = new Map<WebSocket, number[]>(); // レート制御（揮発でよい）
  private channelName = "general";
  private fanOuts = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // keepalive: クライアントの ping に hibernation を起こさず pong を自動応答。
    // 待機中の DO は休眠したまま課金されない（無料の Hibernation 構成）。
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(PING, PONG),
    );

    // スキーマ初期化は constructor 内・blockConcurrencyWhile で 1 度だけ。
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id      TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          name    TEXT NOT NULL,
          text    TEXT NOT NULL,
          ts      INTEGER NOT NULL
        );
      `);
      this.ctx.storage.sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);`,
      );
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );
      `);

      // hibernation 復帰: 既存ソケットの attachment からメモリ状態を再構築。
      for (const ws of this.ctx.getWebSockets()) {
        const meta = ws.deserializeAttachment() as ConnMeta | null;
        if (!meta) continue;
        this.sessions.set(ws, meta);
        if (meta.inspect) this.inspectors.add(ws);
      }
      // 復帰しても失われない値は meta テーブルから読み戻す。
      this.channelName = this.readMeta("channel") ?? this.channelName;
      this.fanOuts = Number(this.readMeta("fanOuts") ?? "0") || 0;
    });
  }

  // ── 接続確立。Worker から Upgrade リクエストが転送されてくる。
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected websocket upgrade", { status: 426 });
    }

    // 転送元の URL から決定的にチャンネル名を導出（Worker の getByName と一致）。
    const path = new URL(request.url).pathname.split("/").filter(Boolean);
    this.channelName = normalizeChannel(
      decodeURIComponent(path[path.length - 1] ?? "general"),
    );
    this.writeMeta("channel", this.channelName);

    // 地域は接続時の cf から取得。ローカル dev では cf 不在 → フォールバック。
    const cf = request.cf;
    const colo = (cf?.colo as string | undefined) ?? "local";
    const country = (cf?.country as string | undefined) ?? "??";
    // 追加の cf 情報。IP/UA は取得しない。
    const cfInfo = {
      city: cf?.city as string | undefined,
      region: cf?.region as string | undefined,
      timezone: cf?.timezone as string | undefined,
      asOrganization: cf?.asOrganization as string | undefined,
      asn: cf?.asn as number | undefined,
      tlsVersion: cf?.tlsVersion as string | undefined,
      httpProtocol: cf?.httpProtocol as string | undefined,
    };

    const { 0: client, 1: server } = new WebSocketPair();
    // Hibernation 対応の受け方（acceptWebSocket で受理）。
    this.ctx.acceptWebSocket(server);

    const now = Date.now();
    const meta: ConnMeta = {
      connId: ulid(),
      userId: ulid(),
      name: "",
      country,
      colo,
      ...cfInfo,
      joinedAt: now,
      lastSeen: now,
      msgs: 0,
      inspect: false,
    };
    this.persist(server, meta);
    this.emitEvent("connect", { connId: meta.connId, colo, country });

    return new Response(null, { status: 101, webSocket: client });
  }

  // ── メッセージ処理
  override async webSocketMessage(
    ws: WebSocket,
    raw: string | ArrayBuffer,
  ): Promise<void> {
    const meta = this.sessions.get(ws);
    if (!meta) return;

    let msg: ClientMsg;
    try {
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      msg = JSON.parse(text) as ClientMsg;
    } catch {
      return this.sendError(ws, "bad_json", "invalid JSON");
    }

    switch (msg.type) {
      case "ping":
        // 通常は setWebSocketAutoResponse が処理する保険のフォールバック。
        meta.lastSeen = Date.now();
        this.persist(ws, meta);
        return void ws.send(PONG);
      case "hello":
        return this.onHello(ws, meta, msg.name, msg.clientId);
      case "send":
        return this.onSend(ws, meta, msg.text);
      case "history":
        return this.onHistory(ws, msg.before, msg.limit);
      case "inspect":
        return this.onInspect(ws, meta, msg.on);
      case "close":
        return this.onCloseConn(msg.connId);
      case "closeAll":
        return this.onCloseAll(ws);
      default:
        return this.sendError(ws, "bad_type", "unknown message type");
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.cleanup(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.cleanup(ws);
  }

  // ── ハンドラ ──────────────────────────────────────────────

  private onHello(
    ws: WebSocket,
    meta: ConnMeta,
    rawName: string,
    clientId?: string,
  ): void {
    const name = this.sanitizeName(rawName);
    if (!name) return this.sendError(ws, "bad_name", "name required");

    // 入室時 dedup: 同じ clientId を持つ旧ソケット（自分以外）を閉じる。
    // 「リロードで残った旧ソケット」を入室処理内で即時除去（背景コスト無し）。
    // 別タブ/別ブラウザは別 clientId なので共存する。
    if (clientId) {
      for (const ws2 of this.ctx.getWebSockets()) {
        const mm = this.sessions.get(ws2);
        if (ws2 !== ws && mm && mm.clientId && mm.clientId === clientId) {
          this.emitEvent("replaced", { connId: mm.connId, name: mm.name });
          try {
            ws2.close(4000, "replaced by new session");
          } catch {
            /* noop */
          }
          this.cleanup(ws2);
        }
      }
      meta.clientId = clientId;
    }

    meta.name = name;
    meta.lastSeen = Date.now();
    this.persist(ws, meta);

    this.sendTo(ws, {
      type: "welcome",
      connId: meta.connId,
      userId: meta.userId,
      channel: this.channelName,
    });
    // 入室時に直近履歴を自動配信（UX）。古い履歴は history でページング。
    this.sendTo(ws, { type: "history", messages: this.recent(50) });

    this.broadcastPresence(); // 入退室で presence を再計算・配信
    this.emitEvent("join", { connId: meta.connId, name });
    this.pushInspector();
  }

  private onSend(ws: WebSocket, meta: ConnMeta, rawText: string): void {
    if (!meta.name) return this.sendError(ws, "no_hello", "send hello first");
    const text = this.sanitizeText(rawText);
    if (!text) return this.sendError(ws, "empty", "empty message");
    if (text.length > MAX_TEXT) {
      return this.sendError(ws, "too_long", `max ${MAX_TEXT} chars`);
    }
    if (!this.allowSend(ws)) {
      return this.sendError(ws, "rate_limited", "slow down");
    }

    const m: StoredMessage = {
      id: ulid(),
      userId: meta.userId,
      name: meta.name,
      text,
      ts: Date.now(),
    };

    // 永続化してから fan-out（DO は単一スレッドなので順序保証）。
    this.ctx.storage.sql.exec(
      "INSERT INTO messages (id, user_id, name, text, ts) VALUES (?, ?, ?, ?, ?)",
      m.id,
      m.userId,
      m.name,
      m.text,
      m.ts,
    );
    this.rotate();

    meta.msgs += 1;
    meta.lastSeen = Date.now();
    this.persist(ws, meta);

    const n = this.broadcast({ type: "message", ...m });
    this.fanOuts += n;
    this.writeMeta("fanOuts", String(this.fanOuts));

    this.pushInspector();
  }

  private onHistory(ws: WebSocket, before?: string, limit?: number): void {
    const lim = Math.min(Math.max(limit ?? 50, 1), 200);
    const rows = before
      ? this.ctx.storage.sql
          .exec<MessageRow>(
            "SELECT id, user_id, name, text, ts FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?",
            before,
            lim,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<MessageRow>(
            "SELECT id, user_id, name, text, ts FROM messages ORDER BY id DESC LIMIT ?",
            lim,
          )
          .toArray();
    // 古い→新しい順（時系列）に整えて返す。
    const messages = rows.map(this.rowToMsg).reverse();
    this.sendTo(ws, { type: "history", messages });
  }

  private onInspect(ws: WebSocket, meta: ConnMeta, on: boolean): void {
    meta.inspect = on;
    this.persist(ws, meta);
    if (on) {
      this.inspectors.add(ws);
      this.sendTo(ws, this.buildInspector());
    } else {
      this.inspectors.delete(ws);
    }
  }

  // 手動クローズ（個別）: connId 一致のソケットを閉じる。
  // 注意: close/closeAll は任意接続を切断できる強力な操作。inspector と同様、
  // 公開時はアクセス制御が前提（本アプリは GATE_PASSWORD ゲートで保護）。
  private onCloseConn(connId: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      const m = this.sessions.get(ws);
      if (m && m.connId === connId) {
        this.emitEvent("killed", { connId });
        try {
          ws.close(4000, "closed by user");
        } catch {
          /* noop */
        }
        this.cleanup(ws);
        return;
      }
    }
  }

  // 手動クローズ（一括）: 要求元 except を除く全接続を閉じる。
  private onCloseAll(except: WebSocket): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const m = this.sessions.get(ws);
      if (!m) continue;
      this.emitEvent("killed", { connId: m.connId });
      try {
        ws.close(4000, "closed by user");
      } catch {
        /* noop */
      }
      this.cleanup(ws);
    }
  }

  private cleanup(ws: WebSocket): void {
    // 手動クローズの cleanup と後続 webSocketClose による二重 presence 配信を防ぐ。
    if (!this.sessions.has(ws)) return;
    const meta = this.sessions.get(ws);
    this.sessions.delete(ws);
    this.inspectors.delete(ws);
    this.sendLog.delete(ws);
    this.broadcastPresence();
    this.emitEvent("close", { connId: meta?.connId, name: meta?.name });
    this.pushInspector();
  }

  // ── 配信ヘルパ ────────────────────────────────────────────

  /** 全ソケットへ送信。送信できた数（= fan-out 数）を返す。 */
  private broadcast(payload: ServerMsg, except?: WebSocket): number {
    const data = JSON.stringify(payload);
    let n = 0;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(data);
        n += 1;
      } catch {
        // 送信失敗（切断途中など）は無視。
      }
    }
    return n;
  }

  // presence: 在席メンバー一覧を全員へ配信（userId で重複排除）。
  private broadcastPresence(): void {
    const map = new Map<string, Member>();
    for (const ws of this.ctx.getWebSockets()) {
      const m = this.sessions.get(ws);
      if (!m || !m.name) continue; // hello 前の接続は presence に出さない
      map.set(m.userId, { userId: m.userId, name: m.name, online: true });
    }
    this.broadcast({ type: "presence", members: [...map.values()] });
  }

  // inspector: 購読者にのみ生の接続状態を配信。
  private buildInspector(): ServerMsg {
    const now = Date.now();
    // sessions（追跡中の接続）基準で構築。close/dedup した直後は getWebSockets()
    // にまだ残る場合があるが、cleanup で sessions から削除済みなので即座に一覧から消える。
    const conns: InspectorConn[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const m = this.sessions.get(ws);
      if (!m) continue; // reap 済み / close 完了待ちは表示しない
      conns.push({
        connId: m.connId,
        userId: m.userId,
        name: m.name || "(connecting)",
        country: m.country,
        colo: m.colo,
        city: m.city,
        region: m.region,
        timezone: m.timezone,
        asOrganization: m.asOrganization,
        asn: m.asn,
        tlsVersion: m.tlsVersion,
        httpProtocol: m.httpProtocol,
        joinedAt: m.joinedAt,
        lastSeen: m.lastSeen,
        msgs: m.msgs,
        idle: now - m.lastSeen > IDLE_MS,
      });
    }
    return {
      type: "inspector",
      do: {
        channel: this.channelName,
        socketCount: conns.length,
        // push できるのは稼働中のみなので、push 時点の state は常に awake。
        state: "awake",
        storedMessages: this.messageCount(),
        fanOuts: this.fanOuts,
      },
      conns,
    };
  }

  private pushInspector(): void {
    if (this.inspectors.size === 0) return;
    const data = JSON.stringify(this.buildInspector());
    for (const ws of this.inspectors) {
      try {
        ws.send(data);
      } catch {
        /* noop */
      }
    }
  }

  // event: ライフサイクルイベントは inspector 購読者にのみ配信。
  private emitEvent(kind: string, detail?: unknown): void {
    if (this.inspectors.size === 0) return;
    const data = JSON.stringify({
      type: "event",
      kind,
      detail,
      ts: Date.now(),
    } satisfies ServerMsg);
    for (const ws of this.inspectors) {
      try {
        ws.send(data);
      } catch {
        /* noop */
      }
    }
  }

  // ── SQLite ヘルパ ─────────────────────────────────────────

  private recent(n: number): StoredMessage[] {
    const rows = this.ctx.storage.sql
      .exec<MessageRow>(
        "SELECT id, user_id, name, text, ts FROM messages ORDER BY id DESC LIMIT ?",
        n,
      )
      .toArray();
    return rows.map(this.rowToMsg).reverse();
  }

  private rotate(): void {
    // 直近 MAX_MESSAGES 件のみ保持。
    this.ctx.storage.sql.exec(
      "DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT ?)",
      MAX_MESSAGES,
    );
  }

  private messageCount(): number {
    return this.ctx.storage.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM messages")
      .one().c;
  }

  private readMeta(k: string): string | null {
    const row = this.ctx.storage.sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)
      .toArray()[0];
    return row?.v ?? null;
  }

  private writeMeta(k: string, v: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      k,
      v,
    );
  }

  private rowToMsg = (r: MessageRow): StoredMessage => ({
    id: r.id,
    userId: r.user_id,
    name: r.name,
    text: r.text,
    ts: r.ts,
  });

  // ── 入力ヘルパ ────────────────────────────────────────────

  private persist(ws: WebSocket, meta: ConnMeta): void {
    // 復帰に備えて attachment に保存し、メモリにも反映。
    ws.serializeAttachment(meta);
    this.sessions.set(ws, meta);
  }

  private sendTo(ws: WebSocket, payload: ServerMsg): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      /* noop */
    }
  }

  private sendError(ws: WebSocket, code: string, message: string): void {
    this.sendTo(ws, { type: "error", code, message });
  }

  // 制御文字を除去して長さ制限（XSS/スパム対策の一次防御）。
  private sanitizeName(s: string): string {
    return String(s ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, MAX_NAME);
  }

  private sanitizeText(s: string): string {
    return String(s ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, MAX_TEXT);
  }

  // 簡易レート制御（揮発: hibernation でリセットされても可）。
  private allowSend(ws: WebSocket): boolean {
    const now = Date.now();
    const recent = (this.sendLog.get(ws) ?? []).filter(
      (t) => now - t < RATE_WINDOW,
    );
    if (recent.length >= RATE_MAX) {
      this.sendLog.set(ws, recent);
      return false;
    }
    recent.push(now);
    this.sendLog.set(ws, recent);
    return true;
  }
}
