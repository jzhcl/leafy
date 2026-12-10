import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { PluginError, ErrorCode } from './errors.mjs'

const FILE_VERSION = 1

const empty = () => ({ version: FILE_VERSION, plugins: [] })

/**
 * Provider 开关的键：providerId:toPluginId:command。
 * 同一个插件可以对同一个目标插件的多个命令提供实现，所以三段缺一不可。
 */
export const providerKey = (providerPluginId, toPluginId, command) =>
    `${providerPluginId}:${toPluginId}:${command}`

/**
 * 已安装清单：宿主通过它认识插件，不再扫插件目录。
 * 安装时写入全部元数据，用户直接改文件系统不算数，改这份清单才算。
 * 写操作串行化 + 临时文件 rename，避免半截 JSON。
 */
export class InstalledCatalog {
    constructor(file, logger = null) {
        this.file = file
        this.logger = logger
        this.queue = Promise.resolve()
    }

    async load() {
        let raw
        try {
            raw = await readFile(this.file, 'utf8')
        } catch (err) {
            if (err?.code === 'ENOENT') return empty()
            throw new PluginError(ErrorCode.StateCorrupt, `读取已安装清单失败：${err?.message ?? err}`)
        }
        let parsed
        try {
            parsed = JSON.parse(raw)
        } catch (err) {
            throw new PluginError(ErrorCode.StateCorrupt, `已安装清单损坏：${err?.message ?? err}`)
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.plugins)) {
            throw new PluginError(ErrorCode.StateCorrupt, '已安装清单格式不对')
        }
        return { version: Number(parsed.version) || FILE_VERSION, plugins: parsed.plugins }
    }

    /** 串行化读-改-写 */
    async update(mutator) {
        const run = async () => {
            const catalog = await this.load()
            const result = await mutator(catalog)
            await mkdir(dirname(this.file), { recursive: true })
            const tmp = `${this.file}.${process.pid}.tmp`
            await writeFile(tmp, JSON.stringify(catalog, null, 2) + '\n', 'utf8')
            await rename(tmp, this.file)
            return result
        }
        const next = this.queue.then(run, run)
        this.queue = next.catch(() => {})
        return next
    }

    async find(id) {
        return (await this.load()).plugins.find((p) => p.id === id) ?? null
    }

    /**
     * 校验插件目录确实落在 pluginsDir 下，防止清单里的 dir 越界。
     * @returns {string} 解析后的绝对路径
     */
    static safeDir(pluginsDir, dir) {
        const root = resolve(pluginsDir)
        const target = resolve(root, dir ?? '')
        if (target === root || !target.startsWith(root + sep)) {
            throw new PluginError(ErrorCode.Internal, `插件目录越界：${dir}`)
        }
        return target
    }
}

/** 已安装清单里的 id 去重：写之前挡一道，避免并发安装写进两条 */
export function assertUnique(catalog, id) {
    if (catalog.plugins.some((p) => p.id === id)) {
        throw new PluginError(ErrorCode.Internal, `插件 ${id} 已安装`)
    }
}
