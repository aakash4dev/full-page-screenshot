// Builds the unpacked extension into dist/: copies src/ and generates the
// stylesheet with Tailwind, keeping only the classes the pages use.
import { cpSync, rmSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });
cpSync('src', 'dist', { recursive: true, filter: (p) => !p.endsWith('input.css') });
execFileSync('node_modules/.bin/tailwindcss', ['-c', 'tailwind.config.cjs', '-i', 'src/styles/input.css', '-o', 'dist/styles/app.css', '--minify'], { stdio: 'inherit' });
console.log('Built dist/');
