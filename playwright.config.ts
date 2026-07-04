import { defineConfig } from "@playwright/test";

// E2E（実ブラウザ）。vitest（*.test/*.spec）とは分離するため *.e2e.ts のみ対象。
export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  timeout: 30_000,
  expect: { timeout: 8_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:8787",
    headless: true,
    viewport: { width: 1280, height: 800 },
    browserName: "chromium",
  },
  // dev サーバーは既に起動していれば再利用、無ければ起動。
  // ゲートのテストのため GATE_PASSWORD=devpass を付与（/api/health は無認証）。
  webServer: {
    command: "npx wrangler dev --port 8787 --ip 127.0.0.1 --var GATE_PASSWORD:devpass",
    url: "http://127.0.0.1:8787/api/health",
    timeout: 120_000,
    reuseExistingServer: true,
  },
});
