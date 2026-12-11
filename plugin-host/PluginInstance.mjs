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
    constructor({ descriptor, dataDir, logger }) {
        this.descriptor = descriptor
        this.dataDir = dataDir
        this.logger = logger
        this.id = descriptor.id
        this.status = 'created'
        this.commands = new Map()
        this.providers = []
        this.handle = null
        this.error = null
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

    registerProvider(targetPluginId, command, options) {
        if (typeof targetPluginId !== 'string' || typeof command !== 'string' || typeof options?.handler !== 'function') {
            throw new PluginError(ErrorCode.UndeclaredProvider, `${this.id} 注册 provider 的参数不完整`)
        }
        if (!this.isDeclaredProvider(targetPluginId, command)) {
            throw new PluginError(
                ErrorCode.UndeclaredProvider,
                `${this.id} 注册了清单未声明的 provider ${targetPluginId}:${command}`,
            )
        }
        const priority = Number.isFinite(Number(options.priority)) ? Number(options.priority) : 0
        this.providers.push({
            providerPluginId: this.id,
            targetPluginId,
            command,
            priority,
            handler: options.handler,
        })
    }

    async activate() {
        if (this.status === 'active') return this
        if (this.status === 'error') throw this.error
        if (this.status === 'disposed') {
            throw new PluginError(ErrorCode.Activate, `插件 ${this.id} 已停用`)
        }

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
                registerCommand: (command, handler) => this.registerCommand(command, handler),
                registerProvider: (target, command, options) => this.registerProvider(target, command, options),
            })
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

    async invoke(command, args) {
        if (this.status !== 'active') await this.activate()
        const handler = this.commands.get(command)
        if (!handler) {
            throw new PluginError(ErrorCode.NoCommand, `插件 ${this.id} 未注册命令 ${command}`)
        }
        this.inFlight++
        try {
            return await withTimeout(handler(args), COMMAND_TIMEOUT, `${this.id}:${command}`)
        } catch (err) {
            throw asPluginError(err, ErrorCode.Internal)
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
        this.commands.clear()
        this.providers.length = 0
        this.handle = null
        this.status = 'disposed'
        this.logger.info(`插件 ${this.id} 已停用`)
    }
}
