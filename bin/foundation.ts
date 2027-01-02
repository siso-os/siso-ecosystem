// Build only from the checked-out release. No application ever executes this directory walk.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { generateDtsBundle } from 'dts-bundle-generator'

export function discover(root: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true }).toSorted((a,b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    const here = resolve(root, entry.name), reason = resolve(here, 'no-app.txt')
    const app = existsSync(resolve(here, 'app.ts'))
    if (app === existsSync(reason) || (!app && !/^[^\r\n]+$/.test(readFileSync(reason, 'utf8').trim())))
      throw Error(entry.name + ' needs either app.ts or one reason in no-app.txt')
    if (app) found.push(entry.name)
  }
  return found
}
export async function bundle(): Promise<void> {
  const out = '.out/app'
  const names = discover('packages')
  mkdirSync(out, { recursive: true })
  const entry = resolve(out, 'entry.ts'), file = resolve(out, 'foundation.js')
  const door = (name: string) => JSON.stringify(`../../packages/${name}/app.ts`)
  const imports = names.map((name, i) => `import p${i} from ${door(name)}; export * from ${door(name)};`)
  // Keep the entry inside this checkout so type resolution and bundling see identical modules.
  writeFileSync(entry, `
    /// <reference path="../../packages/app/sql.d.ts" />
    import { connect, ordered, counts, type Ports, type Plug } from '../../packages/app/index.ts'
    export * from '../../packages/app/index.ts'
    ${imports.join('\n')}
    const plugs = ordered([${names.map((_, i) => 'p'+i).join(',')}].flat() as Plug[])
    export const catalog = plugs.map(({id, does, guard, optional = false, tables = []}) => ({id, does, guard, optional, tables}))
    export const schema = (dialect: 'sqlite' | 'postgres' = 'sqlite') =>
      [counts, ...catalog.flatMap(p => p.tables.map(t => t[dialect] ?? t.sqlite))].join('\\n')
    export const createFoundation = (ports: Ports, options?: { readonly off?: readonly string[] }) => connect(plugs, ports, options)
    export function checkFoundation(): string[] {
      return plugs.filter(p => p.check).map(p => {
        if (!p.check?.()) throw Error('Check failed: ' + p.id)
        return p.id
      })
    }
  `)
  const { metafile } = await build({
    metafile: true, entryPoints: [entry], outfile: file, platform: 'browser', format: 'esm', bundle: true, minify: true,
    banner: { js: '/*! @noble/hashes\n' + readFileSync('node_modules/@noble/hashes/LICENSE', 'utf8') + '*/' },
    target: 'es2022', loader: { '.sql': 'text' }, legalComments: 'inline',
    plugins: [{ name: 'portable-builtins', setup(b) {
      // A package door may also lead to Node-only files. They drop out unless a plug really uses one, and then the build stops below.
      b.onResolve({filter: /^node:/}, ({path, namespace}) => namespace !== 'web' && /^node:(crypto|timers\/promises)$/.test(path)
        ? {path, namespace: 'web', sideEffects: false} : {path, external: true, sideEffects: false})
      b.onResolve({filter: /^\.\.?\/.*\.ts$/}, ({path, resolveDir}) => ({path: resolve(resolveDir, path), sideEffects: false}))
      b.onLoad({filter: /.*/, namespace: 'web'}, ({path}) => ({
        resolveDir: process.cwd(),
        contents: path === 'node:crypto' ? `
          import {sha256} from '@noble/hashes/sha2.js'
          import {bytesToHex} from '@noble/hashes/utils.js'
          export {createHmac, randomBytes, timingSafeEqual} from 'node:crypto'
          export const randomUUID = () => globalThis.crypto.randomUUID()
          export const createHash = algorithm => {
            if (algorithm !== 'sha256') throw Error('Only SHA-256')
            return {update: text => ({digest: () => bytesToHex(sha256(new TextEncoder().encode(text)))})}
          }
        ` : 'export const setTimeout = ms => new Promise(resolve => globalThis.setTimeout(resolve, ms))'
      }))
    }}]
  })
  const needsNode = Object.values(metafile.outputs).flatMap(one => one.imports.map(({ path }) => path))
  if (needsNode.length) throw Error('An app plug needs Node: ' + [...new Set(needsNode)].join(', '))
  const built: { checkFoundation(): string[]; catalog: { id: string }[] } = await import(pathToFileURL(file).href)
  const passed = built.checkFoundation()
  const [types] = generateDtsBundle([{ filePath: entry, output: { noBanner: true } }], { preferredConfigPath: resolve('tsconfig.json') })
  if (!types) throw Error('No declarations came out')
  writeFileSync(resolve(out, 'foundation.d.ts'), types)
  const checksum = ['foundation.js', 'foundation.d.ts'].map(name =>
    createHash('sha256').update(readFileSync(resolve(out, name))).digest('hex') + '  ' + name).join('\n')
  writeFileSync(file + '.sha256', checksum + '\n')
  process.stdout.write(`App plugs ${built.catalog.map(p => p.id).join(', ')} · checks ${passed.length}\n`)
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await bundle()
