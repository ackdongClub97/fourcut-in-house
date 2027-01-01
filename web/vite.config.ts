import { defineConfig } from 'vite';

const api = process.env.API_URL ?? 'http://localhost:3000';

export default defineConfig({
  root: import.meta.dirname,
  build: { outDir: '../dist-web', emptyOutDir: true },
  // 개발 중에는 API와 실시간 알림을 NestJS 서버로 넘긴다.
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/rooms': api,
      '/socket.io': { target: api, ws: true },
    },
  },
});
