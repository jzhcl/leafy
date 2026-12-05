import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 开发期插件索引源：只检索本地 leafy-plugin 仓库。
 * 未来把仓库推到 GitHub 后，把这里换成 raw URL 读取即可，调用方（api.js 的 __catalog）不用改。
 */
export const LOCAL_CATALOG_DIR = 'C:/Code/leafy-plugin'

/** 读取仓库根 plugins.json，补上每个插件的绝对目录，供安装流程使用。 */
export async function readCatalog() {
    const raw = JSON.parse(await readFile(join(LOCAL_CATALOG_DIR, 'plugins.json'), 'utf8'))
    const plugins = (Array.isArray(raw?.plugins) ? raw.plugins : []).map((p) => {
        const rel = String(p?.path ?? '')
        return {
            id: String(p?.id ?? ''),
            name: String(p?.name ?? ''),
            version: String(p?.version ?? ''),
            path: rel,
            dir: join(LOCAL_CATALOG_DIR, rel),
        }
    })
    return { source: LOCAL_CATALOG_DIR, version: raw?.version ?? 1, plugins }
}
