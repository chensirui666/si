import { fileURLToPath, URL } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, type BuildOptions, type ServerWatchOptions } from 'vite'

// Vite 8 reads build.watch.chokidar when converting options for Rolldown.
const pollingWatch: NonNullable<BuildOptions['watch']> & { chokidar: ServerWatchOptions } = {
  chokidar: { usePolling: true, interval: 250 },
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  // Native directory events can be unavailable in macOS sandboxes.
  ...(process.platform === 'darwin' && process.argv.includes('--watch') && {
    build: { watch: pollingWatch },
  }),
})
