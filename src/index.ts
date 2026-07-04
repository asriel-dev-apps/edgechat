import { Hono } from "hono";
import { ChannelDurableObject } from "./channel";
import { normalizeChannel } from "./util";
import {
  gateTokenInput,
  loginPage,
  parseCookies,
  safeEqual,
  sha256hex,
} from "./auth";

// Durable Object クラスを Worker からエクスポート（wrangler の binding 対象）。
export { ChannelDurableObject };

// チャンネル一覧（固定リスト。D1 等での動的管理は未実装）。
const DEFAULT_CHANNELS = ["general", "random", "dev", "edge-lab"];
const GATE_COOKIE = "edgechat_gate";

const app = new Hono<{ Bindings: Env }>();

// ── アクセスゲート（共有パスワード） ──
// GATE_PASSWORD（secret）が設定されている時だけ有効。未設定なら素通り（ローカル/テスト用）。
// assets を run_worker_first にしているため、静的アセット・WS・API すべてがここを通る。
app.use("*", async (c, next) => {
  const pw = c.env.GATE_PASSWORD;
  if (!pw) return next(); // 未設定 = ゲート無効
  const path = new URL(c.req.url).pathname;
  if (path === "/login" || path === "/api/health") return next();

  const expected = await sha256hex(gateTokenInput(pw));
  const token = parseCookies(c.req.header("cookie"))[GATE_COOKIE];
  if (token && safeEqual(token, expected)) return next();

  // 未認証: API/WS は 401、画面遷移は /login へ。
  if (path.startsWith("/ws") || path.startsWith("/api")) {
    return c.text("unauthorized", 401);
  }
  return c.redirect("/login", 302);
});

app.get("/login", (c) => c.html(loginPage()));
app.post("/login", async (c) => {
  const pw = c.env.GATE_PASSWORD;
  const body = await c.req.parseBody();
  const input = typeof body.password === "string" ? body.password : "";
  if (pw && safeEqual(input, pw)) {
    const token = await sha256hex(gateTokenInput(pw));
    const secure = new URL(c.req.url).protocol === "https:" ? " Secure;" : "";
    c.header(
      "Set-Cookie",
      `${GATE_COOKIE}=${token}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=604800`,
    );
    return c.redirect("/", 302);
  }
  return c.html(loginPage("パスワードが違います"), 401);
});

// GET /api/channels — チャンネル一覧
app.get("/api/channels", (c) => c.json({ channels: DEFAULT_CHANNELS }));

app.get("/api/health", (c) => c.json({ ok: true }));

// GET /ws/:channel — 該当チャンネルの DO へ Upgrade を転送。
app.get("/ws/:channel", (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.text("Expected websocket upgrade", 426);
  }
  const channel = normalizeChannel(c.req.param("channel"));
  if (!channel) return c.text("invalid channel", 400);

  // getByName で決定的に同一 DO へ到達。元リクエストをそのまま転送し upgrade と cf を保持。
  const stub = c.env.CHANNEL.getByName(channel);
  return stub.fetch(c.req.raw);
});

// 認証済みの静的アセットは Worker 経由で配信（run_worker_first のため）。
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
