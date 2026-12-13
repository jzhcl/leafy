/**
 * 能力表与调度。
 */
import { PluginError, ErrorCode } from './errors.mjs'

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

/** 解析 handler 形参名；包装器可用 names 显式指定 */
export { paramNames }

/**
 * 注册一个对外能力；api.js 在模块加载时调用。
 * names 缺省时由 handler 源码解析；包装过的 handler 必须显式传入原名。
 */
export function handle(method, func, names = undefined) {
    if (typeof method !== 'string' || !method) {
        throw new PluginError(ErrorCode.Internal, '能力名必须是非空字符串')
    }
    if (typeof func !== 'function') {
        throw new PluginError(ErrorCode.Internal, `能力 ${method} 的 handler 不是函数`)
    }
    if (METHOD_HANDLERS.has(method)) {
        throw new PluginError(ErrorCode.Internal, `能力重复注册：${method}`)
    }
    METHOD_HANDLERS.set(method, { handler: func, names: names ?? paramNames(func) })
}
/**
 * 查表 → 按形参名展开请求体 → 返回完整结构化响应；异常与 404 都交给 formatError。
 * 返回的是业务响应（{code:200,...} / {code:400,...}），传输层原样装进 res.result。
 */
export function createDispatcher({ formatError, logger }) {
    if (typeof formatError !== 'function') {
        throw new PluginError(ErrorCode.Internal, '缺少 formatError（应由 api.js 提供）')
    }
    return async function dispatch(method, params, config) {
        const started = Date.now()
        const label = String(method ?? '').slice(0, 120)
        const entry = METHOD_HANDLERS.get(method)
        if (!entry) {
            const err = new PluginError(ErrorCode.UnknownMethod, `未知方法：${method}`)
            logger.error(`RPC ${label} ${Date.now() - started}ms 失败`, err)
            return formatError(err)
        }
        try {
            const body = params && typeof params === 'object' ? params : {}
            // `config` 是保留形参名：从信封顶层取，不参与 params 取值。
            const response = await entry.handler(
                ...entry.names.map((name) => (name === 'config' ? config : body[name])),
            )
            logger.info(`RPC ${label} ${Date.now() - started}ms ok`)
            return response
        } catch (err) {
            logger.error(`RPC ${label} ${Date.now() - started}ms 失败`, err)
            return formatError(err)
        }
    }
}