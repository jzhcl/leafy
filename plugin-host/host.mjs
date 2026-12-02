#!/usr/bin/env node
/**
 * leafy 插件进程（host）—— 目前只做「插件发现」。
 *
 * 设计前提（与宿主的分工）：
 *  - 插件的一切业务都在这个进程里：发现、加载、执行、依赖安装；叶子的 Rust 侧只负责
 *    把进程拉起来、报告端口、管生命周期，不解析任何插件数据。
 *  - 传输：本地 HTTP + JSON-RPC 风格的一问一答（`POST /rpc`）。零依赖，够用；
 *    后续要服务端推送（视图消息、插件目录变化）时再在这一层加 WS/SSE，不影响调用方契约。
 *  - 启动握手：监听成功后往 stdout 打一行 JSON（host 就绪 + 端口 + token），
 *    宿主读到这一行才算启动完成；stdout 之后的输出一律当日志。
 *
 * 用法：node host.mjs --plugins-dir <dir> --token <t> [--port 0]
 */

import { createServer } from 'node:http'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'

const PROTOCOL = 1

// ---------------------------------------------------------------- 参数

function argOf(name, fallback = '') {
    const i = process.argv.indexOf(`--${name}`)
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const pluginsDir = argOf('plugins-dir')
const token = argOf('token')
const portArg = Number(argOf('port', '0'))

if (!pluginsDir) {
    console.error('[ERROR] 缺少 --plugins-dir')
    process.exit(2)
}

/**
 * 日志一律走 stderr：stdout 第一行是握手协议，不能被任何日志污染。
 * `[LEVEL]` 前缀由宿主解析，补上时间戳与 [PluginHost] 标签后写进统一按天日志；
 * 直接运行 host.mjs 时，这些行也能在终端看到。
 */
const logAt = (level, ...args) => console.error(`[${level}]`, ...args)
const log = (...args) => logAt('INFO', ...args)

// ---------------------------------------------------------------- 发现

/**
 * 插件状态文件（启用/禁用）。放在插件目录里，由本进程独占读写 —— 宿主不存插件数据。
 * 形状：`{ "disabled": ["plugin-id", ...] }`
 */
async function readDisabled() {
    try {
        const raw = await readFile(join(pluginsDir, 'plugins.json'), 'utf8')
        const parsed = JSON.parse(raw)
        return new Set(Array.isArray(parsed?.disabled) ? parsed.disabled : [])
    } catch {
        return new Set()
    }
}

/** 读一个插件目录的 plugin.json，拼成渲染端 `PluginInfo` 需要的形状 */
async function readPlugin(dir, dirPath, disabled) {
    const manifestPath = join(dirPath, 'plugin.json')
    let manifest
    try {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    } catch (err) {
        return {
            id: dir,
            name: dir,
            version: '0.0.0',
            enabled: false,
            state: 'error',
            error: `plugin.json 读取失败：${err.message}`,
            dirPath,
            commands: [],
            providers: [],
            config: { commands: {}, providers: {} },
        }
    }

    const id = typeof manifest.id === 'string' && manifest.id ? manifest.id : dir
    const contributions = manifest.contributions ?? {}
    const error = typeof manifest.main !== 'string' || !manifest.main ? '缺少 main 入口' : undefined

    return {
        id,
        name: manifest.name ?? id,
        label: manifest.label,
        version: manifest.version ?? '0.0.0',
        description: manifest.description,
        author: manifest.author,
        homePage: manifest.homePage,
        enabled: !disabled.has(id),
        // 只做发现：还没有「已加载」的概念，声明了 main 就算可用
        state: error ? 'error' : 'installed',
        error,
        dirPath,
        // 渲染端契约字段，本阶段只填发现的这部分
        commands: Array.isArray(contributions.commands) ? contributions.commands : [],
        menus: Array.isArray(contributions.menus) ? contributions.menus : [],
        providers: Array.isArray(contributions.providers) ? contributions.providers : [],
        config: { commands: {}, providers: {} },
    }
}

/** 扫描插件目录：每个含 plugin.json 的一级子目录算一个插件 */
async function discover() {
    const disabled = await readDisabled()
    let entries
    try {
        entries = await readdir(pluginsDir, { withFileTypes: true })
    } catch {
        return []
    }

    const out = []
    for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const dirPath = join(pluginsDir, entry.name)
        try {
            await stat(join(dirPath, 'plugin.json'))
        } catch {
            continue
        }
        out.push(await readPlugin(entry.name, dirPath, disabled))
    }
    return out.sort((a, b) => a.id.localeCompare(b.id))
}

// ---------------------------------------------------------------- 方法

/**
 * 聚合 contributions（渲染端要 `{commands,menus,views}` 三组）。
 * 视图延后：现在不给 views —— 视图要起 HTTP 服务并注入 entryUrl，属于后续设计。
 */
async function contributions() {
    const plugins = await discover()
    const commands = []
    const menus = []
    for (const p of plugins) {
        if (!p.enabled) continue
        for (const c of p.commands ?? []) commands.push({ pluginId: p.id, ...c })
        for (const m of p.menus ?? []) menus.push({ pluginId: p.id, ...m })
    }
    return { commands, menus, views: [] }
}

/** 有效命令映射：`command → [pluginId...]`（渲染端靠它找「谁能搜/谁能取链」） */
async function commandMap() {
    const plugins = await discover()
    const map = {}
    for (const p of plugins) {
        if (!p.enabled) continue
        for (const c of p.commands ?? []) {
            const command = typeof c === 'string' ? c : c?.command
            if (!command) continue
            map[command] ??= []
            map[command].push(p.id)
        }
    }
    return map
}

const methods = {
    ping: () => ({ pong: true, protocol: PROTOCOL, pid: process.pid }),

    /** 插件列表（每次现扫，宿主与 renderer 都不缓存） */
    'plugin.list': async () => ({ plugins: await discover(), dir: pluginsDir }),

    /** 用到的命令 / 菜单（视图暂空） */
    'plugin.contributions': contributions,

    /** `command → pluginId[]` */
    'plugin.commandMap': commandMap,

    /** 插件目录（供「打开插件文件夹」用） */
    'plugin.dir': () => pluginsDir,
}

// ---------------------------------------------------------------- HTTP

const server = createServer((req, res) => {
    // 渲染端来源是 http://127.0.0.1:1420（dev）或 tauri://localhost（正式包），跨源必须放行
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'content-type, x-leafy-token')
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')

    if (req.method === 'OPTIONS') {
        res.writeHead(204).end()
        return
    }
    if (req.method !== 'POST' || !req.url?.startsWith('/rpc')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_NOT_FOUND', message: '只支持 POST /rpc' } }))
        return
    }
    // token 不是安全边界，只是防「连到别的进程」：端口是随机的，误连概率极低，仍留一道标识
    if (token && req.headers['x-leafy-token'] !== token) {
        logAt('WARN', '拒绝请求：token 不匹配')
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_TOKEN', message: 'token 不匹配' } }))
        return
    }

    const started = Date.now()
    const chunks = []
    let size = 0
    req.on('data', (c) => {
        size += c.length
        // 单帧上限：搜索类结果可能很大，超过就是调用方写错了
        if (size > 8 * 1024 * 1024) {
            req.destroy(new Error('payload too large'))
            return
        }
        chunks.push(c)
    })
    req.on('end', async () => {
        let msg
        try {
            msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch (err) {
            logAt('WARN', `RPC 请求解析失败：${String(err?.message ?? err).replace(/\s+/g, ' ')}`)
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id: null, error: { code: 'E_PARSE', message: String(err) } }))
            return
        }

        const { id = null, method, params } = msg ?? {}
        const label = String(method ?? '').slice(0, 120)
        const fn = methods[method]
        if (typeof fn !== 'function') {
            logAt('WARN', `RPC ${label} 未注册`)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id, error: { code: 'E_NO_METHOD', message: `未知方法：${method}` } }))
            return
        }
        try {
            const result = await fn(params)
            log(`RPC ${label} ${Date.now() - started}ms ok`)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id, result }))
        } catch (err) {
            const detail = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 500)
            logAt('ERROR', `RPC ${label} ${Date.now() - started}ms 失败：${detail}`)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id, error: { code: 'E_INTERNAL', message: detail } }))
        }
    })
})

server.on('error', (err) => {
    logAt('ERROR', `监听失败：${err.message}`)
    process.exit(3)
})

server.listen(portArg, '127.0.0.1', () => {
    const { port } = server.address()
    // 握手行：宿主读到的第一行 stdout 即判为就绪
    process.stdout.write(
        JSON.stringify({ ready: true, protocol: PROTOCOL, port, token, pid: process.pid }) + '\n',
    )
    log(`插件目录 ${pluginsDir}，监听 127.0.0.1:${port}`)
})

// ---------------------------------------------------------------- 退出

/** 父进程消失（stdin 关闭）或收到信号就退出，避免留下孤儿进程 */
function shutdown(reason) {
    log(`退出：${reason}`)
    server.close(() => process.exit(0))
    // 兜底：连接卡住时也别赖着
    setTimeout(() => process.exit(0), 500).unref()
}

// stdin 必须主动进入 flowing 状态，否则父进程关管道时收不到 'end'（Node 默认不读 stdin）
process.stdin.resume()
process.stdin.on('end', () => shutdown('stdin 关闭'))
process.stdin.on('close', () => shutdown('stdin 关闭'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', (err) => logAt('ERROR', '未处理的 rejection：', err))
