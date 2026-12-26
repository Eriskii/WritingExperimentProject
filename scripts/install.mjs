/** Puts the built plugin into a vault: `npm run install-plugin -- <vault>`. */
import { chmod, copyFile, mkdir, readFile, rename, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const [folder] = process.argv.slice(2)
if (!folder) {
  console.error('usage: npm run install-plugin -- <the vault’s folder>')
  process.exit(1)
}
const vault = resolve(folder)
if (!(await stat(join(vault, '.obsidian')).catch(() => null))?.isDirectory()) {
  console.error(`${vault} is not an Obsidian vault: it has no .obsidian folder.`)
  process.exit(1)
}
const { id, name } = JSON.parse(await readFile('manifest.json', 'utf8'))
const target = join(vault, '.obsidian/plugins', id)
await mkdir(target, { recursive: true })
for (const from of ['dist/main.js', 'dist/manifest.json', 'dist/styles.css', 'agent/target/release/writing-experiment-agent']) {
  const to = join(target, from.split('/').at(-1))
  // Renamed into place: macOS kills a program whose file is overwritten.
  await copyFile(from, `${to}.next`)
  if (!to.includes('.', to.lastIndexOf('/'))) await chmod(`${to}.next`, 0o755)
  await rename(`${to}.next`, to)
}
console.log(`Installed in ${target}. Turn on “${name}” in Obsidian’s settings, under Community plugins.`)
