import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  base: './',
  plugins: [react()],
  publicDir: false,
  build: {
    outDir: '../extension/assets',
    assetsDir: '',
    emptyOutDir: true,
    rolldownOptions: {
      input: 'src/extensionMain.tsx',
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /node_modules\/(react|react-dom|scheduler)\// },
            { name: 'vendor-icons', test: /node_modules\/lucide-react/ },
            { name: 'vendor-qr', test: /node_modules\/(qrcode|qrcode\.react)/ },
          ],
        },
        entryFileNames: 'dashboard.js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: (asset) =>
          asset.names.some(name => name.endsWith('.css')) ? 'dashboard.css' : '[name]-[hash][extname]',
      },
    },
  },
})
