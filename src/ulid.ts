// 時系列ソート可能な ID（単調増加 ULID / Crockford Base32）。
// 先頭 10 文字が時刻、後続 16 文字が乱数。文字列の辞書順 = 生成順になる。
//
// 単調性: 同一ミリ秒内（または時刻巻き戻し）では乱数部を 1 加算して厳密に増加させる。
// これにより「同一 ms に複数送信しても id 順 = 送信順」が保証され、履歴の並びが安定する
// （素の ULID は同一 ms 内の順序が乱数依存になる）。DO は単一スレッドなので状態保持は安全。
const ENC = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_LEN = 10;
const RAND_LEN = 16;

let lastTime = -1;
const rand = new Uint8Array(RAND_LEN); // 各要素 0..31（base32 の 1 桁）

function randomize(): void {
  crypto.getRandomValues(rand);
  for (let i = 0; i < RAND_LEN; i++) rand[i] = rand[i]! & 31;
}

function increment(): void {
  for (let i = RAND_LEN - 1; i >= 0; i--) {
    if (rand[i]! < 31) {
      rand[i]! += 1;
      return;
    }
    rand[i] = 0;
  }
  // 全桁あふれ（極めて稀）: 再ランダム化。
  randomize();
}

export function ulid(time = Date.now()): string {
  if (time > lastTime) {
    lastTime = time;
    randomize();
  } else {
    // 同一 ms または巻き戻し: 直近時刻に固定し乱数部をインクリメント。
    time = lastTime;
    increment();
  }

  let out = "";
  let t = time;
  for (let i = TIME_LEN - 1; i >= 0; i--) {
    out = ENC[t % 32] + out;
    t = Math.floor(t / 32);
  }
  for (let i = 0; i < RAND_LEN; i++) out += ENC[rand[i]!];
  return out;
}
