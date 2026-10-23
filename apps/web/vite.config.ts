import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// API_PROXY and WEB_PORT let a second, isolated copy run for UI checks without touching the normal dev stack.
export default defineConfig({
  plugins: [react()],
  server: { port: Number(process.env.WEB_PORT ?? 5173), proxy: { '/api': process.env.API_PROXY ?? 'http://localhost:4000' } },
});
