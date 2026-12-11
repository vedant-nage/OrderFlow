import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [react()],
    server: {
      host: '0.0.0.0',
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': {
          target: env.VITE_API_PROXY_TARGET || 'http://localhost:3001',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, ''),
        },
        '/prom': {
          target: env.VITE_PROMETHEUS_PROXY_TARGET || 'http://localhost:9090',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/prom/, ''),
        },
      },
    },
  };
});
