// 生成される Env（worker-configuration.d.ts）にアクセスゲート用の secret を合流。
interface Env {
  /** アクセスゲートのパスワード（`wrangler secret put GATE_PASSWORD`）。未設定ならゲート無効。 */
  GATE_PASSWORD?: string;
}
