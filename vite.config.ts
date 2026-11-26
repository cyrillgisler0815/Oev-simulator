import { defineConfig } from 'vite';

// Relative Pfade, damit die App auch in einem Unterverzeichnis (GitHub Pages) läuft.
export default defineConfig({ base: './', worker: { format: 'es' }, build: { target: 'es2022' } });
