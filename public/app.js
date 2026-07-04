// EdgeChat フロント（ビルドなしの素の ES module）。
// 単一の WebSocket を張り、type で message/history/presence/inspector/event を振り分ける。

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, children = []) => {
  const n = document.createElement(tag);
  Object.assign(n, props);
  for (const c of [].concat(children)) {
    if (c != null) n.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return n;
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lsBool = (k, d) => {
  const v = localStorage.getItem(k);
  return v == null ? d : v === "1";
};

// ── localStorage キー ──
const LS_NAME = "edgechat:name";
const LS_COLORS = "edgechat:avatarColors"; // userId → 色（リロードで復元）
const LS_SIDEBAR_W = "edgechat:sidebarWidth";
const LS_PANEL_W = "edgechat:panelWidth";
const LS_SIDEBAR_OPEN = "edgechat:sidebarOpen";
const LS_PANEL_OPEN = "edgechat:panelOpen";

// ── clientId（入室時 dedup 用の安定 ID） ──
// sessionStorage なので「リロードした同じタブ」は同一 ID（→ サーバーが旧ソケットを閉じる）。
// 「別タブ/別ブラウザ」は別 ID（→ 共存）。
const LS_CLIENT_ID = "edgechat:clientId";
function getClientId() {
  let id = null;
  try { id = sessionStorage.getItem(LS_CLIENT_ID); } catch { /* private mode 等 */ }
  if (!id) {
    id =
      (crypto.randomUUID && crypto.randomUUID()) ||
      `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try { sessionStorage.setItem(LS_CLIENT_ID, id); } catch { /* noop */ }
  }
  return id;
}
const clientId = getClientId();

// ── 可変幅の制約 ──
const SIDEBAR_MIN = 180, SIDEBAR_MAX = 420, SIDEBAR_DEF = 240;
const PANEL_MIN = 240, PANEL_MAX = 480, PANEL_DEF = 308;

const mqMobile = window.matchMedia("(max-width: 860px)");

const state = {
  name: localStorage.getItem(LS_NAME) || "",
  channel: (location.hash.slice(1) || "general").replace(/[^a-z0-9_-]/gi, "").toLowerCase() || "general",
  ws: null,
  intentionalClose: false,
  backoff: 1000,
  inspectorOn: false,
  consoleOn: false,
  userId: null,
  oldestId: null,
  pendingOlder: false,
  lastMsg: null, // { userId, ts } — グルーピング判定用
  lastInspectorTs: 0,
  booted: false,
  pingTimer: null, // keepalive（25秒ごとの ping）
};

// ── アバター色（userId ごとにランダム生成＋永続キャッシュ） ──
// 名前ハッシュの決定的色をやめ、userId 単位でランダム色を割り当てる。
// 同一 userId は Map（colorCache）で常に同じ色になり、localStorage で
// リロードを跨いでも維持される。
let colorCache = {};
try {
  colorCache = JSON.parse(localStorage.getItem(LS_COLORS) || "{}") || {};
} catch { colorCache = {}; }

function persistColors() {
  try { localStorage.setItem(LS_COLORS, JSON.stringify(colorCache)); } catch { /* quota 等は無視 */ }
}
function randomColor() {
  const hue = Math.floor(Math.random() * 360);
  const sat = 55 + Math.floor(Math.random() * 16); // 55–70%
  const lig = 45 + Math.floor(Math.random() * 9);  // 45–53%（白文字が読める範囲）
  return `hsl(${hue} ${sat}% ${lig}%)`;
}
function avatarColor(seed) {
  const key = seed || "?";
  if (!colorCache[key]) {
    colorCache[key] = randomColor();
    persistColors();
  }
  return colorCache[key];
}
function avatar(name, userId, cls = "avatar") {
  const initial = (name || "?").trim().charAt(0).toUpperCase() || "?";
  return el("div", {
    className: cls,
    textContent: initial,
    style: `background:${avatarColor(userId || name || "?")}`,
  });
}
function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
}

// ── WebSocket 接続 / 再接続（デプロイ等で切れるため指数バックオフで再接続） ──
function connect() {
  state.intentionalClose = false;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws/${encodeURIComponent(state.channel)}`);
  state.ws = ws;
  setConn("connecting", "接続中…");

  ws.addEventListener("open", () => {
    state.backoff = 1000;
    setConn("online", "接続済み");
    send({ type: "hello", name: state.name, clientId });
    if (state.inspectorOn) send({ type: "inspect", on: true });
    startKeepalive(); // 再接続時も含めて keepalive ping を開始
  });

  ws.addEventListener("message", (ev) => onMessage(ev.data));

  ws.addEventListener("close", () => {
    setConn("error", "切断");
    if (state.intentionalClose) return;
    // 指数バックオフで再接続（最大 15s）。
    const wait = state.backoff;
    state.backoff = Math.min(state.backoff * 2, 15000);
    setConn("error", `再接続まで ${Math.round(wait / 1000)}s…`);
    setTimeout(() => { if (!state.intentionalClose) connect(); }, wait);
  });

  ws.addEventListener("error", () => setConn("error", "エラー"));
}

function send(obj) {
  const ws = state.ws;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    logFrame("out", obj); // Console タブ用に送信フレームを記録
  }
}

// keepalive: 25秒ごとに ping を送る（サーバーは自動応答で pong を返す）。
// アイドルな接続が中間装置に切られるのを防ぐ。再接続のたびに張り直す。
function startKeepalive() {
  if (state.pingTimer) clearInterval(state.pingTimer);
  state.pingTimer = setInterval(() => send({ type: "ping" }), 25_000);
}

function setConn(kind, label) {
  $("conn-dot").className = `dot ${kind}`;
  $("conn-label").textContent = label;
}

// ── 受信ディスパッチ ──
function onMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    logFrame("in", { type: "(raw)", raw: String(raw) });
    return;
  }
  logFrame("in", msg); // Console タブ用に受信フレームを記録
  switch (msg.type) {
    case "welcome": state.userId = msg.userId; renderMe(); break;
    case "history": renderHistory(msg.messages); break;
    case "message": appendMessage(msg, true); break;
    case "presence": renderMembers(msg.members); break;
    case "inspector": renderInspector(msg); break;
    case "event": appendEvent(msg); break;
    case "error": onError(msg); break;
    case "pong": break;
  }
}

function onError(msg) {
  if (msg.code === "rate_limited") flashComposer();
  console.warn("[edgechat] error:", msg.code, msg.message);
}

// ── メッセージ描画 ──
function renderHistory(messages) {
  const box = $("messages");
  if (state.pendingOlder) {
    // 「古い履歴を読み込む」への応答 → 上に prepend。
    state.pendingOlder = false;
    if (messages.length === 0) { $("load-more").hidden = true; return; }
    const anchor = $("load-more").nextSibling;
    // prepend は古い→新しい順で、先頭グルーピングを崩さないよう個別生成。
    const frag = document.createDocumentFragment();
    let prev = null;
    for (const m of messages) { frag.append(buildMessage(m, prev)); prev = m; }
    box.insertBefore(frag, anchor);
    state.oldestId = messages[0].id;
  } else {
    // 入室時の初期履歴 → 置き換え描画。
    [...box.querySelectorAll(".msg")].forEach((n) => n.remove());
    state.lastMsg = null;
    for (const m of messages) appendMessage(m, false);
    state.oldestId = messages.length ? messages[0].id : null;
    $("load-more").hidden = messages.length < 50;
    scrollToBottom();
  }
}

function buildMessage(m, prevForGroup) {
  const grouped =
    prevForGroup &&
    prevForGroup.userId === m.userId &&
    m.ts - prevForGroup.ts < 5 * 60 * 1000;
  const row = el("div", { className: `msg${grouped ? " grouped" : ""}` });
  row.append(avatar(m.name, m.userId));
  const body = el("div", { className: "msg-body" });
  if (!grouped) {
    body.append(
      el("div", { className: "msg-meta" }, [
        // 色付きユーザー名: アバターと同じ userId 色を流用。
        el("span", { className: "msg-name", textContent: m.name, style: `color:${avatarColor(m.userId || m.name)}` }),
        el("span", { className: "msg-time", textContent: fmtTime(m.ts) }),
      ]),
    );
  }
  body.append(el("div", { className: "msg-text", textContent: m.text })); // textContent で XSS 回避
  row.append(body);
  return row;
}

function appendMessage(m, autoscroll) {
  const box = $("messages");
  const row = buildMessage(m, state.lastMsg);
  state.lastMsg = { userId: m.userId, ts: m.ts };
  box.append(row);
  if (autoscroll) scrollToBottom();
}

function scrollToBottom() {
  const box = $("messages");
  box.scrollTop = box.scrollHeight;
}

function flashComposer() {
  const composer = $("composer");
  composer.style.outline = "2px solid var(--danger)";
  setTimeout(() => (composer.style.outline = ""), 600);
}

// ── 現在ユーザーのパネル ──
function renderMe() {
  $("me-name").textContent = state.name || "—";
  // userId 確定前は名前をシードに使い、welcome 後に userId 色へ更新。
  $("me-avatar").replaceChildren(avatar(state.name, state.userId, "avatar avatar-sm"));
}

// ── presence（在席メンバー） ──
function renderMembers(members) {
  $("members-count").textContent = members.length;
  const ul = $("members");
  ul.replaceChildren();
  if (members.length === 0) {
    ul.append(el("li", { className: "empty", textContent: "誰もいません" }));
    return;
  }
  for (const mem of members) {
    const li = el("li", { className: "member" });
    const wrap = el("div", { className: "avatar-wrap" }, [
      avatar(mem.name, mem.userId, "avatar avatar-sm"),
      el("span", { className: "status-dot online" }),
    ]);
    li.append(wrap);
    li.append(el("span", { className: "member-name", textContent: mem.name }));
    ul.append(li);
  }
}

// ── inspector（接続状態の可視化） ──
// ソケットの状態を 3 つに分類して色分けする（混乱しがちな sockets/members の差を可視化）。
const SOCK_STATE = {
  active: { cls: "s-active", label: "入室済み" },
  idle: { cls: "s-idle", label: "idle" },
  connecting: { cls: "s-connecting", label: "未参加" },
};
function connState(c) {
  if (!c.name || c.name === "(connecting)") return "connecting"; // hello 未送信
  if (c.idle) return "idle"; // 一定時間 無通信
  return "active"; // 入室済み・アクティブ
}

function renderInspector(msg) {
  state.lastInspectorTs = Date.now();
  const d = msg.do;
  $("ws-sockets").textContent = d.socketCount;
  $("ws-do-state").textContent = d.state;
  $("ws-stored").textContent = d.storedMessages;
  $("ws-fanouts").textContent = d.fanOuts;

  // sockets の内訳を色分けで表示（入室済み / idle / 未入室）。
  const count = { active: 0, idle: 0, connecting: 0 };
  for (const c of msg.conns) count[connState(c)] += 1;
  $("ws-breakdown").replaceChildren(
    el("span", { className: "bd s-active", textContent: `入室 ${count.active}` }),
    el("span", { className: "bd s-idle", textContent: `idle ${count.idle}` }),
    el("span", { className: "bd s-connecting", textContent: `未参加 ${count.connecting}` }),
  );

  const ul = $("conns");
  ul.replaceChildren();
  $("conns-count").textContent = msg.conns.length;
  for (const c of msg.conns) {
    const stKey = connState(c);
    const st = SOCK_STATE[stKey];
    const connecting = stKey === "connecting";
    const card = el("div", { className: `conn ${st.cls}` });

    // 主要情報（常時表示）: アバター（状態色ドット付き）・名前・状態バッジ・地域・展開シェブロン。
    // アバター色は userId シードでメッセージ/メンバーと一致する。
    const head = el("div", { className: "conn-head" }, [
      el("span", { className: "avatar-wrap" }, [
        avatar(connecting ? "" : c.name, c.userId, "avatar avatar-sm"),
        el("span", { className: `status-dot ${st.cls}` }),
      ]),
      el("span", { className: "conn-name", textContent: connecting ? "(未参加)" : c.name }),
      el("span", { className: `conn-badge ${st.cls}`, textContent: st.label }),
      el("span", { className: "conn-geo", textContent: `${c.colo}·${c.country}` }),
      el("span", { className: "conn-chevron", textContent: "▸", "aria-hidden": "true" }),
    ]);

    // 閉じるボタン（✕）: この接続を手動クローズ。カード展開クリックと干渉させない。
    const closeBtn = el("button", {
      className: "conn-close",
      type: "button",
      textContent: "✕",
      title: "この接続を閉じる",
    });
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      send({ type: "close", connId: c.connId });
    });
    head.append(closeBtn);

    const since = Math.max(0, Math.round((Date.now() - c.joinedAt) / 1000));
    const sub = el("div", { className: "conn-sub" }, [
      el("span", {}, [el("b", { textContent: c.msgs }), " msgs"]),
      el("span", {}, [el("b", { textContent: fmtSince(since) }), " 経過"]),
    ]);

    // 詳細（クリックで展開）: connId と cf 詳細（存在するもののみ）。IP/UA は未取得。
    const rows = [["ID", c.connId]];
    const loc = [c.city, c.region].filter(Boolean).join(", ");
    if (loc) rows.push(["地域", loc]);
    if (c.timezone) rows.push(["TZ", c.timezone]);
    const asInfo = [c.asOrganization, c.asn != null ? `AS${c.asn}` : null]
      .filter(Boolean)
      .join(" · ");
    if (asInfo) rows.push(["AS", asInfo]);
    const connInfo = [c.tlsVersion, c.httpProtocol].filter(Boolean).join(" · ");
    if (connInfo) rows.push(["接続", connInfo]);
    const details = el(
      "div",
      { className: "conn-details", hidden: true },
      rows.map(([k, v]) =>
        el("div", { className: "conn-meta-row" }, [
          el("span", { className: "conn-meta-k", textContent: k }),
          el("span", { className: "conn-meta-v", textContent: v }),
        ]),
      ),
    );

    head.addEventListener("click", () => {
      const open = details.hidden;
      details.hidden = !open;
      card.classList.toggle("open", open);
    });

    card.append(head, sub, details);
    ul.append(el("li", {}, card));
  }
  updateHibNote();
}

function fmtSince(sec) {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h`;
}

// 休眠中の DO はコードを実行できないため、hibernation を push できない。
// クライアント側は「最後の inspector 更新からの経過」で休眠を推定表示する。
function updateHibNote() {
  if (!state.inspectorOn) return;
  const sec = Math.round((Date.now() - state.lastInspectorTs) / 1000);
  const note = $("hib-note");
  const doState = $("ws-do-state");
  if (sec < 12) {
    note.textContent = "● live — DO は稼働中";
    note.style.color = "var(--online)";
    doState.textContent = "awake";
    doState.style.color = "var(--online)";
  } else if (sec < 35) {
    note.textContent = `最後の更新から ${sec}s（無通信が続くと DO は hibernation に入る）`;
    note.style.color = "var(--idle)";
    doState.style.color = "var(--idle)";
  } else {
    note.textContent = `最後の更新から ${sec}s — DO は hibernation 中の可能性`;
    note.style.color = "var(--idle)";
    doState.textContent = "awake? (推定: hibernating)";
    doState.style.color = "var(--idle)";
  }
}

// ── イベントログ ──
function appendEvent(msg) {
  const ul = $("events");
  const detail =
    msg.detail && typeof msg.detail === "object"
      ? Object.entries(msg.detail)
          .filter(([, v]) => v != null)
          .map(([k, v]) => `${k}=${v}`)
          .join(" ")
      : "";
  const li = el("li", { className: "event" }, [
    el("span", { className: "event-time", textContent: fmtTime(msg.ts) }),
    el("span", { className: `event-kind k-${msg.kind}`, textContent: msg.kind }),
    el("span", { className: "event-detail", textContent: detail }),
  ]);
  ul.prepend(li);
  while (ul.children.length > 60) ul.lastChild.remove();
}

// ── WS Console（送受信フレームの可視化 / Postman 風） ──
const FRAME_MAX = 250;
const frameLog = []; // { dir:"out"|"in", t, type, data }
let hidePings = true;

// ping/pong の定型フレーム（チェックで Console から隠せる）。
const isPing = (type) => type === "ping" || type === "pong";

function logFrame(dir, data) {
  const type = data && typeof data === "object" && data.type ? data.type : "(raw)";
  const entry = { dir, t: Date.now(), type, data };
  frameLog.push(entry);
  if (frameLog.length > FRAME_MAX) frameLog.shift();
  if (state.consoleOn) appendFrameRow(entry, true);
}

function frameRowEl(entry) {
  const ms = String(entry.t % 1000).padStart(3, "0");
  const time = new Date(entry.t).toLocaleTimeString("ja-JP", { hour12: false }) + "." + ms;
  const row = el("li", { className: `frame ${entry.dir}` });
  const head = el("div", { className: "frame-head" }, [
    el("span", { className: "frame-arrow", textContent: entry.dir === "out" ? "↑" : "↓" }),
    el("span", { className: "frame-type", textContent: entry.type }),
    el("span", { className: "frame-time", textContent: time }),
  ]);
  // 全文は textContent で描画（XSS 回避）。クリックで折り返し展開。
  const body = el("div", { className: "frame-json", textContent: JSON.stringify(entry.data) });
  head.addEventListener("click", () => row.classList.toggle("open"));
  row.append(head, body);
  return row;
}

function appendFrameRow(entry, autoscroll) {
  if (hidePings && isPing(entry.type)) return;
  const ul = $("frames");
  const box = $("frames-scroll");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  ul.append(frameRowEl(entry));
  while (ul.children.length > FRAME_MAX) ul.firstChild.remove();
  if (autoscroll && nearBottom) box.scrollTop = box.scrollHeight;
}

function renderFrames() {
  const ul = $("frames");
  ul.replaceChildren();
  for (const e of frameLog) {
    if (hidePings && isPing(e.type)) continue;
    ul.append(frameRowEl(e));
  }
  $("frames-scroll").scrollTop = $("frames-scroll").scrollHeight;
}

function frameTemplate(t) {
  switch (t) {
    case "hello": return JSON.stringify({ type: "hello", name: state.name || "me" });
    case "send": return JSON.stringify({ type: "send", text: "hi" });
    case "history": return JSON.stringify({ type: "history", limit: 20 });
    case "inspect": return JSON.stringify({ type: "inspect", on: true });
    case "ping": return JSON.stringify({ type: "ping" });
    default: return "";
  }
}

function sendFrameFromInput() {
  const input = $("frame-input");
  const err = $("frame-err");
  let obj;
  try {
    obj = JSON.parse(input.value);
  } catch {
    err.textContent = "JSON が不正です";
    return;
  }
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    err.textContent = "未接続です";
    return;
  }
  err.textContent = "";
  send(obj); // 送信＆ログ
}

function initConsole() {
  $("con-hide-ping").addEventListener("change", (e) => {
    hidePings = e.target.checked;
    renderFrames();
  });
  $("con-clear").addEventListener("click", () => {
    frameLog.length = 0;
    $("frames").replaceChildren();
  });
  for (const btn of document.querySelectorAll(".con-templates button")) {
    btn.addEventListener("click", () => {
      $("frame-input").value = frameTemplate(btn.dataset.tpl);
      $("frame-input").focus();
    });
  }
  $("frame-send").addEventListener("click", sendFrameFromInput);
  $("frame-input").addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      sendFrameFromInput();
    }
  });
}

// ── チャンネル一覧 ──
async function loadChannels() {
  let channels = ["general"];
  try {
    const res = await fetch("/api/channels");
    channels = (await res.json()).channels || channels;
  } catch { /* オフライン時は既定のみ */ }
  if (!channels.includes(state.channel)) channels.unshift(state.channel);

  const nav = $("channels");
  nav.replaceChildren();
  for (const ch of channels) {
    const btn = el("button", { className: `channel${ch === state.channel ? " active" : ""}` }, [
      el("span", { className: "hash", textContent: "#" }),
      el("span", { className: "name", textContent: ch }),
    ]);
    btn.addEventListener("click", () => switchChannel(ch));
    nav.append(btn);
  }
}

function switchChannel(ch) {
  if (ch === state.channel) return;
  state.intentionalClose = true;
  try { state.ws?.close(); } catch { /* noop */ }
  state.channel = ch;
  state.lastMsg = null;
  state.oldestId = null;
  location.hash = ch;
  $("cur-channel").textContent = ch;
  $("composer-input").placeholder = `#${ch} へメッセージを送信`;
  [...$("messages").querySelectorAll(".msg")].forEach((n) => n.remove());
  $("events").replaceChildren();
  loadChannels();
  state.backoff = 1000;
  connect();
  // モバイルではチャンネル選択でサイドバーを閉じる。
  if (mqMobile.matches) setSidebar(false, false);
}

// ── タブ切替（Members / WS state / Console） ──
const TABS = { members: "view-members", wsstate: "view-wsstate", console: "view-console" };
function setTab(which) {
  for (const [name, view] of Object.entries(TABS)) {
    const on = name === which;
    $("tab-" + name).classList.toggle("active", on);
    $("tab-" + name).setAttribute("aria-selected", String(on));
    $(view).hidden = !on;
  }
  // inspector は WS state を開いた時だけ購読（情報量と負荷の制御）。
  state.inspectorOn = which === "wsstate";
  send({ type: "inspect", on: state.inspectorOn });
  // Console はフレームログを表示。
  state.consoleOn = which === "console";
  if (state.consoleOn) renderFrames();
}

// ── 左右パネルの折りたたみ ──
function setSidebar(open, persist = true) {
  $("app").classList.toggle("sidebar-collapsed", !open);
  $("toggle-sidebar").setAttribute("aria-pressed", String(open));
  if (persist && !mqMobile.matches) localStorage.setItem(LS_SIDEBAR_OPEN, open ? "1" : "0");
  syncScrim();
}
function setPanel(open, persist = true) {
  $("app").classList.toggle("panel-collapsed", !open);
  $("toggle-panel").setAttribute("aria-pressed", String(open));
  if (persist && !mqMobile.matches) localStorage.setItem(LS_PANEL_OPEN, open ? "1" : "0");
  syncScrim();
}
function syncScrim() {
  const app = $("app");
  const open = mqMobile.matches &&
    (!app.classList.contains("sidebar-collapsed") || !app.classList.contains("panel-collapsed"));
  $("scrim").hidden = !open;
}

// ── 幅リサイズ（ドラッグ＋キーボード＋ダブルクリックでリセット） ──
function makeResizer(handle, opt) {
  const app = $("app");
  const get = () => parseInt(getComputedStyle(app).getPropertyValue(opt.varName), 10) || opt.def;
  const set = (w) => {
    const v = clamp(Math.round(w), opt.min, opt.max);
    app.style.setProperty(opt.varName, v + "px");
    return v;
  };
  // side "right": ハンドルは要素の右端（左サイドバー）→ 右ドラッグで拡幅。
  // side "left":  ハンドルは要素の左端（右パネル）→ 左ドラッグで拡幅。
  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = get();
    try { handle.setPointerCapture(e.pointerId); } catch { /* noop */ }
    document.body.classList.add("resizing");
    const move = (ev) => {
      const dx = ev.clientX - startX;
      set(opt.side === "right" ? startW + dx : startW - dx);
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      localStorage.setItem(opt.lsKey, String(get()));
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  });
  handle.addEventListener("dblclick", () => {
    set(opt.def);
    localStorage.setItem(opt.lsKey, String(opt.def));
  });
  handle.addEventListener("keydown", (e) => {
    const step = (e.shiftKey ? 48 : 16) * (opt.side === "right" ? 1 : -1);
    if (e.key === "ArrowRight") { e.preventDefault(); set(get() + step); localStorage.setItem(opt.lsKey, String(get())); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); set(get() - step); localStorage.setItem(opt.lsKey, String(get())); }
  });
}

function initLayout() {
  const app = $("app");

  // 幅の復元。
  const sw = parseInt(localStorage.getItem(LS_SIDEBAR_W), 10);
  if (sw) app.style.setProperty("--sidebar-w", clamp(sw, SIDEBAR_MIN, SIDEBAR_MAX) + "px");
  const pw = parseInt(localStorage.getItem(LS_PANEL_W), 10);
  if (pw) app.style.setProperty("--panel-w", clamp(pw, PANEL_MIN, PANEL_MAX) + "px");

  // 開閉の復元（モバイルは初期折りたたみ）。
  const desktop = !mqMobile.matches;
  setSidebar(desktop ? lsBool(LS_SIDEBAR_OPEN, true) : false, false);
  setPanel(desktop ? lsBool(LS_PANEL_OPEN, true) : false, false);

  makeResizer($("sidebar-resizer"), { varName: "--sidebar-w", def: SIDEBAR_DEF, min: SIDEBAR_MIN, max: SIDEBAR_MAX, side: "right", lsKey: LS_SIDEBAR_W });
  makeResizer($("panel-resizer"), { varName: "--panel-w", def: PANEL_DEF, min: PANEL_MIN, max: PANEL_MAX, side: "left", lsKey: LS_PANEL_W });

  $("toggle-sidebar").addEventListener("click", () =>
    setSidebar(app.classList.contains("sidebar-collapsed")));
  $("toggle-panel").addEventListener("click", () =>
    setPanel(app.classList.contains("panel-collapsed")));
  $("scrim").addEventListener("click", () => { setSidebar(false, false); setPanel(false, false); });

  $("settings-gear").addEventListener("click", openRename);
  $("user-id-btn").addEventListener("click", openRename);

  // 画面幅の境界をまたいだら開閉を再適用。
  mqMobile.addEventListener("change", (e) => {
    if (e.matches) { setSidebar(false, false); setPanel(false, false); }
    else {
      setSidebar(lsBool(LS_SIDEBAR_OPEN, true), false);
      setPanel(lsBool(LS_PANEL_OPEN, true), false);
    }
  });
}

// ── 起動 ──
function boot() {
  if (state.booted) return;
  state.booted = true;

  $("cur-channel").textContent = state.channel;
  $("composer-input").placeholder = `#${state.channel} へメッセージを送信`;

  $("composer").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("composer-input");
    const text = input.value.trim();
    if (!text) return;
    send({ type: "send", text });
    input.value = "";
  });

  $("load-more").addEventListener("click", () => {
    if (!state.oldestId) return;
    state.pendingOlder = true;
    send({ type: "history", before: state.oldestId, limit: 50 });
  });

  $("tab-members").addEventListener("click", () => setTab("members"));
  $("tab-wsstate").addEventListener("click", () => setTab("wsstate"));
  $("tab-console").addEventListener("click", () => setTab("console"));

  initLayout();
  initConsole();

  $("conns-close-all").addEventListener("click", () =>
    send({ type: "closeAll" }));

  // keepalive ping は connect の open ハンドラで startKeepalive() が開始する。
  // サーバーは setWebSocketAutoResponse で pong を自動応答（hibernation を起こさない）。
  // hibernation 推定表示の更新。
  setInterval(updateHibNote, 1000);

  loadChannels();
  connect();
}

// ── 入室ゲート / 表示名変更 ──
function showGate() {
  const gate = $("gate");
  gate.hidden = false;
  const input = $("gate-name");
  input.value = state.name;
  input.focus();
  try { input.select(); } catch { /* noop */ }
}

// 設定ギア / ユーザーパネル: 保存名をクリアして入室ゲートを再表示。
function openRename() {
  localStorage.removeItem(LS_NAME);
  showGate();
}

function onGateSubmit(e) {
  e.preventDefault();
  const input = $("gate-name");
  const name = input.value.trim().slice(0, 32);
  if (!name) return;
  const reentry = state.booted; // 起動済みなら「表示名変更」フロー。
  state.name = name;
  localStorage.setItem(LS_NAME, name);
  $("gate").hidden = true;
  if (reentry) {
    renderMe();
    // 既存接続へ新しい名前を通知（再接続不要。サーバーは hello で name 更新）。
    if (state.ws && state.ws.readyState === WebSocket.OPEN) send({ type: "hello", name, clientId });
    $("composer-input").focus();
  } else {
    startApp();
  }
}

function startApp() {
  $("app").hidden = false;
  renderMe();
  boot();
}

// ── 初期化（モジュール読み込み時、DOM は body 末尾 script のため確定済み） ──
$("gate-form").addEventListener("submit", onGateSubmit);

if (state.name) startApp();
else showGate();
