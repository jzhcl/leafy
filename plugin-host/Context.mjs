import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pushFireAndForget, pushToHost } from './transport.mjs'
import { contractErrors } from './errors.mjs'

const LEVELS = new Set(['INFO', 'WARN', 'ERROR', 'DEBUG'])

function oneLine(value) {
    if (typeof value === 'string') return value.replace(/\r?\n/g, '\\n')
    if (value instanceof Error) {
        const stack = value.stack ? ` | ${value.stack.replace(/\r?\n/g, '\\n')}` : ''
        return `${value.message}${stack}`
    }
    try {
        return JSON.stringify(value).replace(/\r?\n/g, '\\n')
    } catch {
        return String(value).replace(/\r?\n/g, '\\n')
    }
}

/**
 * 统一日志出口：一行一条 `[LEVEL] [scope] message`。
 * Rust 只解析第一个方括号作为级别，scope 留在消息里，按天日志可追溯插件来源。
 */
export class Logger {
    constructor(scope = '', sink = (line) => console.error(line)) {
        this.scope = scope
        this.sink = sink
    }

    child(scope) {
        return new Logger(scope, this.sink)
    }

    write(level, ...args) {
        const tag = LEVELS.has(level) ? level : 'INFO'
        // 根作用域留空：来源标签由 Rust 补。
        const scope = this.scope ? `[${this.scope}] ` : ''
        this.sink(`[${tag}] ${scope}${args.map(oneLine).join(' ')}`)
    }

    info(...args) { this.write('INFO', ...args) }
    warn(...args) { this.write('WARN', ...args) }
    error(...args) { this.write('ERROR', ...args) }
    debug(...args) { this.write('DEBUG', ...args) }
}

const STORAGE_FORMAT = 'leafy-encrypted-storage'
const STORAGE_VERSION = 1
const STORAGE_CRYPTO_RETRIES = 2
/** 渲染端明确报告的「换密钥也解不开」的错误码：只有这类才隔离重置，瞬时故障照旧抛 */
const RECOVERABLE_STORAGE_CODES = new Set(['CIPHERTEXT_INVALID', 'DECRYPT_FAILED'])

class StorageCryptoError extends Error {
    constructor(code, message) {
        super(message)
        this.code = code
    }
}

/**
 * 插件存储加解密由渲染进程执行，这里只经推送桥收发 base64。
 * 失败重试一次，避开主窗推送监听刚注册的窗口。
 */
async function storageCrypto(action, pluginId, data) {
    let lastError = ''
    for (let attempt = 0; attempt < STORAGE_CRYPTO_RETRIES; attempt++) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 300))
        const reply = await pushToHost('storage:crypto', { action, pluginId, data })
        if (!reply?.ok) {
            lastError = String(reply?.error ?? '渲染端未响应')
            continue
        }
        const out = reply.result
        if (out && typeof out === 'object' && out.success === true && typeof out.value === 'string') {
            return out.value
        }
        // 渲染端明确报错：带 code 的原样抛（决定能否恢复）；不带 code 的归为普通失败，不触发重置
        const code = typeof out?.code === 'string' ? out.code : 'STORAGE_CRYPTO_FAILED'
        throw new StorageCryptoError(code, String(out?.error ?? '渲染端存储加解密失败'))
    }
    throw new Error(`渲染端未响应存储${action === 'encrypt' ? '加密' : '解密'}：${lastError}`)
}

function isRecoverableStorageError(err) {
    return err instanceof StorageCryptoError && RECOVERABLE_STORAGE_CODES.has(err.code)
}

/**
 * 插件私有 storage：storage.json 是加密信封，明文只在内存。
 * 读取在 ready() 时解密；写入经渲染端加密并串行落盘，flush() 等全部完成。
 * 密钥对不上 / 密文损坏时把旧文件改名隔离并以空存储继续，避免插件永久锁死在错误态。
 */
function createStorage(dir, pluginId, logger) {
    const file = join(dir, 'storage.json')
    let cache = null
    let readyPromise = null
    let dirty = false
    let persisting = null
    let writeError = null

    function quarantine(reason) {
        const backup = `${file}.corrupt-${Date.now()}`
        renameSync(file, backup)
        cache = {}
        logger.warn(`插件存储无法解密，已备份为 ${backup} 并重置（${reason}）`)
    }

    async function load() {
        let raw
        try {
            raw = readFileSync(file, 'utf8')
        } catch (err) {
            if (err?.code === 'ENOENT') { cache = {}; return }
            throw err
        }
        let envelope
        try { envelope = JSON.parse(raw) } catch { envelope = null }
        if (
            !envelope || typeof envelope !== 'object' ||
            envelope.format !== STORAGE_FORMAT || envelope.version !== STORAGE_VERSION ||
            typeof envelope.data !== 'string'
        ) {
            throw new Error('插件存储文件格式不受支持（不迁移旧明文数据，请清空该插件数据目录后重新登录）')
        }
        let json
        try {
            json = await storageCrypto('decrypt', pluginId, envelope.data)
        } catch (err) {
            if (!isRecoverableStorageError(err)) throw err
            quarantine(err.message)
            return
        }
        let parsed
        try { parsed = JSON.parse(json) } catch { parsed = null }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            quarantine('解密结果不是有效的 JSON 对象')
            return
        }
        cache = parsed
    }

    function ready() {
        if (!readyPromise) readyPromise = load()
        return readyPromise
    }

    function ensureReady() {
        if (!cache) throw new Error('插件存储尚未就绪')
    }

    function wakePersist() {
        dirty = true
        if (persisting) return
        persisting = (async () => {
            while (dirty) {
                dirty = false
                const snapshot = JSON.stringify(cache)
                try {
                    const data = await storageCrypto('encrypt', pluginId, snapshot)
                    mkdirSync(dir, { recursive: true })
                    const tmp = `${file}.${process.pid}.tmp`
                    writeFileSync(
                        tmp,
                        JSON.stringify({ format: STORAGE_FORMAT, version: STORAGE_VERSION, data }) + '\n',
                        'utf8',
                    )
                    renameSync(tmp, file)
                    writeError = null
                } catch (err) {
                    writeError = err
                }
            }
        })().finally(() => { persisting = null })
    }

    async function flush() {
        while (persisting) await persisting
        if (writeError) {
            const err = writeError
            writeError = null
            throw err
        }
    }

    const storage = {
        get: (key) => { ensureReady(); return cache[key] },
        set: (key, value) => { ensureReady(); cache[key] = value; wakePersist() },
        delete: (key) => {
            ensureReady()
            if (key in cache) { delete cache[key]; wakePersist() }
        },
        keys: () => { ensureReady(); return Object.keys(cache) },
    }
    Object.defineProperties(storage, {
        ready: { value: ready },
        flush: { value: flush },
    })
    // 尽早启动加载：文件不存在时同步置空，后续 ready() 复用同一 Promise
    ready().catch(() => {})
    return storage
}

/**
 * 插件私有数据读写。
 * @typedef {object} PluginStorage
 * @property {<T>(key: string) => T | undefined} get
 * @property {(key: string, value: any) => void} set
 * @property {(key: string) => void} delete
 * @property {() => string[]} keys
 */

/** @typedef {object} PluginLogger */
/** @property {(...args: any[]) => void} PluginLogger.info */
/** @property {(...args: any[]) => void} PluginLogger.warn */
/** @property {(...args: any[]) => void} PluginLogger.debug */
/** @property {(...args: any[]) => void} PluginLogger.error */

/** @typedef {object} PluginMessage */
/** @property {(...args: any[]) => void} PluginMessage.info */
/** @property {(...args: any[]) => void} PluginMessage.warn */
/** @property {(...args: any[]) => void} PluginMessage.success */
/** @property {(...args: any[]) => void} PluginMessage.error */

/**
 * 插件自定义视图。
 * @typedef {object} PluginView
 * @property {() => Promise<boolean>} isVisible 实时询问渲染端：该插件视图此刻是否打开
 * @property {(handler: () => void) => void} onOpen 视图打开回调；注册时若已打开不补发
 * @property {(handler: () => void) => void} onClose 视图关闭回调
 * @property {<T>(action: string, payload?: any) => Promise<Result<T>>} request 向视图发请求并等回执
 * @property {(action: string, payload?: any) => void} send 向视图单向推送（不等回执）
 * @property {(action: string, handler: (event: any) => any) => void} handle 处理视图发来的请求
 */

/**
 * 业务能力；跨进程调用统一返回 Result<T>。
 * @typedef {object} PluginSDK
 * @property {object} errors 预置契约错误类（new 后 throw）：BadRequest / RequireLoginError / RequireVIPError / NetworkError / UnavailableError
 * @property {(song: leafy.Plugin.Song) => Promise<Result<string>>} createSong
 * @property {(playlist: leafy.Plugin.Playlist) => Promise<Result<string>>} createPlaylist
 * @property {(playlistId: string, songIds: string[]) => Promise<Result<boolean>>} addSongsToPlaylist
 * @property {() => Promise<Result<leafy.Playlist[]>>} getAllPlaylists
 * @property {(playlistId: string) => Promise<Result<leafy.Song[]>>} getPlaylistSongs
 * @property {(pluginId: string, pluginSongIds: string[]) => Promise<Result<(string | undefined)[]>>} getSongIds
 * @property {(songIds: string[]) => Promise<Result<leafy.Song[]>>} getSongs
 * @property {(songId: string, patch: Partial<leafy.Plugin.Song>) => Promise<Result<boolean>>} updateSong
 * @property {(songId: string, patch: Partial<leafy.SongLyric>) => Promise<Result<boolean>>} updateSongLyric
 */

/**
 * 插件上下文契约。
 *
 * 全部字段已实现：dirPath / dataDirPath / runtimeVersion / getInstalledPlugins /
 * registerCommand / registerProvider / storage / logger，
 * message、sdk、view。
 *
 * @typedef {object} PluginContext
 * @property {string} dirPath 插件所在目录路径（只读资源）
 * @property {string} dataDirPath 插件私有数据目录路径，storage 落盘于此
 * @property {string} runtimeVersion Node.js 运行时版本
 * @property {() => string[]} getInstalledPlugins 用户已安装的插件 ID 列表（实时同步读）
 * @property {(command: string, handler: (...args: any[]) => any) => void} registerCommand 注册命令；命令名须与清单声明一致
 * @property {(targetPluginId: string, command: string, handler: (...args: any[]) => any) => void} registerProvider 注册提供者；目标与命令须与清单声明一致，优先级由用户在宿主侧调整
 * @property {PluginStorage} storage 插件私有数据
 * @property {PluginLogger} logger 写入插件进程日志，不转发宿主，附带插件前缀
 * @property {PluginMessage} message 经宿主消息组件弹出提示
 * @property {PluginView} view 插件自定义视图
 * @property {PluginSDK} sdk 业务能力
 */

/**
 * 每个插件实例一份 ctx
 * @returns {PluginContext}
 */
export function createContext({ descriptor, dataDir, logger, registerCommand, registerProvider, getInstalledPlugins, view }) {
    const dataDirPath = join(dataDir, descriptor.id)
    const pluginLogger = logger.child(descriptor.id)
    // ctx.message.*：单向推给宿主消息组件，params 带 pluginId 供渲染端识别来源。
    const sendMessage = (level) => (...args) => {
        const text = args.map(oneLine).join(' ')
        pushFireAndForget('ctx:message', { pluginId: descriptor.id, level, text })
    }
    // ctx.sdk.*：统一走 sdk:invoke，Result 由渲染端 sdkBridge 构造后随 ack 回传。
    const invoke = (method) => async (...args) => {
        const reply = await pushToHost('sdk:invoke', { pluginId: descriptor.id, method, args })
        if (!reply?.ok) return { success: false, error: String(reply?.error ?? '宿主未响应') }
        // 渲染端回的就是 Result<T>；原样返回，不在插件侧二次包装。
        return reply.result
    }
    // ctx.view.isVisible：实时问渲染端「当前打开的插件视图是不是我」。
    const isViewVisible = async () => {
        const reply = await pushToHost('ctx:view:isVisible', { pluginId: descriptor.id })
        return reply?.ok ? Boolean(reply.result) : false
    }
    // ctx.view.request：后端问页面，Result 由页面 sdk.js 构造后随 ack 回传。
    const viewRequest = async (action, payload) => {
        const reply = await pushToHost('view:request', { pluginId: descriptor.id, action, payload })
        if (!reply?.ok) return { success: false, error: String(reply?.error ?? '宿主未响应') }
        return reply.result
    }
    // ctx.view.send：后端单向推给页面（不等回执）。
    const viewSend = (action, payload) => {
        pushFireAndForget('view:push', { pluginId: descriptor.id, action, payload })
    }
    return Object.freeze({
        dirPath: descriptor.dirPath,
        dataDirPath,
        runtimeVersion: process.version,
        getInstalledPlugins,
        registerCommand,
        registerProvider,
        storage: createStorage(dataDirPath, descriptor.id, pluginLogger),
        logger: pluginLogger,
        message: Object.freeze({
            info: sendMessage('info'),
            warn: sendMessage('warn'),
            success: sendMessage('success'),
            error: sendMessage('error'),
        }),
        sdk: Object.freeze({
            // 预置契约错误类；插件直接 new 后 throw
            errors: contractErrors,
            // pluginId 可省
            createSong: (song) => invoke('createSong')(
                song && typeof song === 'object' && song.pluginId === undefined
                    ? { ...song, pluginId: descriptor.id } : song,
            ),
            createPlaylist: (playlist) => invoke('createPlaylist')(
                playlist && typeof playlist === 'object' && playlist.pluginId === undefined
                    ? { ...playlist, pluginId: descriptor.id } : playlist,
            ),
            addSongsToPlaylist: invoke('addSongsToPlaylist'),
            getAllPlaylists: invoke('getAllPlaylists'),
            getPlaylistSongs: invoke('getPlaylistSongs'),
            getSongIds: invoke('getSongIds'),
            getSongs: invoke('getSongs'),
            updateSong: invoke('updateSong'),
            updateSongLyric: invoke('updateSongLyric'),
        }),
        view: Object.freeze({
            isVisible: isViewVisible,
            request: viewRequest,
            send: viewSend,
            onOpen: view?.onOpen ?? (() => {}),
            onClose: view?.onClose ?? (() => {}),
            handle: view?.handle ?? (() => {}),
        }),
    })
}
