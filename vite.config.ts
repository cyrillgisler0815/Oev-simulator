import { cpSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// Relative Pfade, damit die App auch in einem Unterverzeichnis läuft.
// Im Entwicklungsmodus wird der Live-Server (server/live.py) unter /api angebunden.
// Die Daten (public/data, mehrere hundert MB) liefert der Live-Server direkt aus; der Build kopiert nur die
// übrigen statischen Dateien. Für eine Auslieferung ohne Server: OEV_STATIC=1 npm run build.
const withData = process.env.OEV_STATIC === '1';

export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500, copyPublicDir: withData },
  server: { proxy: { '/api': 'http://127.0.0.1:8787' } },
  plugins: [{
    name: 'oev-public-ohne-daten',
    apply: 'build',
    closeBundle() {
      if (withData) return;
      for (const dir of ['vehicles']) {
        const from = resolve(__dirname, 'public', dir);
        if (existsSync(from)) cpSync(from, resolve(__dirname, 'dist', dir), { recursive: true });
      }
    },
  }],
});
