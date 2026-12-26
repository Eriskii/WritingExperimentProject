/** Bundles the plugin into dist/, beside its manifest and styles. */
import { copyFile, mkdir } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import { build } from 'esbuild'

await mkdir('dist', { recursive: true })
await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  format: 'cjs',
  target: 'es2022',
  minify: true,
  logLevel: 'info',
  // Obsidian gives plugins its own copies of these.
  external: ['obsidian', 'electron', ...['commands', 'language', 'state', 'view'].map((name) => `@codemirror/${name}`), '@lezer/*', ...builtinModules, ...builtinModules.map((name) => `node:${name}`)],
})
for (const file of ['manifest.json', 'styles.css']) await copyFile(file, `dist/${file}`)
