import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// 開発用プロキシ：/api はバックエンド（FastAPI）へ流す。
// `npm run dev:mock`（--mode mock）では API を差し替え、バックエンドなしで動かす（src/api/mock.ts）。
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:7880",
    },
    // モック用に ../specs を ?raw で読む。
    fs: { allow: [".."] },
  },
  test: {
    include: ["src/**/*.test.ts"],
  },
});
