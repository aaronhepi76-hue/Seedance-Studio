import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: '/',
  plugins: [react()],
  publicDir: 'public',
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4173', changeOrigin: true },
      '/mcp': { target: 'http://127.0.0.1:4173', changeOrigin: true },
      '/share-intake': { target: 'http://127.0.0.1:4173', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom'],
          core: ['@seedance/core'],
        },
      },
    },
  },
});
