import { createRpcServer } from './rpc.mjs'
import { PluginError, ErrorCode } from './errors.mjs'

export const PROTOCOL = 3

/** 全局能力表：api.js 在模块加载时调用 handle() 自注册。 */
export const METHOD_HANDLERS = new Map()

const IDENT = /^[A-Za-z_$][\w$]*$/

/**
 * handler 形参名同时是请求体的键名，调度时按名取值展开为位置参数。
 * 约束：形参只能是简单标识符（可带默认值）；插件进程跑源码、不打包，形参名不会被改写。
 */
function paramNames(handler) {
    const src = Function.prototype.toString.call(handler).trim()
    let head
    const arrowWithParens = src.match(/^(?:async\s*)?\(([^)]*)\)\s*=>/)
    const arrowSingle = src.match(/^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/)
    const classic = src.match(/^(?:async\s+)?function\s*[\w$]*\s*\(([^)]*)\)/)
    if (arrowWithParens) head = arrowWithParens[1]
    else if (arrowSingle) head = arrowSingle[1]
    else if (classic) head = classic[1]
    else throw new PluginError(ErrorCode.Internal, `无法解析能力签名：${src.slice(0, 80)}`)

    const names = head.split(',').map((s) => s.trim().split('=')[0].trim()).filter(Boolean)
    for (const name of names) {
        if (!IDENT.test(name)) {
            throw new PluginError(ErrorCode.Internal, `能力形参必须是简单标识符：${name}`)
        }
    }
    return names
}

/** 注册一个对外能力；api.js 在模块加载时调用。 */
export function handle(method, func) {
    if (typeof method !== 'string' || !method) {
        throw new PluginError(ErrorCode.Internal, '能力名必须是非空字符串')
    }
    if (typeof func !== 'function') {
        throw new PluginError(ErrorCode.Internal, `能力 ${method} 的 handler 不是函数`)
    }
    if (METHOD_HANDLERS.has(method)) {
        throw new PluginError(ErrorCode.Internal, `能力重复注册：${method}`)
    }
    METHOD_HANDLERS.set(method, { handler: func, names: paramNames(func) })
}

/** 一次请求：方法名 + 请求体对象。 */
export class Request {
    constructor(method, params) {
        this.method = method
        this.params = params
    }
}

/**
 * 框架层：持有能力表、查表调度、404、HTTP RPC 启停，以及请求级日志。
 * 响应形状由 api.js 的 handler 与 formatError 决定。
 */
export class Server {
    constructor({ token, logger, formatError }) {
        if (typeof formatError !== 'function') {
            throw new PluginError(ErrorCode.Internal, '缺少 formatError（应由 api.js 提供）')
        }
        this.map = METHOD_HANDLERS
        this.logger = logger
        this.formatError = formatError
        this.rpc = createRpcServer({
            token,
            logger,
            dispatch: (method, params) => this.dispatch(new Request(method, params)),
        })
    }

    async start(port) {
        const actual = await this.rpc.listen(port)
        this.rpc.onError((err) => this.logger.error(`监听失败：${err?.message ?? err}`))
        this.logger.info(`已装配 ${this.map.size} 个能力，监听 127.0.0.1:${actual}`)
        return actual
    }

    async stop() {
        await this.rpc.close()
    }

    /** 查表 → 按形参名展开请求体 → 返回完整结构化响应；异常与 404 都交给 api 格式化。 */
    async dispatch(request) {
        const started = Date.now()
        const label = String(request.method ?? '').slice(0, 120)
        const entry = this.map.get(request.method)
        if (!entry) {
            const err = new PluginError(ErrorCode.UnknownMethod, `未知方法：${request.method}`)
            this.logger.error(`RPC ${label} ${Date.now() - started}ms 失败`, err)
            return this.formatError(err)
        }
        try {
            const body = request.params && typeof request.params === 'object' ? request.params : {}
            const response = await entry.handler(...entry.names.map((name) => body[name]))
            this.logger.info(`RPC ${label} ${Date.now() - started}ms ok`)
            return response
        } catch (err) {
            this.logger.error(`RPC ${label} ${Date.now() - started}ms 失败`, err)
            return this.formatError(err)
        }
    }
}
