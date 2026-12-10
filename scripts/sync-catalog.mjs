/**
 * 把 leafy-plugin 仓库的 plugins.json 同步成插件进程的内置快照。
 *
 * 内置快照是远端索引与磁盘缓存都不可用时的兜底（离线 / 被墙 / 首次启动）。
 * 它不该手工维护——两份必然漂移，所以以插件仓库的 plugins.json 为唯一来源。
 *
 * 用法：
 *   node scripts/sync-catalog.mjs                       # 默认读 ../leafy-plugin/plugins.json
 *   node scripts/sync-catalog.mjs --source <path>       # 指定索引文件
 *   LEAFY_PLUGIN_INDEX=<path> node scripts/sync-catalog.mjs
 */
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = join(ROOT, 'plugin-host', 'catalog.snapshot.json')

const argSource = process.argv.indexOf('--source')
const source = argSource >= 0
    ? process.argv[argSource + 1]
    : process.env.LEAFY_PLUGIN_INDEX || join(ROOT, '..', 'leafy-plugin', 'plugins.json')

const ID_RE = /^[a-z0-9][a-z0-9-]*$/
const str = (v) => (typeof v === 'string' ? v.trim() : '')

function fail(message) {
    console.error(`同步失败：${message}`)
    process.exit(1)
}

let raw
try {
    raw = JSON.parse(await readFile(resolve(source), 'utf8'))
} catch (err) {
    fail(`读取 ${source} 失败（${err?.message ?? err}）`)
}

if (!Array.isArray(raw?.plugins)) fail('源文件缺少 plugins 数组')

const plugins = []
const seen = new Set()
for (const p of raw.plugins) {
    const id = str(p?.id)
    const description = str(p?.description)
    const homeUrl = str(p?.home_url)
    const downloadUrl = str(p?.download_url)
    if (!ID_RE.test(id)) fail(`插件 id 非法：${JSON.stringify(p?.id)}`)
    if (!description) fail(`插件 ${id} 缺少 description`)
    if (!homeUrl) fail(`插件 ${id} 缺少 home_url`)
    if (!/^https:\/\//i.test(downloadUrl)) fail(`插件 ${id} 的 download_url 必须是 https`)
    if (seen.has(id)) fail(`插件 id 重复：${id}`)
    seen.add(id)
    // 只写索引本身的字段；version / icon 由插件进程刷新时从 plugin.json 补齐
    plugins.push({
        id,
        name: str(p?.name) || id,
        description,
        home_url: homeUrl,
        download_url: downloadUrl,
    })
}

if (plugins.length === 0) fail('源文件里没有可用插件')

const out = { version: Number(raw?.version) || 1, plugins }
await writeFile(TARGET, JSON.stringify(out, null, 2) + '\n', 'utf8')
console.log(`已写入 ${TARGET}：${plugins.length} 个插件（源 ${resolve(source)}）`)
