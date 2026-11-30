/**
 * 打包自检：manifest 与构建产物必须对得上。
 *
 * 检查的都是装进 profile 之后才会出问题、但构建阶段就能发现的东西：exports 是否落地、bundle 补丁
 * 插的是不是这个包、Host 与客户端产物有没有导出 apply/inject、客户端还是不是 classic script 契约、
 * files 有没有把运行时文件带上。
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'

const root = new URL('..', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const read = path => readFileSync(new URL(path, root), 'utf8')
const exists = path => existsSync(new URL(path, root))

assert.equal(typeof manifest.name, 'string')
assert.equal(manifest.type, 'module')
assert.equal(manifest.main, 'lib/index.js')
assert.equal(manifest.icon, './icon.svg')

// 导出路径必须存在（link 安装时不会跑构建，产物得先有）。
assert.ok(exists(manifest.main), `缺少宿主产物 ${manifest.main}，先跑 pnpm run build`)
assert.ok(exists(manifest.exports['.'].types), `缺少 ${manifest.exports['.'].types}`)
assert.ok(exists(manifest.exports['./client']), `缺少客户端产物 ${manifest.exports['./client']}`)
assert.ok(exists(manifest.icon), '缺少图标')

// bundle 补丁必须存在，并且真的插入了本包这一行。
const patch = read(manifest.dsh.bundle.patch)
assert.match(patch, /- insert:/)
assert.ok(patch.includes(manifest.name), 'cordis.patch.yml 里没有本包名')

// Host 产物导出 apply 与 inject：前者是插件入口，后者声明它要等哪些服务。
const host = read(manifest.main)
assert.match(host, /export\s*\{[^}]*\bapply\b/, 'lib/index.js 没有导出 apply')
assert.match(host, /export\s*\{[^}]*\binject\b/, 'lib/index.js 没有导出 inject')

// 客户端产物必须是 classic script 契约，导出 apply/inject，模块 id 等于包名。
const client = read(manifest.exports['./client'])
assert.ok(client.startsWith('window.__ModuleLoader__.load('), 'lib/client.js 不是 classic script 契约')
assert.ok(client.includes(JSON.stringify(manifest.name)), 'lib/client.js 里的模块 id 与包名不一致')
assert.match(client, /exports\.apply = apply/)
assert.match(client, /exports\.inject = inject/)

// 客户端产物只许 require 平台基线模块。官方控件库的基线模块是 `/client` 子路径——包根本身指向
// Host 侧的产物，浏览器里没有对应的模块表条目，带上它运行时会解析不到。
const requires = [...client.matchAll(/require\("([^"]+)"\)/g)].map(match => match[1])
const allowed = new Set(['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client'])
for (const specifier of requires) {
  assert.ok(allowed.has(specifier), `客户端产物引入了非基线模块：${specifier}`)
}

// files 要把运行时需要的东西一起带上。
for (const required of ['lib', 'locale/*.json', 'icon.svg', 'cordis.patch.yml', 'README.md', 'README.en.md', 'LICENSE']) {
  assert.ok(manifest.files.includes(required), `package.json 的 files 缺少 ${required}`)
}

// 语言资源：中英两份都在，且 meta 有标题与说明。
for (const locale of ['zh', 'en']) {
  const dictionary = JSON.parse(read(`locale/${locale}.json`))
  assert.ok(dictionary.meta?.title, `locale/${locale}.json 缺少 meta.title`)
  assert.ok(dictionary.meta?.description, `locale/${locale}.json 缺少 meta.description`)
}

console.log('check-package: ok')
