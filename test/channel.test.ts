import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect, afterEach } from "vitest";
import type { ChannelDurableObject } from "../src/channel";

// ── WebSocket テストヘルパ ──
const opened: WebSocket[] = [];

async function connect(channel: string): Promise<WebSocket> {
  const res = await SELF.fetch(`https://edgechat.test/ws/${channel}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  opened.push(ws);
  return ws;
}

// 条件に合致する最初のメッセージを待つ（リスナは同期的に登録）。
function waitFor(
  ws: WebSocket,
  pred: (msg: any) => boolean,
  timeoutMs = 3000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", handler as EventListener);
      reject(new Error("waitFor timeout"));
    }, timeoutMs);
    const handler = (ev: MessageEvent) => {
      let msg: any;
      try {
        msg = JSON.parse(ev.data as string);
      } catch {
        return;
      }
      if (pred(msg)) {
        clearTimeout(timer);
        ws.removeEventListener("message", handler as EventListener);
        resolve(msg);
      }
    };
    ws.addEventListener("message", handler as EventListener);
  });
}

const ofType = (t: string) => (m: any) => m.type === t;

async function hello(ws: WebSocket, name: string) {
  const welcome = waitFor(ws, ofType("welcome"));
  ws.send(JSON.stringify({ type: "hello", name }));
  return welcome;
}

// clientId 付き hello（入室時 dedup の検証用）。
async function helloWith(ws: WebSocket, name: string, clientId: string) {
  const welcome = waitFor(ws, ofType("welcome"));
  ws.send(JSON.stringify({ type: "hello", name, clientId }));
  return welcome;
}

// ソケットの close イベントを待つ（手動クローズ/ dedup の検証用）。
function waitClose(ws: WebSocket, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("waitClose timeout")),
      timeoutMs,
    );
    ws.addEventListener("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function sendAndEcho(ws: WebSocket, text: string) {
  const echo = waitFor(ws, (m) => m.type === "message" && m.text === text);
  ws.send(JSON.stringify({ type: "send", text }));
  return echo;
}

afterEach(() => {
  for (const ws of opened.splice(0)) {
    try {
      ws.close();
    } catch {
      /* noop */
    }
  }
});

describe("EdgeChat Worker", () => {
  it("GET /api/channels がチャンネル一覧を返す", async () => {
    const res = await SELF.fetch("https://edgechat.test/api/channels");
    expect(res.status).toBe(200);
    const body = await res.json<{ channels: string[] }>();
    expect(Array.isArray(body.channels)).toBe(true);
    expect(body.channels).toContain("general");
  });

  // 受け入れ基準 #1
  it("同一チャンネルの2クライアントへ即時 fan-out し、順序が一致する", async () => {
    const a = await connect("room1");
    const b = await connect("room1");
    await hello(a, "alice");
    await hello(b, "bob");

    const got1 = waitFor(b, (m) => m.type === "message" && m.text === "first");
    a.send(JSON.stringify({ type: "send", text: "first" }));
    const m1 = await got1;
    expect(m1.name).toBe("alice");

    const got2 = waitFor(b, (m) => m.type === "message" && m.text === "second");
    a.send(JSON.stringify({ type: "send", text: "second" }));
    const m2 = await got2;

    // ULID は時系列ソート可能 → 送信順 = id 昇順。
    expect(m1.id < m2.id).toBe(true);
  });

  // 受け入れ基準 #2
  it("入室で presence が全員へ更新配信される", async () => {
    const a = await connect("room2");
    await hello(a, "alice");

    const presence2 = waitFor(
      a,
      (m) => m.type === "presence" && m.members.length === 2,
    );
    const b = await connect("room2");
    await hello(b, "bob");

    const pres = await presence2;
    const names = pres.members.map((x: any) => x.name).sort();
    expect(names).toEqual(["alice", "bob"]);
    expect(pres.members.every((x: any) => x.online)).toBe(true);
  });

  // 受け入れ基準 #3
  it("履歴取得で直近 N 件が時系列で返る", async () => {
    const a = await connect("hist");
    await hello(a, "alice");
    await sendAndEcho(a, "m1");
    await sendAndEcho(a, "m2");
    await sendAndEcho(a, "m3");

    const b = await connect("hist");
    const history = waitFor(b, ofType("history"));
    b.send(JSON.stringify({ type: "hello", name: "bob" }));
    const h = await history;
    const texts = h.messages.map((m: any) => m.text);
    expect(texts).toEqual(["m1", "m2", "m3"]);
  });

  // 受け入れ基準 #5（inspector）
  it("inspector 購読で socket 数・接続メタが配信される", async () => {
    const a = await connect("insp");
    await hello(a, "alice");

    const inspector = waitFor(a, ofType("inspector"));
    a.send(JSON.stringify({ type: "inspect", on: true }));
    const insp = await inspector;

    expect(insp.do.channel).toBe("insp");
    expect(insp.do.socketCount).toBeGreaterThanOrEqual(1);
    expect(insp.conns.length).toBeGreaterThanOrEqual(1);
    const c = insp.conns.find((x: any) => x.name === "alice");
    expect(c).toBeTruthy();
    expect(typeof c.connId).toBe("string");
    expect(c.colo).toBeTruthy();

    // 送信で fanOuts と msgs が増える。
    const after = waitFor(
      a,
      (m) => m.type === "inspector" && m.do.fanOuts >= 1,
    );
    a.send(JSON.stringify({ type: "send", text: "hi" }));
    const insp2 = await after;
    expect(insp2.do.storedMessages).toBeGreaterThanOrEqual(1);
  });

  // 受け入れ基準 #4（attachment が保持される = hibernation 復帰の前提）
  it("接続メタが WebSocket attachment に保持される", async () => {
    const a = await connect("attach");
    await hello(a, "carol");

    const stub = env.CHANNEL.getByName("attach");
    await runInDurableObject(
      stub,
      async (_instance: ChannelDurableObject, ctx) => {
        const sockets = ctx.getWebSockets();
        expect(sockets.length).toBeGreaterThanOrEqual(1);
        const meta = sockets[0]!.deserializeAttachment() as { name: string };
        expect(meta.name).toBe("carol");
      },
    );
  });

  // 入室時 dedup: 同一 clientId の旧ソケットを閉じ 1 本に集約する
  it("同一 clientId の hello で旧ソケットが閉じられ 1 本に集約される", async () => {
    const a = await connect("dedup");
    await helloWith(a, "alice", "cid-x");
    const aClosed = waitClose(a); // a は dedup で閉じられるはず

    const b = await connect("dedup");
    await helloWith(b, "alice", "cid-x"); // welcome 受領 = dedup 実行済み
    await aClosed;

    // sessions（buildInspector の基準）上、clientId=cid-x は 1 本だけ残る。
    const stub = env.CHANNEL.getByName("dedup");
    await runInDurableObject(stub, async (instance: ChannelDurableObject) => {
      const sessions = (
        instance as unknown as {
          sessions: Map<WebSocket, { clientId?: string; name: string }>;
        }
      ).sessions;
      const same = [...sessions.values()].filter((m) => m.clientId === "cid-x");
      expect(same.length).toBe(1);
      expect(same[0]!.name).toBe("alice");
    });
  });

  // 手動クローズ（個別）: 指定 connId の接続だけが閉じられる
  it("close で指定 connId の接続が閉じられる", async () => {
    const a = await connect("killone");
    const b = await connect("killone");
    await hello(a, "alice");
    const bWelcome = await hello(b, "bob");
    const bConnId = bWelcome.connId as string;

    const bClosed = waitClose(b);
    a.send(JSON.stringify({ type: "close", connId: bConnId }));
    await bClosed;

    const stub = env.CHANNEL.getByName("killone");
    await runInDurableObject(stub, async (instance: ChannelDurableObject) => {
      const sessions = (
        instance as unknown as { sessions: Map<WebSocket, { connId: string }> }
      ).sessions;
      const ids = [...sessions.values()].map((m) => m.connId);
      expect(ids).not.toContain(bConnId);
      expect(sessions.size).toBe(1);
    });
  });

  // 手動クローズ（一括）: 要求元以外の接続が閉じられ要求元は残る
  it("closeAll で要求元以外の接続が閉じられる", async () => {
    const a = await connect("killall");
    const b = await connect("killall");
    await hello(a, "alice");
    await hello(b, "bob");

    const bClosed = waitClose(b);
    a.send(JSON.stringify({ type: "closeAll" }));
    await bClosed;

    const stub = env.CHANNEL.getByName("killall");
    await runInDurableObject(stub, async (instance: ChannelDurableObject) => {
      const sessions = (
        instance as unknown as { sessions: Map<WebSocket, { name: string }> }
      ).sessions;
      expect(sessions.size).toBe(1);
      expect([...sessions.values()][0]!.name).toBe("alice");
    });
  });

  // 受け入れ基準 #7
  it("別チャンネルは別 DO に到達し状態が混ざらない", async () => {
    const a = await connect("chan-a");
    await hello(a, "alice");
    await sendAndEcho(a, "only-in-a");

    const b = await connect("chan-b");
    const history = waitFor(b, ofType("history"));
    b.send(JSON.stringify({ type: "hello", name: "bob" }));
    const h = await history;
    expect(h.messages.length).toBe(0);
  });
});
