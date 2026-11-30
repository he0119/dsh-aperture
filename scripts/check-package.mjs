/**
 * 打包自检：把发布时真正会进包的内容过一遍。
 *
 * 判据取发布那一步同一个打包器（`pnpm pack --dry-run --json`）：`files` 的通配、总是包含的文件
 * （`package.json` / `README*` / `LICENSE`）与忽略规则的交互都有边角，复述一遍等于又写一份会和打包器
 * 漂移的实现。发布走 `pnpm publish`，这里与它只差最后那一下 PUT。
 *
 * 断言四类，另加本仓库自己的产物契约：
 * 1. 运行期文件一个都不少；
 * 2. `package.json` 里指向的每个路径都在包里——入口指着空气是「装进宿主才报错」的那类事故；
 * 3. `src/`、`test/`、`node_modules/` 没有被打进包；
 * 4. `cordis.patch.yml` 里 insert 的 `name` 等于本包名。
 *
 * ⚠️ 必须在 `pnpm run build` 之后跑。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const read = path => readFileSync(join(root, path), 'utf8')

/**
 * 找到 pnpm，并给出「怎么跑它」。
 *
 * 优先用 `npm_execpath`：`pnpm run` 会把 pnpm 自己的入口放在这个变量里（corepack 是 `.cjs`，独立二进制
 * 是原生可执行文件），两种都能直接跑，版本就是这次跑脚本的版本。没有这个变量（例如直接
 * `node scripts/check-package.mjs`）时退回 PATH 上的 `pnpm`。
 */
function resolvePnpm() {
  const execpath = process.env.npm_execpath
  if (execpath !== undefined && existsSync(execpath) && basename(execpath).includes('pnpm')) {
    return /\.[cm]?js$/.test(execpath)
      ? { command: process.execPath, args: [execpath], shell: false }
      : { command: execpath, args: [], shell: false }
  }
  // Windows 上 `pnpm` 是 `.cmd`，要经过 shell 才起得来；POSIX 不需要。
  return process.platform === 'win32'
    ? { command: 'pnpm.cmd', args: [], shell: true }
    : { command: 'pnpm', args: [], shell: false }
}

// 缓存与存储写进一次性临时目录：受限环境下用户缓存目录可能不可写，那会以「环境不对」的样子失败。
const sandbox = mkdtempSync(join(tmpdir(), 'dsh-aperture-check-package-'))
const pnpm = resolvePnpm()
let packed
try {
  packed = spawnSync(
    pnpm.command,
    // 跳过生命周期脚本：本包没有 prepack/prepare，但万一将来加了，也不该在自检里顺带跑构建。
    // --ignore-scripts：packageManager 钉在 pnpm 12，这个旗标它认；更早的 pnpm 不认。
    [...pnpm.args, 'pack', '--dry-run', '--json', '--ignore-scripts'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      shell: pnpm.shell,
      env: {
        ...process.env,
        npm_config_cache: sandbox,
        npm_config_store_dir: join(sandbox, 'store'),
        XDG_CACHE_HOME: join(sandbox, 'cache'),
        npm_config_update_notifier: 'false',
        npm_config_ignore_scripts: 'true',
      },
    },
  )
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
assert.equal(packed.status, 0, `pnpm pack 失败：
${packed.stderr || packed.error?.message}`)

const manifest = JSON.parse(packed.stdout)
const shipped = new Set(manifest.files.map(file => file.path))

// 1. 运行期文件：装进宿主之后真的会被读到的那些。
const REQUIRED = [
  'lib/index.js',
  'lib/client.js',
  'lib/types/index.d.ts',
  'cordis.patch.yml',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'README.md',
  'README.en.md',
  'LICENSE',
]
for (const path of REQUIRED) assert.ok(shipped.has(path), `包里缺少运行期文件：${path}（跑过 build 了吗？）`)

// 2. 入口自洽：package.json 里指向的每个路径都必须真的在包里。
function collectPaths(value, out = []) {
  if (typeof value === 'string') {
    if (value.startsWith('./')) out.push(value.slice(2))
  } else if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, out)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectPaths(item, out)
  }
  return out
}
/** `./locale/*.json` 这类条目按形状匹配：通配一条都匹配不到时，宿主会静默回退成包名。 */
function matchesWildcard(pattern, path) {
  const source = pattern
    .split('*')
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*')
  return new RegExp(`^${source}$`).test(path)
}
for (const path of collectPaths({ main: pkg.main, types: pkg.types, exports: pkg.exports, bin: pkg.bin, icon: pkg.icon, dsh: pkg.dsh?.bundle })) {
  if (path.includes('*')) {
    assert.ok([...shipped].some(file => matchesWildcard(path, file)), `package.json 的通配入口匹配不到包里任何文件：${path}`)
    continue
  }
  assert.ok(shipped.has(path), `package.json 指向了包外路径：${path}`)
}

// 3. 不该外泄的东西。
for (const file of shipped) {
  assert.ok(!/^(src|test|node_modules)\//.test(file), `不该进包的目录被打进去了：${file}`)
}

// 4. bundle 补丁里 insert 的 name 必须等于包名，否则装进 profile 会「找不到模块」。
const patch = read(pkg.dsh.bundle.patch)
assert.match(patch, /- insert:/)
assert.ok(patch.includes(pkg.name), 'cordis.patch.yml 里没有本包名')

// 5. 产物契约。
// Host 产物必须导出插件入口。
const host = read(pkg.main)
assert.match(host, /export\s*\{[^}]*\bapply\b/, 'apply 没有出现在 Host 产物的导出里')
assert.match(host, /export\s*\{[^}]*\binject\b/, 'inject 没有出现在 Host 产物的导出里')

// 客户端产物必须是 classic script 契约，模块 id 等于包名。
const client = read(pkg.exports['./client'])
assert.ok(client.startsWith('window.__ModuleLoader__.load('), '客户端产物不是 classic script 契约')
assert.ok(client.includes(JSON.stringify(pkg.name)), '客户端产物里的模块 id 与包名不一致')
assert.match(client, /exports\.apply = apply/)
assert.match(client, /exports\.inject = inject/)

// 客户端只许 require 平台基线模块。
const allowed = new Set(['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client'])
for (const match of client.matchAll(/require\("([^"]+)"\)/g)) {
  assert.ok(allowed.has(match[1]), `客户端产物引入了非基线模块：${match[1]}`)
}

// 语言资源：中英两份都在，且 meta 有标题与说明。
for (const locale of ['zh', 'en']) {
  const dictionary = JSON.parse(read(`locale/${locale}.json`))
  assert.ok(dictionary.meta?.title, `locale/${locale}.json 缺少 meta.title`)
  assert.ok(dictionary.meta?.description, `locale/${locale}.json 缺少 meta.description`)
}

console.log(`check-package: ok（${shipped.size} 个文件）`)