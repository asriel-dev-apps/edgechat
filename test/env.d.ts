declare module "cloudflare:test" {
  // wrangler types が生成する Env を、テスト環境の env に流用する。
  interface ProvidedEnv extends Env {}
}
