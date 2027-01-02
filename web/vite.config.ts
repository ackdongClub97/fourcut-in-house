import { defineConfig } from 'vite';

const api = process.env.API_URL ?? 'http://localhost:3000';
// API와 실시간 알림을 NestJS 서버로 넘긴다.
const proxy = {
  '/rooms': api,
  '/socket.io': { target: api, ws: true },
};

export default defineConfig({
  root: import.meta.dirname,
  build: { outDir: '../dist-web', emptyOutDir: true },
  server: { port: 5173, strictPort: true, proxy },
  // 휴대폰으로 시험할 때 빌드한 화면만 임시 주소(Cloudflare Tunnel)로 보여 준다.
  preview: {
    port: 4173,
    strictPort: true,
    allowedHosts: ['.trycloudflare.com'],
    proxy,
  },
});
