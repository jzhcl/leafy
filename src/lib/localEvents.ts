/**
 * 渲染端本地事件总线。
 *
 * `window.api.on/once` 同时挂「Tauri 事件」与「本地总线」，业务代码不区分事件来源。
 */

type Handler = (...args: unknown[]) => void

const handlers = new Map<string, Set<Handler>>()

/** 发一条本地事件（同步派发给本进程内的监听者） */
export function emitLocal(channel: string, ...args: unknown[]): void {
    const set = handlers.get(channel)
    if (!set) return
    // 复制一份再遍历：监听器里退订不会影响本轮派发
    for (const fn of [...set]) {
        try {
            fn(...args)
        } catch (err) {
            console.error(`[local-event] ${channel} 处理失败`, err)
        }
    }
}

/** 订阅本地事件，返回取消函数 */
export function onLocal(channel: string, cb: Handler): () => void {
    let set = handlers.get(channel)
    if (!set) {
        set = new Set()
        handlers.set(channel, set)
    }
    set.add(cb)
    return () => {
        set!.delete(cb)
        if (set!.size === 0) handlers.delete(channel)
    }
}
