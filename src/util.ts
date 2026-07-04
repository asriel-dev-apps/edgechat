// チャンネル名の正規化。Worker のルーティング（getByName）と
// DO 側の URL 由来チャンネル名を一致させるため、両者で同じ関数を使う。
export function normalizeChannel(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 64);
}
