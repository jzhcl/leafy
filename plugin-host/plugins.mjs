import { readFileSync } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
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
        this.locks = new Map()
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
     * 用户已安装的插件 ID 列表：实时同步读 installed.json。
     * 安装/卸载后立即对插件可见；返回已排序的 id 数组。
     * @returns {string[]}
     */
    installedIdsSync() {
        try {
            const parsed = JSON.parse(readFileSync(this.catalog.file, 'utf8'))
            if (!parsed || !Array.isArray(parsed.plugins)) return []
            return parsed.plugins
                .map((p) => p?.id)
                .filter((id) => typeof id === 'string' && id)
                .sort((a, b) => a.localeCompare(b))
        } catch {
            return []
        }
    }

    /**
     * 清单条目 → 运行期 descriptor；元数据全在清单里，不读插件目录。
     * 命令 / 提供者的开关直接内联成 enable 字段。
     */
    descriptorFor(entry) {
        const dirPath = InstalledCatalog.safeDir(this.pluginsDir, entry.dir)
        const disabledCommands = Array.isArray(entry.disabledCommands) ? entry.disabledCommands : []
        const disabledProviders = Array.isArray(entry.disabledProviders) ? entry.disabledProviders : []
        const providerPriorities =
            entry.providerPriorities && typeof entry.providerPriorities === 'object' && !Array.isArray(entry.providerPriorities)
                ? entry.providerPriorities
                : {}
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
            const priority = providerPriorities[key]
            return {
                toPluginId,
                command: pr?.command,
                title: pr?.title ?? pr?.command,
                enable: !disabledProviders.includes(key),
                priority: typeof priority === 'number' && Number.isFinite(priority) ? priority : 0,
            }
        })

        // 页面存在与否在 install 时探测并记进清单，这里只还原绝对路径
        const pagePath = entry.page ? join(dirPath, 'page.html') : undefined
        // icon：本地相对路径拼绝对路径（渲染端走 asset 协议）；远端 http(s) 原样保留
        const iconValue = typeof entry.icon === 'string' ? entry.icon : ''
        const icon = /^https?:\/\//i.test(iconValue) ? iconValue : (iconValue ? join(dirPath, iconValue) : undefined)

        return {
            id: entry.id,
            name: entry.name ?? entry.id,
            alias: entry.alias,
            version: entry.version ?? '0.0.0',
            installedAt: entry.installedAt,
            versionPublishedAt: entry.versionPublishedAt ?? null,
            description: entry.description,
            author: entry.author,
            home_url: entry.home_url ?? '',
            state: entry.enabled === false ? 'disabled' : 'enabled',
            error: undefined,
            dirPath,
            pagePath,
            icon,
            main: entry.main,
            commands,
            providers,
            autoUpdate: entry.autoUpdate !== false,
        }
    }

    async discover() {
        const catalog = await this.catalog.load()
        const out = []
        for (const entry of catalog.plugins) {
            try {
                const descriptor = this.descriptorFor(entry)
                // 被用户禁用的插件保持 disabled：目录缺失/实例异常都不改变它的启停身份，
                // 否则禁用插件会被误判成 error 而进入链式分发/增强计划。
                if (descriptor.state !== 'disabled') {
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
     * 对外摘要：只留跨页面同步需要的字段（列表、来源标签、启停态、更新判断、插件页面入口）。
     * 详情展示与命令编排走 __pluginDetail 按需读取，不进快照。
     */
    publicInfo(descriptor) {
        return {
            id: descriptor.id,
            name: descriptor.name,
            alias: descriptor.alias,
            version: descriptor.version,
            installedAt: descriptor.installedAt,
            pagePath: descriptor.pagePath,
            state: descriptor.state,
            error: descriptor.error,
        }
    }

    // ---------------------------------------------------------------- 实例
    peekInstance(id) {
        return this.instances.get(id) ?? null
    }

    /**
     * 启动时激活所有 enabled 插件。
     * 单个插件激活失败只记日志并标 error，不阻断其它插件与协议就绪。
     * @returns {{ activated: string[], failed: { id: string, error: string }[] }}
     */
    async activateEnabled() {
        const activated = []
        const failed = []
        for (const descriptor of await this.discover()) {
            if (descriptor.state !== 'enabled') continue
            try {
                const instance = await this.instanceFor(descriptor)
                await instance.activate()
                activated.push(descriptor.id)
            } catch (err) {
                const message = String(err?.message ?? err)
                failed.push({ id: descriptor.id, error: message })
                this.logger.warn(`插件 ${descriptor.id} 启动激活失败`, err)
            }
        }
        return { activated, failed }
    }

    async instanceFor(descriptor) {
        let instance = this.instances.get(descriptor.id)
        if (!instance) {
            instance = new PluginInstance({
                descriptor,
                dataDir: this.dataDir,
                logger: this.logger,
                getInstalledPlugins: () => this.installedIdsSync(),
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

    // ---------------------------------------------------------------- 更新辅助

    /** 同一插件的目录 / 实例操作互斥：安装、更新、卸载、开关全部经由它串行。 */
    withLock(id, fn) {
        const next = (this.locks.get(id) ?? Promise.resolve()).then(fn, fn)
        this.locks.set(id, next.catch(() => {}))
        return next
    }

    /** 该插件当前在途的业务请求数（实例不存在视为 0）。 */
    busyCount(id) {
        return this.instances.get(id)?.inFlight ?? 0
    }

    /**
     * 影子实例：按清单条目构建 descriptor 并激活，但不进注册表。
     * 激活失败原样抛出 —— 注册表与已装目录都不受影响，调用方负责清理新目录。
     */
    async activateShadow(entry) {
        const descriptor = this.descriptorFor(entry)
        const instance = new PluginInstance({
            descriptor,
            dataDir: this.dataDir,
            logger: this.logger,
            getInstalledPlugins: () => this.installedIdsSync(),
        })
        await instance.activate()
        return instance
    }

    /** 原子切主：新实例顶掉旧实例成为 id 的当前实例，返回旧实例（可能为 null）。 */
    promote(id, instance) {
        const prev = this.instances.get(id) ?? null
        this.instances.set(id, instance)
        return prev
    }

    /**
     * 孤儿目录清理（启动时跑一次）：更新中途崩溃可能留下「新目录已落盘、清单未切换」
     * 的 <id>@<version> 残骸。只清带 @ 的版本化目录（老式 id 目录不属于本机制），
     * 且必须不被清单引用；路径越界的一律不碰。
     */
    async gcOrphanDirs() {
        const referenced = new Set((await this.catalog.load()).plugins.map((p) => p.dir))
        let dirents
        try {
            dirents = await readdir(this.pluginsDir, { withFileTypes: true })
        } catch {
            return
        }
        for (const d of dirents) {
            if (!d.isDirectory() || !d.name.includes('@') || referenced.has(d.name)) continue
            const target = resolve(this.pluginsDir, d.name)
            if (!target.startsWith(resolve(this.pluginsDir) + sep)) continue
            await rm(target, { recursive: true, force: true }).catch((err) => {
                this.logger?.warn(`清理孤儿插件目录 ${d.name} 失败`, err)
            })
            this.logger?.info(`已清理孤儿插件目录 ${d.name}`)
        }
    }
}

export const plugins = new PluginRegistry()
