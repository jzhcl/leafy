import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createContext } from './Context.mjs'
import { PluginError, ErrorCode, asPluginError, withTimeout } from './errors.mjs'

const SETUP_TIMEOUT = 10_000
const COMMAND_TIMEOUT = 30_000
const DISPOSE_TIMEOUT = 5_000

const commandName = (c) => (typeof c === 'string' ? c : c?.command)

/**
 * 一个插件的运行实例：清单 + ctx + setup 返回的句柄 + 注册进来的命令 / provider。
 * 插件状态为实例私有。
 */
export class PluginInstance {
    constructor({ descriptor, dataDir, logger, getInstalledPlugins }) {
        this.descriptor = descriptor
        this.dataDir = dataDir
        this.logger = logger
        this.getInstalledPlugins = getInstalledPlugins
        this.id = descriptor.id
        this.status = 'created'
        this.commands = new Map()
        this.providers = []
        /** ctx.view.onOpen / onClose 注册的回调；渲染端通知视图开关时触发 */
        this.viewOpenHandlers = []
        this.viewCloseHandlers = []
        /** ctx.view.handle 注册的 action → handler；页面主动请求时调用 */
        this.viewCallHandlers = new Map()
        this.handle = null
        /** ctx.storage（含内部 ready / flush），用于激活前解密与停用时冲刷落盘 */
        this.storage = null
        this.error = null
        /** 并发激活去重：同一实例同时被多条链/聚合调用时共用同一次 setup，避免重复注册命令 */
        this.activating = null
        /** 在途业务请求数：invoke 期间 +1，结束 -1。自动更新据此判断「用户正在使用」 */
        this.inFlight = 0
    }

    isDeclaredCommand(command) {
        return (this.descriptor.commands ?? []).some((c) => commandName(c) === command)
    }

    /** provider 条目形如 { toPluginId, command, title, enable } */
    isDeclaredProvider(targetPluginId, command) {
        return (this.descriptor.providers ?? []).some((p) =>
            (p?.toPluginId ?? p?.targetPlugin ?? p?.targetPluginId) === targetPluginId && p?.command === command,
        )
    }

    registerCommand(command, handler) {
        if (typeof command !== 'string' || !command) {
            throw new PluginError(ErrorCode.UndeclaredCommand, `${this.id} 注册命令时缺少合法命令名`)
        }
        if (typeof handler !== 'function') {
            throw new PluginError(ErrorCode.UndeclaredCommand, `${this.id} 注册命令 ${command} 的 handler 不是函数`)
        }
        if (!this.isDeclaredCommand(command)) {
            throw new PluginError(
                ErrorCode.UndeclaredCommand,
                `${this.id} 注册了清单未声明的命令 ${command}`,
            )
        }
        if (this.commands.has(command)) {
            throw new PluginError(ErrorCode.DuplicateCommand, `${this.id} 重复注册命令 ${command}`)
        }
        this.commands.set(command, handler)
    }

    registerProvider(targetPluginId, command, handler) {
        if (typeof targetPluginId !== 'string' || typeof command !== 'string' || typeof handler !== 'function') {
            throw new PluginError(ErrorCode.UndeclaredProvider, `${this.id} 注册 provider 的参数不完整`)
        }
        if (!this.isDeclaredProvider(targetPluginId, command)) {
            throw new PluginError(
                ErrorCode.UndeclaredProvider,
                `${this.id} 注册了清单未声明的 provider ${targetPluginId}:${command}`,
            )
        }
        // 优先级由宿主侧用户调整，插件注册的 provider 一律 0 起步。
        this.providers.push({
            providerPluginId: this.id,
            targetPluginId,
            command,
            priority: 0,
            handler,
        })
    }

    /** 渲染端通知视图已打开 */
    notifyViewOpen() {
        if (this.status !== 'active') return
        for (const handler of this.viewOpenHandlers) {
            try { handler() } catch (err) { this.logger.warn(`插件 ${this.id} onOpen 回调出错`, err) }
        }
    }

    /** 渲染端通知视图已关闭 */
    notifyViewClose() {
        if (this.status !== 'active') return
        for (const handler of this.viewCloseHandlers) {
            try { handler() } catch (err) { this.logger.warn(`插件 ${this.id} onClose 回调出错`, err) }
        }
    }

    /** 注册视图请求处理器；重复注册同一 action 抛错 */
    registerViewHandler(action, handler) {
        if (typeof action !== 'string' || !action || typeof handler !== 'function') {
            throw new PluginError(ErrorCode.Internal, `${this.id} 注册 view handler 的参数不完整`)
        }
        if (this.viewCallHandlers.has(action)) {
            throw new PluginError(ErrorCode.Internal, `${this.id} 重复注册 view handler ${action}`)
        }
        this.viewCallHandlers.set(action, handler)
    }

    /** 页面请求某个 action：返回 handler 的值，未注册抛错由上层转 Result */
    async callViewHandler(action, event) {
        const handler = this.viewCallHandlers.get(action)
        if (!handler) throw new PluginError(ErrorCode.Internal, `视图处理器 ${action} 未注册`)
        return await withTimeout(handler(event), COMMAND_TIMEOUT, `${this.id}:view:${action}`)
    }

    async activate() {
        if (this.status === 'active') return this
        if (this.status === 'error') throw this.error
        if (this.status === 'disposed') {
            throw new PluginError(ErrorCode.Activate, `插件 ${this.id} 已停用`)
        }
        // 并发激活去重：聚合请求会同时从多个 receiver 的链调用同一插件，
        // 若各自跑一遍 setup 会触发「重复注册命令」。共用同一 Promise。
        if (!this.activating) {
            this.activating = this.runActivate().finally(() => {
                this.activating = null
            })
        }
        return this.activating
    }

    async runActivate() {
        try {
            const entry = join(this.descriptor.dirPath, this.descriptor.main)
            const href = `${pathToFileURL(entry).href}?v=${Date.now()}`
            const mod = await withTimeout(import(href), SETUP_TIMEOUT, `加载 ${this.id}`)
            if (typeof mod.setup !== 'function') {
                throw new PluginError(ErrorCode.NoSetup, `插件 ${this.id} 未导出 setup(ctx)`)
            }

            const ctx = createContext({
                descriptor: this.descriptor,
                dataDir: this.dataDir,
                logger: this.logger,
                getInstalledPlugins: this.getInstalledPlugins,
                registerCommand: (command, handler) => this.registerCommand(command, handler),
                registerProvider: (target, command, handler) => this.registerProvider(target, command, handler),
                view: {
                    onOpen: (handler) => this.viewOpenHandlers.push(handler),
                    onClose: (handler) => this.viewCloseHandlers.push(handler),
                    handle: (action, handler) => this.registerViewHandler(action, handler),
                },
            })
            this.storage = ctx.storage
            await ctx.storage.ready()
            const handle = await withTimeout(mod.setup(ctx), SETUP_TIMEOUT, `插件 ${this.id} setup`)
            if (handle != null && typeof handle !== 'object') {
                throw new PluginError(ErrorCode.Activate, `插件 ${this.id} 的 setup 必须返回对象或 undefined`)
            }
            this.handle = handle ?? {}
            if (this.handle.dispose !== undefined && typeof this.handle.dispose !== 'function') {
                throw new PluginError(ErrorCode.Activate, `插件 ${this.id} 的 dispose 必须是函数`)
            }

            this.status = 'active'
            this.logger.info(`插件 ${this.id} 已激活（${this.commands.size} 命令 / ${this.providers.length} provider）`)
            return this
        } catch (err) {
            this.error = asPluginError(err, ErrorCode.Activate)
            this.status = 'error'
            this.logger.error(`插件 ${this.id} 激活失败`, this.error)
            throw this.error
        }
    }

    /**
     * 调用插件命令。
     *
     * 错误语义（契约命令的链式执行依赖）分两层：
     *  - handler 自己 throw 的错误原样向上抛 → 调用方归为 failure（插件主动失败，message 给用户）；
     *  - 激活失败 / 未注册命令 / 超时等本方法或 withTimeout 抛出的 PluginError →
     *    调用方归为 error（调用层错误）。
     */
    async invoke(command, args) {
        if (this.status !== 'active') await this.activate()
        const handler = this.commands.get(command)
        if (!handler) {
            throw new PluginError(ErrorCode.NoCommand, `插件 ${this.id} 未注册命令 ${command}`)
        }
        this.inFlight++
        try {
            return await withTimeout(handler(args), COMMAND_TIMEOUT, `${this.id}:${command}`)
        } finally {
            this.inFlight--
        }
    }

    async dispose() {
        if (this.status === 'disposed') return
        if (this.handle?.dispose) {
            try {
                await withTimeout(this.handle.dispose(), DISPOSE_TIMEOUT, `插件 ${this.id} dispose`)
            } catch (err) {
                this.logger.warn(`插件 ${this.id} dispose 出错`, err)
            }
        }
        if (this.storage?.flush) {
            try {
                await this.storage.flush()
            } catch (err) {
                this.logger.warn(`插件 ${this.id} 存储落盘失败`, err)
            }
        }
        this.storage = null
        this.commands.clear()
        this.providers.length = 0
        this.viewOpenHandlers.length = 0
        this.viewCloseHandlers.length = 0
        this.viewCallHandlers.clear()
        this.handle = null
        this.status = 'disposed'
        this.logger.info(`插件 ${this.id} 已停用`)
    }
}
