import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:5050',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:5050',
        ws: true,
      },
    },
  },
  build: {
    outDir: '../server/public',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-motion', test: /node_modules\/framer-motion/ },
            { name: 'vendor-icons', test: /node_modules\/lucide-react/ },
            { name: 'vendor-qr', test: /node_modules\/(qrcode|qrcode\.react)/ },
            { name: 'vendor-i18n', test: /node_modules\/(i18next|react-i18next|i18next-browser-languagedetector)/ },
            { name: 'locale-es', test: /src\/locales\/es\// },
            { name: 'locale-fr', test: /src\/locales\/fr\// },
            { name: 'locale-de', test: /src\/locales\/de\// },
            { name: 'locale-pt-BR', test: /src\/locales\/pt-BR\// },
            { name: 'locale-pl', test: /src\/locales\/pl\// },
            { name: 'locale-ar', test: /src\/locales\/ar\// },
            { name: 'locale-ja', test: /src\/locales\/ja\// },
            { name: 'locale-zh-CN', test: /src\/locales\/zh-CN\// },
            { name: 'locale-hi', test: /src\/locales\/hi\// },
          ],
        },
      },
    },
  },
})
