import { defineConfig } from 'vite';

export default defineConfig({
  base: '/vowdiff/',
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4318',
        configure(proxy) {
          proxy.on('proxyReq', request => request.removeHeader('origin'));
        },
      },
    },
  },
});
