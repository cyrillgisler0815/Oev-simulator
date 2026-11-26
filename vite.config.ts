import { defineConfig } from 'vite';

// Relative Pfade, damit die App auch in einem Unterverzeichnis (GitHub Pages) läuft.
// Im Entwicklungsmodus wird der Live-Server (server/live.py) unter /api angebunden.
export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2022' },
  server: { proxy: { '/api': 'http://127.0.0.1:8787' } },
});
