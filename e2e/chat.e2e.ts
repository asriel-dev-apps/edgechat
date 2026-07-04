import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { createHash } from "node:crypto";

// テストごとにユニークなチャンネル＝別 DO に隔離する。
// （同一チャンネルだと先行テストの接続/履歴が残留し presence 等が混ざる）
let seq = 0;
const chan = (p: string) => `e2e-${p}-${Date.now()}-${seq++}`;

// dev は GATE_PASSWORD=devpass で起動（playwright.config.ts）。
// 各テストはゲート Cookie を注入して認証済みにする（ログイン UI 自体は専用テストで検証）。
const GATE_TOKEN = createHash("sha256")
  .update("edgechat-gate:v1:devpass")
  .digest("hex");
const gateCookie = {
  name: "edgechat_gate",
  value: GATE_TOKEN,
  url: "http://127.0.0.1:8787",
};
async function addGate(context: BrowserContext) {
  await context.addCookies([gateCookie]);
}
test.beforeEach(async ({ context }) => {
  await addGate(context);
});

// 入室ヘルパ: ゲートで名前入力 → アプリ表示 → 接続完了まで待つ。
async function join(page: Page, name: string, channel: string) {
  await page.goto(`/#${channel}`);
  await expect(page.locator("#gate")).toBeVisible();
  await page.fill("#gate-name", name);
  await page.click('#gate-form button[type="submit"]');
  await expect(page.locator("#gate")).toBeHidden();
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator("#conn-label")).toHaveText("接続済み", { timeout: 10_000 });
}

test("入室するとゲートが消えてアプリが接続される（CSS hidden 回帰防止）", async ({ page }) => {
  await join(page, "alice", chan("gate"));
  await expect(page.locator("#gate")).toBeHidden(); // ゲートが確実に隠れる
  await expect(page.locator(".rail")).toBeVisible(); // サーバーレール
  await expect(page.locator("#sidebar")).toBeVisible();
  await expect(page.locator("#panel")).toBeVisible();
});

test("メッセージ送信が自分の画面に表示される", async ({ page }) => {
  await join(page, "alice", chan("send"));
  const text = "hello-e2e-" + Date.now();
  await page.fill("#composer-input", text);
  await page.press("#composer-input", "Enter");
  await expect(page.locator("#messages .msg-text", { hasText: text })).toBeVisible();
});

test("fan-out: 別ユーザーの画面に即時表示される", async ({ browser }) => {
  const room = chan("fanout");
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  await addGate(ctxA);
  await addGate(ctxB);
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  await join(a, "alice", room);
  await join(b, "bob", room);

  const text = "fanout-" + Date.now();
  await a.fill("#composer-input", text);
  await a.press("#composer-input", "Enter");
  await expect(b.locator("#messages .msg-text", { hasText: text })).toBeVisible();
  // presence にも 2 名出る（隔離チャンネルなので厳密に 2）
  await expect(b.locator("#members .member")).toHaveCount(2, { timeout: 8_000 });

  await ctxA.close();
  await ctxB.close();
});

test("左右ナビの折りたたみが実際に隠れて再表示できる", async ({ page }) => {
  await join(page, "alice", chan("collapse"));

  // 右パネル
  await expect(page.locator("#panel")).toBeVisible();
  await page.click("#toggle-panel");
  await expect(page.locator("#panel")).toBeHidden();
  await page.click("#toggle-panel");
  await expect(page.locator("#panel")).toBeVisible();

  // 左サイドバー
  await expect(page.locator("#sidebar")).toBeVisible();
  await page.click("#toggle-sidebar");
  await expect(page.locator("#sidebar")).toBeHidden();
  await page.click("#toggle-sidebar");
  await expect(page.locator("#sidebar")).toBeVisible();
});

test("アバターにランダム色が付く（色キャッシュが保存される）", async ({ page }) => {
  await join(page, "alice", chan("color"));
  await page.fill("#composer-input", "color-test");
  await page.press("#composer-input", "Enter");

  const avatar = page.locator("#messages .msg .avatar").first();
  await expect(avatar).toBeVisible();
  const bg = await avatar.evaluate((el) => getComputedStyle(el as HTMLElement).backgroundColor);
  expect(bg).not.toBe("rgba(0, 0, 0, 0)");
  expect(bg).not.toBe("transparent");
  expect(bg).toMatch(/^rgb/);

  const cache = await page.evaluate(() => localStorage.getItem("edgechat:avatarColors"));
  expect(cache).toBeTruthy();
});

test("サイドバーをドラッグで幅変更でき、リロードで復元される", async ({ page }) => {
  await join(page, "alice", chan("resize"));
  const sidebar = page.locator("#sidebar");
  const before = (await sidebar.boundingBox())!.width;

  const handle = page.locator("#sidebar-resizer");
  const hb = (await handle.boundingBox())!;
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb.x + 90, hb.y + hb.height / 2, { steps: 12 });
  await page.mouse.up();

  const after = (await sidebar.boundingBox())!.width;
  expect(Math.abs(after - before)).toBeGreaterThan(30);

  const saved = await page.evaluate(() => localStorage.getItem("edgechat:sidebarWidth"));
  expect(saved).toBeTruthy();

  // リロード（名前・チャンネルは保持）→ 幅復元
  await page.reload();
  await expect(page.locator("#app")).toBeVisible();
  const restored = (await page.locator("#sidebar").boundingBox())!.width;
  expect(Math.abs(restored - after)).toBeLessThan(10);
});

test("WS state: 状態の色分け・内訳・詳細展開が表示される", async ({ page }) => {
  await join(page, "alice", chan("wsstate"));
  await page.click("#tab-wsstate");
  await expect(page.locator("#view-wsstate")).toBeVisible();
  await expect(page.locator("#view-members")).toBeHidden();
  await expect(page.locator("#ws-sockets")).not.toHaveText("0", { timeout: 8_000 });

  // sockets 内訳（入室/idle/未入室）が色分けで出る
  await expect(page.locator("#ws-breakdown .s-active")).toContainText("入室");

  // 接続カード（状態色 + バッジ）。alice は入室済み。
  const card = page.locator("#conns .conn").first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  await expect(card.locator(".conn-badge")).toContainText("入室済み");
  // ソケットに紐づくユーザーのアバターが出る
  await expect(card.locator(".avatar").first()).toBeVisible();

  // 詳細は既定で折りたたみ → クリックで展開され cf 情報が出る
  await expect(card.locator(".conn-details")).toBeHidden();
  await card.locator(".conn-head").click();
  await expect(card.locator(".conn-details")).toBeVisible();
  await expect(card.locator(".conn-meta-v").first()).not.toHaveText("");
});

test("WS state: 接続カードに閉じるボタン、一括クローズで他接続が消える", async ({ browser }) => {
  const room = chan("close");
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  await addGate(ctxA);
  await addGate(ctxB);
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  // 別 context = 別 clientId なので dedup されず 2 接続が共存する。
  await join(a, "alice", room);
  await join(b, "bob", room);

  await a.click("#tab-wsstate");
  await expect(a.locator("#view-wsstate")).toBeVisible();
  await expect(a.locator("#conns .conn")).toHaveCount(2, { timeout: 8_000 });

  // 各カードに閉じるボタン、見出し付近に一括クローズボタンが存在する。
  await expect(a.locator("#conns .conn .conn-close").first()).toBeVisible();
  await expect(a.locator("#conns-close-all")).toBeVisible();

  // 一括クローズ → 他接続(bob)が閉じられ、要求元(alice)のみ残る。
  // （bob 側は自動再接続するため、count==1 の瞬間を捉える）
  await a.click("#conns-close-all");
  await expect(a.locator("#conns .conn")).toHaveCount(1, { timeout: 8_000 });

  await ctxA.close();
  await ctxB.close();
});

test("WS Console: 送受信フレームのログ＋任意フレーム送信ができる", async ({ page }) => {
  await join(page, "alice", chan("console"));
  await page.click("#tab-console");
  await expect(page.locator("#view-console")).toBeVisible();

  // 入室時の hello(out)/welcome(in) などがログに出る
  await expect(page.locator("#frames .frame").first()).toBeVisible({ timeout: 8_000 });
  await expect(page.locator("#frames .frame.out").first()).toBeVisible();
  await expect(page.locator("#frames .frame.in").first()).toBeVisible();

  // テンプレで send を入れて編集 → 送信 → message が表示 & ログに out/in
  await page.click('.con-templates button[data-tpl="send"]');
  await page.fill("#frame-input", JSON.stringify({ type: "send", text: "from-console" }));
  await page.click("#frame-send");
  await expect(page.locator("#messages .msg-text", { hasText: "from-console" })).toBeVisible();
  await expect(
    page.locator("#frames .frame.in .frame-type", { hasText: "message" }).first(),
  ).toBeVisible();

  // 不正 JSON はエラー表示
  await page.fill("#frame-input", "{ not json");
  await page.click("#frame-send");
  await expect(page.locator("#frame-err")).toContainText("不正");
});

test("アクセスゲート: 未ログインは /login へ、正しいパスワードで入れる", async ({ browser }) => {
  // ゲート Cookie を持たない素のコンテキスト。
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  // 未認証アクセスは /login にリダイレクト。
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);

  // 間違ったパスワードは弾かれる。
  await page.fill('input[name="password"]', "wrong");
  await page.click('button[type="submit"]');
  await expect(page.locator(".err")).toContainText("違います");

  // 正しいパスワードで入室ゲート（アプリ）に到達。
  await page.fill('input[name="password"]', "devpass");
  await page.click('button[type="submit"]');
  await expect(page.locator("#gate")).toBeVisible({ timeout: 8_000 });

  await ctx.close();
});
