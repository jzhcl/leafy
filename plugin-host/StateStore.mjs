import { readFile, writeFile, rename } from 'node:fs/promises'
import { PluginError, ErrorCode } from './errors.mjs'

const empty = () => ({
    disabled: new Set(),
    disabledCommands: {},
    disabledProviders: new Set(),
})

const asArray = (value, label) => {
    if (value === undefined) return []
    if (!Array.isArray(value)) {
        throw new PluginError(ErrorCode.StateCorrupt, `插件状态字段 ${label} 必须是数组`)
    }
    return value
}

/**
 * 插件启停状态：每次请求现读，写操作串行化。
 * 文件损坏时保留原文件并报 E_STATE_CORRUPT，不回退到「全部启用」。
 */
export class StateStore {
    constructor(file, logger) {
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
            throw new PluginError(ErrorCode.StateCorrupt, `读取插件状态失败：${err?.message ?? err}`)
        }

        let parsed
        try {
            parsed = JSON.parse(raw)
        } catch (err) {
            throw new PluginError(
                ErrorCode.StateCorrupt,
                `插件状态文件损坏：${err?.message ?? err}（原文件已保留）`,
            )
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new PluginError(ErrorCode.StateCorrupt, '插件状态文件必须是对象')
        }

        const disabledCommands = parsed.disabledCommands
        if (disabledCommands !== undefined &&
            (typeof disabledCommands !== 'object' || disabledCommands === null || Array.isArray(disabledCommands))) {
            throw new PluginError(ErrorCode.StateCorrupt, '插件状态字段 disabledCommands 必须是对象')
        }

        return {
            disabled: new Set(asArray(parsed.disabled, 'disabled')),
            disabledCommands: { ...disabledCommands },
            disabledProviders: new Set(asArray(parsed.disabledProviders, 'disabledProviders')),
        }
    }

    /** 串行化读-改-写；临时文件 + rename，避免半截 JSON。 */
    async update(mutator) {
        const run = async () => {
            const state = await this.load()
            const result = await mutator(state)
            const payload = {
                disabled: [...state.disabled],
                disabledCommands: state.disabledCommands,
                disabledProviders: [...state.disabledProviders],
            }
            const tmp = `${this.file}.${process.pid}.tmp`
            await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
            await rename(tmp, this.file)
            return result
        }
        const next = this.queue.then(run, run)
        this.queue = next.catch(() => {})
        return next
    }

    static providerKey(providerPluginId, targetPluginId, command) {
        return `${providerPluginId}:${targetPluginId}:${command}`
    }

    static commandEnabled(state, pluginId, command) {
        const list = state.disabledCommands[pluginId]
        return !Array.isArray(list) || !list.includes(command)
    }
}
