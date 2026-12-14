/**
 * 插件自定义视图桥（宿主渲染端）
 */

/** 页面主动请求的转发 handler：{pluginId, action, payload} → Result */
type ViewCallHandler = (params: unknown) => unknown | Promise<unknown>

/** 宿主 → 页面：后端请求转发 */
interface RequestToView {
    type: 'lv:request'
    id: string
    action: string
    payload?: unknown
}
/** 宿主 → 页面：页面主动请求的回执 */
interface ReplyToView {
    type: 'lv:reply'
    id: string
    ok: boolean
    data?: unknown
    error?: string
}
/** 宿主 → 页面：后端单向推送 */
interface PushToView {
    type: 'lv:push'
    action: string
    payload?: unknown
}
/** 宿主 → 页面：注入宿主主题变量（--color-*） */
interface ThemeToView {
    type: 'lv:theme'
    vars: Record<string, string>
}

/** view.request 等页面回执的超时（ms） */
const REPLY_TIMEOUT = 3000

/** 已挂载的视图 iframe：pluginId → element */
const frames = new Map<string, HTMLIFrameElement>()
/** 页面主动请求的 in-flight：id → { resolve, timer } */
const pendingCalls = new Map<string, { resolve: (r: unknown) => void; timer: number }>()
let nextId = 1

/** 由 event.source 反查 pluginId */
export function findPluginBySource(source: MessageEventSource | null): string | null {
    if (!source) return null
    for (const [pluginId, el] of frames) {
        if (el.contentWindow === source) return pluginId
    }
    return null
}

export function registerViewFrame(pluginId: string, el: HTMLIFrameElement): void {
    frames.set(pluginId, el)
}

export function unregisterViewFrame(pluginId: string): void {
    frames.delete(pluginId)
}

/** 是否挂载了某插件的视图 */
export function hasViewFrame(pluginId: string): boolean {
    return frames.has(pluginId)
}

/**
 * 抽取宿主当前的 --color-* 变量，用于注入插件 iframe。
 */
export function getThemeVars(): Record<string, string> {
    const vars: Record<string, string> = {}
    if (typeof window === 'undefined' || !window.getComputedStyle) return vars
    const style = window.getComputedStyle(document.documentElement)
    for (let i = 0; i < style.length; i++) {
        const name = style.item(i)
        if (name.startsWith('--color-')) vars[name] = style.getPropertyValue(name).trim()
    }
    return vars
}

/** 宿主 → 页面：注入主题变量。iframe 加载完成后调用一次。 */
export function sendThemeToFrame(pluginId: string): void {
    const el = frames.get(pluginId)
    if (!el?.contentWindow) return
    const frame: ThemeToView = { type: 'lv:theme', vars: getThemeVars() }
    el.contentWindow.postMessage(frame, '*')
}

/** 宿主 → 页面：后端单向推送（ctx.view.send） */
export function pushToView(pluginId: string, action: string, payload: unknown): boolean {
    const el = frames.get(pluginId)
    if (!el?.contentWindow) return false
    const frame: PushToView = { type: 'lv:push', action, payload }
    el.contentWindow.postMessage(frame, '*')
    return true
}

/**
 * 后端 → 页面：发请求并等页面回执。
 * @returns Result<T> —— 页面侧构造，宿主原样透传；未挂载 / 超时本地构造失败 Result。
 */
export async function requestView<T>(
    pluginId: string,
    action: string,
    payload: unknown,
): Promise<Result<T>> {
    const el = frames.get(pluginId)
    if (!el?.contentWindow) return { success: false, error: '插件视图未打开' }

    const id = `vr:${nextId++}`
    const result = await new Promise<Result<T>>((resolve) => {
        const timer = window.setTimeout(() => {
            pendingCalls.delete(id)
            resolve({ success: false, error: `视图响应超时（${REPLY_TIMEOUT / 1000}s）` })
        }, REPLY_TIMEOUT)
        pendingCalls.set(id, {
            resolve: (r) => resolve(r as Result<T>),
            timer,
        })
        const frame: RequestToView = { type: 'lv:request', id, action, payload }
        el.contentWindow!.postMessage(frame, '*')
    })
    return result
}

/** 宿主 → 页面：回执页面主动发起的请求 */
export function replyView(
    pluginId: string,
    id: string,
    result: Result<unknown>,
): void {
    const el = frames.get(pluginId)
    if (!el?.contentWindow) return
    const frame: ReplyToView = result.success
        ? { type: 'lv:reply', id, ok: true, data: result.value }
        : { type: 'lv:reply', id, ok: false, error: result.error }
    el.contentWindow.postMessage(frame, '*')
}

/**
 * 页面主动请求（lv:call）的对端 handler 注入点。
 * 由 plugin-client 在初始化时设置：把 {pluginId, action, payload} 转成 req 发给插件进程。
 */
let callHandler: ViewCallHandler | null = null
export function setViewCallHandler(handler: ViewCallHandler): void {
    callHandler = handler
}

/**
 * 处理页面发来的 message。返回是否消费了该帧。
 * @param pluginId 由调用方用 event.source 反查得到
 */
export async function handleViewMessage(
    pluginId: string,
    data: unknown,
): Promise<boolean> {
    if (!data || typeof data !== 'object') return false
    const frame = data as Record<string, unknown>

    if (frame.type === 'lv:reply' && typeof frame.id === 'string') {
        const pending = pendingCalls.get(frame.id)
        if (!pending) return true // 无主回执：静默丢弃
        clearTimeout(pending.timer)
        pendingCalls.delete(frame.id)
        pending.resolve(frame.ok === true
            ? { success: true, value: frame.data }
            : { success: false, error: String(frame.error ?? '视图返回失败') })
        return true
    }

    if (frame.type === 'lv:call' && typeof frame.id === 'string' && typeof frame.action === 'string') {
        if (!callHandler) {
            replyView(pluginId, frame.id, { success: false, error: '视图调用未就绪' })
            return true
        }
        try {
            const r = await callHandler({ pluginId, action: frame.action, payload: frame.payload })
            // callHandler 返回的就是 Result（api.js __viewCall 构造），原样回页面。
            replyView(pluginId, frame.id, r as Result<unknown>)
        } catch (err) {
            replyView(pluginId, frame.id, {
                success: false,
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return true
    }

    return false
}
