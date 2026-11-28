import { mkdir, readFile, copyFile, constants } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const file = `${manifest.name}-${manifest.version}.vsix`
await mkdir(path.join(root, 'dist'), { recursive: true })
const result = spawnSync(process.execPath, [require.resolve('@vscode/vsce/vsce'), 'package', '--no-dependencies', '--out', `dist/${file}`], { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status || 1)
if (process.argv.includes('--release')) {
    await mkdir(path.join(root, 'releases'), { recursive: true })
    await copyFile(path.join(root, 'dist', file), path.join(root, 'releases', file), constants.COPYFILE_EXCL)
    console.log(`Ready to commit: releases/${file}`)
}
