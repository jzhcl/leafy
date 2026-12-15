/** 插件进程的错误码。跨 RPC 边界稳定，渲染端可按 code 区分提示。 */
export const ErrorCode = Object.freeze({
    NoPlugin: 'E_NO_PLUGIN',
    Disabled: 'E_DISABLED',
    NoCommand: 'E_NO_COMMAND',
    NoSetup: 'E_NO_SETUP',
    InvalidArg: 'E_INVALID_ARG',
    Activate: 'E_ACTIVATE',
    DuplicateCommand: 'E_DUPLICATE_COMMAND',
    UndeclaredCommand: 'E_UNDECLARED_COMMAND',
    UndeclaredProvider: 'E_UNDECLARED_PROVIDER',
    Timeout: 'E_TIMEOUT',
    StateCorrupt: 'E_STATE_CORRUPT',
    UnknownMethod: 'E_NO_METHOD',
    Parse: 'E_PARSE',
    Token: 'E_TOKEN',
    Internal: 'E_INTERNAL',
})

/** 插件域错误：code 是契约的一部分，message 给人看，details 给排查用。 */
export class PluginError extends Error {
    constructor(code, message, details) {
        super(message)
        this.name = 'PluginError'
        this.code = code
        if (details !== undefined) this.details = details
    }

    toJSON() {
        const out = { code: this.code, message: this.message }
        if (this.details !== undefined) out.details = this.details
        return out
    }
}

/** 把任意抛出物收敛成 PluginError，避免错误码在边界上漂移。 */
export function asPluginError(err, code = ErrorCode.Internal) {
    if (err instanceof PluginError) return err
    const message = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 500)
    return new PluginError(code, message || '未知错误')
}

/** 预置契约错误类：message 是用户提示文案，code 是类型标注 */
export class BadRequest extends Error {
    constructor(message = '请求参数不合法') {
        super(message)
        this.name = 'BadRequest'
        this.code = 'bad-request'
    }
}

export class RequireLoginError extends Error {
    constructor(message = '需要登录后才能继续') {
        super(message)
        this.name = 'RequireLoginError'
        this.code = 'login-required'
    }
}

export class RequireVIPError extends Error {
    constructor(message = '需要会员权限才能播放') {
        super(message)
        this.name = 'RequireVIPError'
        this.code = 'vip-required'
    }
}

export class NetworkError extends Error {
    constructor(message = '网络请求失败') {
        super(message)
        this.name = 'NetworkError'
        this.code = 'network'
    }
}

export class UnavailableError extends Error {
    constructor(message = '资源不可用') {
        super(message)
        this.name = 'UnavailableError'
        this.code = 'unavailable'
    }
}

/** 通过 ctx.sdk.errors 暴露给插件的预置错误类集合 */
export const contractErrors = Object.freeze({
    BadRequest,
    RequireLoginError,
    RequireVIPError,
    NetworkError,
    UnavailableError,
})

/** 所有第三方代码调用都带上限，防止一个插件卡死整个进程 */
export function withTimeout(task, ms, label) {
    let timer
    const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new PluginError(ErrorCode.Timeout, `${label} 超时（${ms}ms）`)), ms)
        timer.unref?.()
    })
    return Promise.race([Promise.resolve(task), limit]).finally(() => clearTimeout(timer))
}
