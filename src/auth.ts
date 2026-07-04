// シンプルなアクセスゲート（共有パスワード）。
// GATE_PASSWORD（Worker secret）が設定されている時だけ有効。
// Cookie には生パスワードではなく派生トークン（SHA-256）を入れる。

export async function sha256hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Cookie トークンの素（バージョン付き）。
export function gateTokenInput(pw: string): string {
  return "edgechat-gate:v1:" + pw;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// 定数時間比較。
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function loginPage(error?: string): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>EdgeChat — ログイン</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(1200px 600px at 50% -10%,#3a3d57,#1e1f22 60%);font-family:Inter,system-ui,"Hiragino Sans","Noto Sans JP",sans-serif;color:#dbdee1}
  form{width:min(92vw,360px);background:#2b2d31;border:1px solid #1f2023;border-radius:14px;padding:28px 26px;display:flex;flex-direction:column;gap:10px;box-shadow:0 24px 60px rgba(0,0,0,.5)}
  .logo{font-size:22px;font-weight:700;color:#f2f3f5}
  .mark{color:#f0b232}
  p{margin:0 0 8px;color:#949ba4;font-size:13px;line-height:1.5}
  label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#949ba4}
  input{background:#1e1f22;border:1px solid #1f2023;color:#f2f3f5;border-radius:8px;padding:11px 13px;outline:none;font:inherit}
  input:focus{border-color:#5865f2}
  button{margin-top:6px;background:#5865f2;color:#fff;border:none;border-radius:8px;padding:12px;font-weight:600;cursor:pointer;font:inherit}
  button:hover{background:#4752c4}
  .err{color:#f23f43;font-size:12px;min-height:1em}
</style></head>
<body>
  <form method="POST" action="/login">
    <div class="logo"><span class="mark">⚡</span> EdgeChat</div>
    <p>このインスタンスは非公開です。パスワードを入力してください。</p>
    <label for="pw">パスワード</label>
    <input id="pw" name="password" type="password" autocomplete="current-password" autofocus required/>
    <div class="err">${error ?? ""}</div>
    <button type="submit">入る</button>
  </form>
</body></html>`;
}
