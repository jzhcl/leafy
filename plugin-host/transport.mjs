/**
 * stdio 协议传输层：一行一条 JSON，`\n` 结束。
 *
 * 管道分工（与 Rust 管家对称）：
 *  - stdin  = 宿主写：req（请求）/ ack（推送回执）/ exit（优雅退出）
 *  - stdout = 插件写：ready（首行握手）/ res（响应）/ push（主动推送）
 *  - stderr = 崩溃兜底，协议不碰它；正常业务日志由插件进程自己落盘
 *
 * 信封固定带 type 与 id；多条消息可同时在途，靠 id 配对，不靠顺序。
 * 超时只在 Rust 侧计（req 15s、push 回执 3s），这里给 push 侧也留一个
 * 本地兜底计时，避免宿主整个没回应时 Promise 永久挂着。
 */

import { createInterface } from 'node:readline'

let bound = null

export function bindPushEmitter(transport) {
    bound = transport
}

/** 插件进程主动向宿主推送一条消息，返回宿主回执的 Promise */
export function pushToHost(method, params) {
    if (!bound) return Promise.resolve({ ok: false, error: '传输层未就绪' })
    return bound.push(method, params)
}

/** 单向推送：写完即忘，不等回执 */
export function pushFireAndForget(method, params) {
    if (!bound) return
    bound.pushFireAndForget(method, params)
}

/** 推送回执的本地兜底超时；与 Rust 侧 3s 对齐 */
const PUSH_TIMEOUT = 3000

export function createTransport({ logger, dispatch }) {
    let nextId = 1
    /** id -> { resolve, timer }：发出去的 push 等 ack */
    const waiting = new Map()
    /** fire-and-forget 发出的 id：ack 到来时静默收口，不打「无主 ack」警告 */
    const noWait = new Set()

    /** 协议道唯一写口 */
    const write = (msg) => {
        process.stdout.write(JSON.stringify(msg) + '\n')
    }

    /**
     * 插件主动推送
     * @returns Promise<{ ok: true, result } | { ok: false, error: string }>
     */
    const push = (method, params) => new Promise((resolve) => {
        const id = nextId++
        const timer = setTimeout(() => {
            waiting.delete(id)
            resolve({ ok: false, error: '宿主未在 3s 内响应' })
        }, PUSH_TIMEOUT)
        timer.unref?.()
        waiting.set(id, { resolve, timer })
        write({ type: 'push', id, method, params })
    })

    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

    rl.on('line', async (line) => {
        let msg
        try {
            msg = JSON.parse(line)
        } catch (err) {
            logger.warn('协议行解析失败', err)
            return
        }
        switch (msg?.type) {
            case 'req': {
                try {
                    const result = await dispatch(msg.method, msg.params, msg.config)
                    write({ type: 'res', id: msg.id, result })
                } catch (err) {
                    // 框架层异常：与业务错误（result 里的 code:400）区分开
                    write({
                        type: 'res', id: msg.id,
                        error: {
                            code: err?.code ?? 'E_INTERNAL',
                            message: String(err?.message ?? err).slice(0, 500),
                        },
                    })
                }
                break
            }
            case 'ack': {
                const w = waiting.get(msg.id)
                if (!w) {
                    // Rust 仍会为 fire-and-forget 回 ack；静默收口，不当作错误
                    noWait.delete(msg.id)
                    break
                }
                clearTimeout(w.timer)
                waiting.delete(msg.id)
                w.resolve(msg.error
                    ? { ok: false, error: String(msg.error) }
                    : { ok: true, result: msg.result })
                break
            }
            case 'exit':
                // 交给组合根做 dispose + 退出，传输层不碰进程生死
                process.emit('leafy:exit', msg.reason ?? '宿主请求退出')
                break
            default:
                logger.warn(`未知协议类型：${msg?.type}`)
        }
    })

    rl.on('close', () => {
        // stdin 关闭 = 父进程没了（或宿主主动结束），在途推送全部收口
        for (const [id, w] of waiting) {
            clearTimeout(w.timer)
            w.resolve({ ok: false, error: 'stdin 已关闭' })
            waiting.delete(id)
        }
        process.emit('leafy:exit', 'stdin 关闭')
    })

    /** 单向推送：只写 stdout，不进 waiting 表、无超时；id 记入 noWait 供 ack 静默收口 */
    const pushFireAndForget = (method, params) => {
        const id = nextId++
        noWait.add(id)
        write({ type: 'push', id, method, params })
    }

    return {
        /** stdout 首行握手；pid 供宿主记日志 */
        ready: (pid) => write({ type: 'ready', pid }),
        push,
        pushFireAndForget,
        close: () => rl.close(),
    }
}