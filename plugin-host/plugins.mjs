import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { InstalledCatalog, providerKey } from './installed.mjs'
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
        this.catalog = null
        this.instances = new Map()
    }

    /** 由组合根（host.mjs）在接收请求前调用一次。 */
    init({ pluginsDir, dataDir, logger }) {
        this.pluginsDir = pluginsDir
        this.dataDir = dataDir
        this.logger = logger
        this.catalog = new InstalledCatalog(join(pluginsDir, 'installed.json'), logger)
        this.instances.clear()
        return this
    }

    // ---------------------------------------------------------------- 发现

    /**
     * 清单条目 → 运行期 descriptor；元数据全在清单里，不读插件目录。
     * 命令 / 提供者的开关直接内联成 enable 字段。
     */
    descriptorFor(entry) {
        const dirPath = InstalledCatalog.safeDir(this.pluginsDir, entry.dir)
        const disabledCommands = Array.isArray(entry.disabledCommands) ? entry.disabledCommands : []
        const disabledProviders = Array.isArray(entry.disabledProviders) ? entry.disabledProviders : []
        const rawCommands = Array.isArray(entry.commands) ? entry.commands : []
        const rawProviders = Array.isArray(entry.providers) ? entry.providers : []

        const commands = rawCommands.map((c) => {
            const command = commandName(c)
            return {
                command,
                title: typeof c === 'object' ? (c.title ?? command) : command,
                enable: !disabledCommands.includes(command),
            }
        })
        const providers = rawProviders.map((pr) => {
            const toPluginId = pluginTarget(pr)
            const key = providerKey(entry.id, toPluginId, pr?.command)
            return {
                toPluginId,
                command: pr?.command,
                title: pr?.title ?? pr?.command,
                enable: !disabledProviders.includes(key),
            }
        })

        // 页面存在与否在 install 时探测并记进清单，这里只还原绝对路径
        const pagePath = entry.page ? join(dirPath, 'page.html') : undefined

        return {
            id: entry.id,
            name: entry.name ?? entry.id,
            label: entry.label,
            version: entry.version ?? '0.0.0',
            description: entry.description,
            home_url: entry.home_url ?? '',
            state: entry.enabled === false ? 'disabled' : 'enabled',
            error: undefined,
            dirPath,
            pagePath,
            main: entry.main,
            commands,
            providers,
        }
    }

    async discover() {
        const catalog = await this.catalog.load()
        const out = []
        for (const entry of catalog.plugins) {
            try {
                const descriptor = this.descriptorFor(entry)
                // 目录被手工删掉、或实例激活失败时标 error，但不从清单移除
                const instance = this.instances.get(entry.id)
                if (instance?.status === 'error') {
                    descriptor.state = 'error'
                    descriptor.error = String(instance.error?.message ?? instance.error)
                } else {
                    try {
                        await stat(descriptor.dirPath)
                    } catch {
                        descriptor.state = 'error'
                        descriptor.error = '插件目录不存在'
                    }
                }
                out.push(descriptor)
            } catch (err) {
                out.push({
                    id: entry.id, name: entry.name ?? entry.id, version: entry.version ?? '0.0.0',
                    description: entry.description ?? '', home_url: entry.home_url ?? '',
                    state: 'error', error: String(err?.message ?? err),
                    dirPath: '', commands: [], providers: [], main: '',
                })
            }
        }
        return out.sort((a, b) => a.id.localeCompare(b.id))
    }

    async find(id) {
        const found = (await this.discover()).find((p) => p.id === id)
        if (!found) throw new PluginError(ErrorCode.NoPlugin, `插件 ${id} 不存在`)
        return found
    }

    /**
     * 对外清单：去掉内部入口路径（main 只给 PluginInstance 用）。
     * state 只有 启用 / 禁用 / 异常 三态。
     */
    publicInfo(descriptor) {
        const { main, ...rest } = descriptor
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
