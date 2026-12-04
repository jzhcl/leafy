import { invoke as tauriInvoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { isAllowedChannel, isKnownTopic } from '@shared/topic'
import { callPluginHost, listPlugins, pluginDir as pluginHostDir } from '@renderer/plugin-client'
import { onLocal } from '@renderer/lib/localEvents'
import {
    hostAdd,
    hostAddBatch,
    hostDownloadImage,
    hostList,
    hostPause,
    hostRemove,
    hostResume,
} from '@renderer/features/download/downloadHost'

/**
 * Tauri 下的 preload 等价物：把 LightPlayer 的 window.api 七方法契约原样实现一遍，
 * 使渲染端业务代码零改动。对应基线 src/preload/index.ts。
 *
 * 与基线唯一的语义差异：getFilePath 在 WebView 下拿不到真实路径，返回文件名
 * （需要真实路径的消费方走 file:selectFile 等通道）。
 */

/** 通道 → Tauri command：冒号与连字符都换成下划线，大小写不变。 */
const toCommand = (channel: string): string => channel.replace(/[:\-]/g, '_')

/**
 * 渲染端日志通道。
 *
 * 基线是 5 条独立 IPC（`logInfo` / `logWarn` / …），Rust 侧统一收成
 * `log_forward(level, message)` 一条。**这些通道名不进 COMMAND_PARAMS** ——
 * 它们不是「通道 → 命令」的直接映射，中间要转一次参数形状。
 *
 * 之前漏了这层：`src/lib/log.ts` 照搬基线调 `logInfo`，而 Rust 没有同名命令，
 * 于是每条日志都是 `Command logInfo not found`，再被 sendLog 的 `.catch(() => {})`
 * 吞掉 —— 渲染端日志一条都没落地。
 */
const LOG_LEVELS: Record<string, string> = {
    logInfo: 'info',
    logWarn: 'warn',
    logError: 'error',
    logDebug: 'debug',
    logVerbose: 'verbose',
}

/** 日志参数 → 单行文本。Error 取 stack（`JSON.stringify(new Error())` 只会得到 `{}`）。 */
const stringifyLogArg = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`
    try {
        return JSON.stringify(value) ?? String(value)
    } catch {
        return String(value)
    }
}

/**
 * 渲染端位置参数 → Rust 具名参数。未登记通道用 {args:[...]} 透传。
 * 与基线主进程 ipc handler 的签名一一对应（见 src-tauri/src/lib.rs）。
 */
const COMMAND_PARAMS: Record<string, readonly string[]> = {
    'app:getVersion': [], 'app:getPathMaterial': [], 'app:openExternal': ['url'],
    'app:allowAssetPaths': ['paths'], 'app:quit': [], 'app:quitNow': [],
    'audio:parseAudioMetadata': ['path'], 'audio:extractCover': ['path', 'dest_dir', 'base_name'],
    'audio:embedTags': ['input'],
    'db:exec': ['sql'], 'db:query': ['sql', 'params'], 'db:execute': ['sql', 'params'],
    'db:find': ['table', 'conditions'], 'db:create': ['table', 'data'],
    'db:createMany': ['table', 'rows'], 'db:update': ['table', 'conditions', 'data'],
    'db:upsert': ['table', 'conditions', 'data'], 'db:delete': ['table', 'conditions'],
    'file:exists': ['path'], 'file:existsMany': ['paths'], 'file:access': ['path'],
    'file:read': ['path', 'encoding'], 'file:write': ['path', 'content'],
    'file:create': ['path', 'content'], 'file:delete': ['path'], 'file:ensureDir': ['path'],
    'file:deleteDirectory': ['path', 'recursive'], 'file:copy': ['from', 'to'],
    'file:move': ['from', 'to'], 'file:listDir': ['path'], 'file:getInfo': ['path'],
    'file:selectDirectory': ['options'], 'file:selectFile': ['options'], 'file:selectFiles': ['options'],
    'file:openDirInExplorer': ['path'], 'file:showItemInFolder': ['path'],
    'hotkey:register': ['action', 'data'], 'hotkey:isRegistered': ['accelerator'],
    'hotkey:unregisterAll': [], 'hotkey:enableMediaKeys': [], 'hotkey:disableMediaKeys': [],
    'hotkey:isMediaKeysRegistered': [],
    'mainWindow:close': [], 'mainWindow:minimize': [], 'mainWindow:toggleShow': [],
    'mainWindow:openDevTools': [], 'mainWindow:setWindowSize': ['width', 'height'],
    'mainWindow:show': [], 'mainWindow:toggleLyric': [], 'mainWindow:closeLyric': [],
    'desktopLyricWindow:setMouseThrough': ['through'], 'desktopLyricWindow:setHotZone': ['rects'],
    'desktopLyricWindow:isCursorInWindow': [], 'desktopLyricWindow:startDrag': [],
    'desktopLyricWindow:startResize': ['direction'], 'desktopLyricWindow:stopResize': [],
    'topic:publish': ['topic', 'channel', 'args'],
    'settings:get': ['key'], 'settings:set': ['key', 'value'], 'tray:updateState': ['patch'],
    'trayMenuWindow:getState': [], 'trayMenuWindow:hide': [],
    'log:forward': ['level', 'message'], 'update:check': [], 'update:install': [],
    // 插件业务调用：经管家透明转发，渲染端不接触 port/token（见 plugin_host.rs）
    'pluginHost:call': ['method', 'params'],
    // 注意：download:* 与 plugin:* 不在这里登记 —— 它们由 downloadHostChannel / pluginHostChannel
    // 在渲染端直接处理（Rust 只给原语，见 download.rs 与 plugin_host.rs）
    // 更新（对齐 LightPlayer ipc/update.ts）
    'update:download': [], 'update:getState': [], 'update:getChangelog': ['fromVersion', 'inclusive'],
    // 托盘歌词位图（仅 macOS）
    'tray:lyricImage': ['dataUrl'],
    // 桌面歌词窗：LightPlayer 原生通道（Rust 侧别名到 Tauri 拖拽实现）
    'desktopLyricWindow:setDraggable': ['enabled'],
    'desktopLyricWindow:startMove': [], 'desktopLyricWindow:stopMove': [],
    // 主窗隐藏（LightPlayer ipc/window.ts）
    'mainWindow:hide': [],
    // 注意：plugin:* 不在这里登记 —— 它们由 pluginHostChannel 直接转给插件进程，不经过 Rust
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

const buildPayload = (channel: string, args: unknown[]): Record<string, unknown> => {
    const names = COMMAND_PARAMS[channel]
    if (names === undefined) return { args }
    const payload: Record<string, unknown> = {}
    if (channel === 'mainWindow:setWindowSize' && args.length === 1 && isPlainObject(args[0])) {
        Object.assign(payload, args[0])
        if (payload.height === undefined) payload.height = window.innerHeight
    } else {
        names.forEach((name, i) => { payload[name] = args[i] })
        if (channel === 'file:deleteDirectory') payload.recursive = true
    }
    return payload
}

/**
 * 插件通道分流：`plugin:*` 走管家转发 —— 业务仍在 Node 进程里，连接与进程生死归 Rust。
 * 这里只做通道名到业务 method 的映射，不解析参数、不碰连接信息（见 `plugin_host.rs`）。
 *
 * 尚未由插件进程实现的操作明确抛错（`invokeResult` 会收口成 {success:false,error}），
 * 不要静默返回空值，否则调用方分不清「没有结果」和「功能没做」。
 */
async function pluginHostChannel<T>(channel: string, args: unknown[]): Promise<T> {
    switch (channel) {
        case 'plugin:list':
            return (await listPlugins()) as T
        case 'plugin:dir':
            return (await pluginHostDir()) as T
        case 'plugin:contributions':
            return (await callPluginHost<T>('plugin.contributions')) as T
        // 领域方法：宿主只发请求，聚合 / 状态判断 / provider 链都在插件进程
        case 'plugin:search':
        case 'plugin:searchSuggest':
        case 'plugin:hotSearch':
        case 'plugin:getSongLink':
        case 'plugin:getSongLyric':
            return await callPluginHost<T>(channel.slice('plugin:'.length), args[0] ?? null)
        // 配置命令：插件进程改完立即生效，宿主不缓存状态（method 带 plugin: 前缀）
        case 'plugin:setEnabled':
        case 'plugin:setCommandEnabled':
        case 'plugin:setProviderEnabled':
        case 'plugin:uninstall':
            return await callPluginHost<T>(channel, args[0] ?? null)
        default:
            throw new Error(`插件进程尚未实现 ${channel}（参数 ${args.length} 个）`)
    }
}

/**
 * 下载通道分流：`download:*` 也不走 Rust —— 队列与状态机在渲染端（`downloadHost`），
 * Rust 只提供「把 URL 写成文件」的原语（`download_start` / `_control` / `_status` / `_image`）。
 * 这样基线的 `features/download/*` 与两个页面一行都不用改。
 */
async function downloadHostChannel<T>(channel: string, args: unknown[]): Promise<T> {
    switch (channel) {
        case 'download:add':
            return hostAdd(args[0] as DownloadTask) as T
        case 'download:addBatch':
            return hostAddBatch(args[0] as DownloadTask[]) as T
        case 'download:list':
            return hostList() as T
        case 'download:pause':
            return hostPause(args[0] as string) as T
        case 'download:resume':
            return hostResume(args[0] as string) as T
        case 'download:remove':
            return hostRemove(args[0] as string) as T
        case 'download:downloadImage':
            return (await hostDownloadImage(args[0] as string, args[1] as string)) as T
        default:
            throw new Error(`未知下载通道：${channel}`)
    }
}

/** 裸值调用：对齐基线 invoke —— 命令 reject 时按通道契约收口或抛。 */
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    if (channel.startsWith('plugin:')) return pluginHostChannel<T>(channel, args)
    if (channel.startsWith('download:')) return downloadHostChannel<T>(channel, args)
    const logLevel = LOG_LEVELS[channel]
    if (logLevel) {
        await tauriInvoke('log_forward', { level: logLevel, message: args.map(stringifyLogArg).join(' ') })
        return undefined as T
    }
    try {
        const value = await tauriInvoke<T>(toCommand(channel), buildPayload(channel, args))
        return channel === 'file:openDirInExplorer' ? ('' as T) : value
    } catch (err) {
        // 与基线一致：这两个通道的渲染端契约不同
        if (channel === 'file:getInfo') return null as T
        if (channel === 'file:openDirInExplorer') {
            return (typeof err === 'string' ? err : err instanceof Error ? err.message : String(err)) as T
        }
        throw err
    }
}

/** Result 调用：成败收口在值里，不向外抛。 */
async function invokeResult<T>(channel: string, ...args: unknown[]): Promise<Result<T>> {
    try {
        return { success: true, value: await invoke<T>(channel, ...args) }
    } catch (err) {
        return { success: false, error: typeof err === 'string' ? err : err instanceof Error ? err.message : String(err) }
    }
}

/** Tauri 事件监听：回调只取 payload 作为首个参数，对齐 Electron 的 (...args)。 */
/**
 * 事件监听：同时挂「Tauri 事件」与「渲染端本地总线」。
 *
 * 有的通道（如 `download:*`）的事件源头已经搬到渲染端，业务代码不该区分事件从哪来 ——
 * 两边都订阅，谁发都能收到。
 */
function makeListener(channel: string, cb: (...args: unknown[]) => void, once: boolean): () => void {
    let unlisten: (() => void) | undefined
    let offLocal: (() => void) | undefined
    let closed = false
    const close = (): void => {
        if (closed) return
        closed = true
        unlisten?.()
        offLocal?.()
    }
    const fire = (...args: unknown[]): void => {
        if (closed) return
        if (once) close()
        cb(...args)
    }
    offLocal = onLocal(channel, fire)
    void listen<unknown>(channel, (event) => fire(event.payload)).then((fn) => {
        unlisten = fn
        if (closed) fn()
    })
    return close
}

const TOPIC_EVENT = 'lp:topic'
interface TopicMessage { topic: string; channel: string; args?: unknown[] }

function inferPlatform(): 'darwin' | 'win32' | 'linux' {
    const ua = navigator.userAgent
    if (/Mac/i.test(ua)) return 'darwin'
    if (/Win/i.test(ua)) return 'win32'
    return 'linux'
}

/**
 * 安装 window.api / window.env。
 * 在模块顶层直接执行：本模块是三个渲染入口的第一个 import，
 * ES 模块按 import 声明顺序深度优先求值，故 window.api/env 在业务模块顶层读取前就绪。
 */
export function installTauriApi(): void {
    window.api = {
        invoke,
        invokeResult,
        on: (channel, cb) => makeListener(channel, cb, false),
        once: (channel, cb) => makeListener(channel, cb, true),
        send: (channel, ...args) => {
            // 基线的 send 只用于日志通道，Tauri 下转 console 即可
            if (channel.startsWith('log')) console.log('[send]', channel, ...args)
        },
        publish: (topic, channel, ...args) => {
            if (!isAllowedChannel(topic, channel)) {
                throw new Error(`未登记的 topic/channel：${topic} / ${channel}`)
            }
            void tauriInvoke(toCommand('topic:publish'), { topic, channel, args })
        },
        subscribe: (topic, cb) => {
            if (!isKnownTopic(topic)) throw new Error(`未登记的 topic：${topic}`)
            let unlisten: (() => void) | undefined
            let closed = false
            const close = (): void => {
                if (closed) return
                closed = true
                unlisten?.()
            }
            void listen<TopicMessage>(TOPIC_EVENT, (event) => {
                const payload = event.payload
                if (payload?.topic !== topic) return
                cb(payload.channel, ...(payload.args ?? []))
            }).then((fn) => {
                unlisten = fn
                if (closed) fn()
            })
            return close
        },
        getFilePath: (file) => file.name,
    }
    window.env = { isDev: import.meta.env.DEV, platform: inferPlatform() }
}

// 模块顶层即安装：保证业务模块（含顶层读 window.env 的模块）求值前契约已就绪。
installTauriApi()

// 关掉 WebView2 的原生右键菜单：基线（Electron）默认就没有，右键交互全由应用内的
// Radix ContextMenu 承担。Radix 自己会 preventDefault，这里兜的是「空白处 / 非菜单区域」右键。
// 模块级注册一次即可（installTauriApi 会被调用两次）；副作用是输入框在右键菜单里失去
// 「剪切 / 复制 / 粘贴」项，Ctrl+C/V 不受影响，与基线行为一致。
window.addEventListener('contextmenu', (event) => event.preventDefault())
