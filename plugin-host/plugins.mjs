import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { StateStore } from './StateStore.mjs'
import { PluginInstance } from './PluginInstance.mjs'
import { PluginError, ErrorCode } from './errors.mjs'

const commandName = (c) => (typeof c === 'string' ? c : c?.command)
const pluginTarget = (p) => p?.targetPlugin ?? p?.targetPluginId

/**
 * 插件注册表：发现插件目录、构造清单、管理实例生命周期与启停状态。
 * 模块级单例，供 api.js 读取全部插件及其状态。
 */
class PluginRegistry {
    constructor() {
        this.pluginsDir = ''
        this.dataDir = ''
        this.logger = null
        this.state = null
        this.instances = new Map()
    }

    /** 由组合根（host.mjs）在接收请求前调用一次。 */
    init({ pluginsDir, dataDir, logger }) {
        this.pluginsDir = pluginsDir
        this.dataDir = dataDir
        this.logger = logger
        this.state = new StateStore(join(pluginsDir, 'plugins.json'), logger)
        this.instances.clear()
        return this
    }

    // ---------------------------------------------------------------- 发现

    async descriptorFor(dir, dirPath, state) {
        const manifestPath = join(dirPath, 'plugin.json')
        let manifest
        try {
            manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
        } catch (err) {
            return {
                id: dir, name: dir, version: '0.0.0',
                enabled: false, state: 'error', error: `plugin.json 读取失败：${err?.message ?? err}`,
                dirPath, commands: [], menus: [], providers: [],
                config: { commands: {}, providers: {} }, main: '',
            }
        }

        const id = typeof manifest.id === 'string' && manifest.id ? manifest.id : dir
        const contributions = manifest.contributions ?? {}
        const commands = Array.isArray(contributions.commands) ? contributions.commands : []
        const providers = Array.isArray(contributions.providers) ? contributions.providers : []
        const error = typeof manifest.main !== 'string' || !manifest.main ? '缺少 main 入口' : undefined

        // 一个插件只有一个页面：目录根下的 page.html；存在即给绝对路径，供渲染端转 asset:// 加载。
        const pageFile = join(dirPath, 'page.html')
        let pagePath
        try {
            if ((await stat(pageFile)).isFile()) pagePath = pageFile
        } catch {
            // 没有 page.html：该插件不提供设置页
        }

        return {
            id,
            name: manifest.name ?? id,
            label: manifest.label,
            version: manifest.version ?? '0.0.0',
            description: manifest.description,
            author: manifest.author,
            homePage: manifest.homePage,
            enabled: !state.disabled.has(id),
            state: error ? 'error' : 'installed',
            error,
            dirPath,
            pagePath,
            main: manifest.main,
            commands,
            menus: Array.isArray(contributions.menus) ? contributions.menus : [],
            providers,
            config: {
                commands: Object.fromEntries(
                    commands.map((c) => {
                        const name = commandName(c)
                        return [name, { enabled: StateStore.commandEnabled(state, id, name) }]
                    }).filter(([k]) => k),
                ),
                providers: Object.fromEntries(
                    providers.map((p) => {
                        const key = StateStore.providerKey(id, pluginTarget(p), p?.command)
                        return [key, { enabled: !state.disabledProviders.has(key) }]
                    }).filter(([k]) => !k.includes('undefined')),
                ),
            },
        }
    }

    async discover() {
        const state = await this.state.load()
        let entries
        try {
            entries = await readdir(this.pluginsDir, { withFileTypes: true })
        } catch {
            return []
        }

        const out = []
        for (const entry of entries) {
            if (!entry.isDirectory()) continue
            const dirPath = join(this.pluginsDir, entry.name)
            try {
                await stat(join(dirPath, 'plugin.json'))
            } catch {
                continue
            }
            out.push(await this.descriptorFor(entry.name, dirPath, state))
        }
        return out.sort((a, b) => a.id.localeCompare(b.id))
    }

    async find(id) {
        const found = (await this.discover()).find((p) => p.id === id)
        if (!found) throw new PluginError(ErrorCode.NoPlugin, `插件 ${id} 不存在`)
        return found
    }

    /** 对外清单：去掉内部入口路径，并补上实例的运行态。 */
    publicInfo(descriptor) {
        const { main, ...rest } = descriptor
        const instance = this.instances.get(descriptor.id)
        if (instance?.status === 'active') rest.state = 'active'
        return rest
    }

    // ---------------------------------------------------------------- 实例

    async instanceFor(descriptor) {
        let instance = this.instances.get(descriptor.id)
        if (!instance) {
            instance = new PluginInstance({
                descriptor,
                dataDir: this.dataDir,
                logger: this.logger,
            })
            this.instances.set(descriptor.id, instance)
        }
        return instance
    }

    async dispose(id) {
        const instance = this.instances.get(id)
        if (!instance) return
        this.instances.delete(id)
        await instance.dispose()
    }

    async disposeAll() {
        for (const id of [...this.instances.keys()]) await this.dispose(id)
    }
}

export const plugins = new PluginRegistry()
