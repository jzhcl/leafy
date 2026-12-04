#!/usr/bin/env node
/**
 * leafy 插件进程（host）—— 插件域的「服务端」。
 *
 * 语义（与宿主的分工）：
 *  - 宿主（渲染端）是客户端：只发领域请求（search / getSongLink / ...），拿到响应自己渲染。
 *  - 本进程是服务端：持有插件状态、决定是否调用、聚合结果、解析 provider 增强链。
 *  - Rust 管家只是传输层：拉起进程、转发请求、连接自愈；不碰业务、不碰插件状态。
 *
 * 传输：本地 HTTP + JSON-RPC 风格一问一答（POST /rpc）。零依赖。
 * 启动握手：监听成功后 stdout 第一行输出 {ready, port, token, pid}；之后 stdout 不写任何东西。
 *
 * 用法：node host.mjs --plugins-dir <dir> --token <t> [--port 0]
 */

import { createServer } from 'node:http'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import process from 'node:process'

const PROTOCOL = 2

// ---------------------------------------------------------------- 参数

function argOf(name, fallback = '') {
    const i = process.argv.indexOf(`--${name}`)
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const pluginsDir = resolve(argOf('plugins-dir'))
const token = argOf('token')
const portArg = Number(argOf('port', '0'))

if (!pluginsDir) {
    console.error('[ERROR] 缺少 --plugins-dir')
    process.exit(2)
}

/**
 * 日志一律走 stderr：stdout 第一行是握手协议，不能被任何日志污染。
 * `[LEVEL]` 前缀由宿主解析，补上时间戳与 [PluginHost] 标签后写进统一按天日志。
 */
const logAt = (level, ...args) => console.error(`[${level}]`, ...args)
const log = (...args) => logAt('INFO', ...args)

// ---------------------------------------------------------------- 状态

const STATE_FILE = join(pluginsDir, 'plugins.json')

/**
 * 插件状态（每次请求现读，改完立即生效，无需重启插件）：
 *   {
 *     "disabled": ["plugin-id", ...],
 *     "disabledCommands": { "plugin-id": ["command", ...] },
 *     "disabledProviders": ["providerId:targetId:command", ...]
 *   }
 */
async function readState() {
    try {
        const parsed = JSON.parse(await readFile(STATE_FILE, 'utf8'))
        return {
            disabled: new Set(Array.isArray(parsed?.disabled) ? parsed.disabled : []),
            disabledCommands: parsed?.disabledCommands && typeof parsed.disabledCommands === 'object'
                ? parsed.disabledCommands
                : {},
            disabledProviders: new Set(Array.isArray(parsed?.disabledProviders) ? parsed.disabledProviders : []),
        }
    } catch {
        return { disabled: new Set(), disabledCommands: {}, disabledProviders: new Set() }
    }
}

async function writeState(state) {
    const payload = {
        disabled: [...state.disabled],
        disabledCommands: state.disabledCommands,
        disabledProviders: [...state.disabledProviders],
    }
    await writeFile(STATE_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8')
}

const providerKey = (providerId, targetId, command) => `${providerId}:${targetId}:${command}`

function isCommandEnabled(state, pluginId, command) {
    const list = state.disabledCommands[pluginId]
    return !Array.isArray(list) || !list.includes(command)
}

// ---------------------------------------------------------------- 清单

async function readPlugin(dir, dirPath, state) {
    const manifestPath = join(dirPath, 'plugin.json')
    let manifest
    try {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    } catch (err) {
        return {
            id: dir, name: dir, version: '0.0.0',
            enabled: false, state: 'error', error: `plugin.json 读取失败：${err.message}`,
            dirPath, commands: [], menus: [], providers: [],
            config: { commands: {}, providers: {} },
        }
    }

    const id = typeof manifest.id === 'string' && manifest.id ? manifest.id : dir
    const contributions = manifest.contributions ?? {}
    const error = typeof manifest.main !== 'string' || !manifest.main ? '缺少 main 入口' : undefined

    return {
        id, name: manifest.name ?? id, label: manifest.label,
        version: manifest.version ?? '0.0.0', description: manifest.description,
        author: manifest.author, homePage: manifest.homePage,
        enabled: !state.disabled.has(id),
        state: error ? 'error' : 'installed',
        error, dirPath,
        commands: Array.isArray(contributions.commands) ? contributions.commands : [],
        menus: Array.isArray(contributions.menus) ? contributions.menus : [],
        providers: Array.isArray(contributions.providers) ? contributions.providers : [],
        config: {
            commands: Object.fromEntries(
                (contributions.commands ?? []).map((c) => {
                    const name = typeof c === 'string' ? c : c?.command
                    return [name, { enabled: isCommandEnabled(state, id, name) }]
                }).filter(([k]) => k),
            ),
            providers: Object.fromEntries(
                (contributions.providers ?? []).map((p) => {
                    const key = providerKey(id, p?.targetPlugin ?? p?.targetPluginId, p?.command)
                    return [key, { enabled: !state.disabledProviders.has(key) }]
                }).filter(([k]) => !k.includes('undefined')),
            ),
        },
        // 内部用：不返回给渲染端
        _main: manifest.main,
    }
}

/** 扫描插件目录：每个含 plugin.json 的一级子目录算一个插件 */
async function discover() {
    const state = await readState()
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
        out.push(await readPlugin(entry.name, dirPath, state))
    }
    return out.sort((a, b) => a.id.localeCompare(b.id))
}

/** 给渲染端的 PluginInfo：剥掉内部字段 */
function publicInfo(p) {
    const { _main, ...rest } = p
    return rest
}

// ---------------------------------------------------------------- 加载

/** 已加载模块的导出，按 pluginId 缓存 */
const loaded = new Map()

/**
 * 加载插件入口，拿到具名导出。失败返回 null 并记日志。
 * 不注入 SDK 反向通道（当前没有插件进程 → 渲染端的推送链路）：
 * 只传给 activate 一个最小句柄，插件侧用可选链调用不会挂。
 */
async function loadPlugin(p) {
    if (loaded.has(p.id)) return loaded.get(p.id)
    const entry = join(p.dirPath, p._main)
    try {
        const mod = await import(pathToFileURL(entry).href)
        if (typeof mod.activate === 'function') {
            await mod.activate({})
        }
        loaded.set(p.id, mod)
        log(`插件 ${p.id} 已加载`)
        return mod
    } catch (err) {
        logAt('ERROR', `插件 ${p.id} 加载失败：${String(err?.message ?? err).replace(/\s+/g, ' ')}`)
        loaded.set(p.id, null)
        return null
    }
}

/** 查插件是否已启用 + 命令是否已启用；禁用时抛错（指定调用语义） */
async function requirePlugin(pluginId, command) {
    const state = await readState()
    if (state.disabled.has(pluginId)) throw new Error(`插件 ${pluginId} 已禁用`)
    if (command && !isCommandEnabled(state, pluginId, command)) {
        throw new Error(`插件 ${pluginId} 的 ${command} 命令已禁用`)
    }
}

async function findPlugin(pluginId) {
    const plugins = await discover()
    return plugins.find((p) => p.id === pluginId) ?? null
}

/** 调一个插件的具名命令；未声明 / 未导出 / 加载失败都算该插件的失败 */
async function callPlugin(p, command, args) {
    const mod = await loadPlugin(p)
    if (!mod) throw new Error(`插件 ${p.id} 加载失败`)
    if (typeof mod[command] !== 'function') throw new Error(`插件 ${p.id} 未导出 ${command}`)
    return await mod[command](...args)
}

// ---------------------------------------------------------------- 领域方法

/**
 * 聚合调用：scope='all' 调所有启用了该命令的插件；scope=pluginId 只调一个。
 * 返回 [{ pluginId, result } | { pluginId, error }] —— 各插件原始结果，渲染端自己合并。
 * 指定调用时若插件/命令被禁用，直接抛错（不返回空数组）。
 */
async function aggregate(scope, command, args) {
    const state = await readState()
    const plugins = await discover()

    let targets
    if (scope === 'all' || scope === undefined || scope === null) {
        targets = plugins.filter((p) =>
            p.enabled &&
            p.commands?.some((c) => (typeof c === 'string' ? c : c?.command) === command) &&
            isCommandEnabled(state, p.id, command),
        )
    } else {
        const p = plugins.find((x) => x.id === scope)
        if (!p) throw new Error(`插件 ${scope} 不存在`)
        if (state.disabled.has(scope)) throw new Error(`插件 ${scope} 已禁用`)
        if (!isCommandEnabled(state, scope, command)) {
            throw new Error(`插件 ${scope} 的 ${command} 命令已禁用`)
        }
        targets = [p]
    }

    return await Promise.all(targets.map(async (p) => {
        try {
            return { pluginId: p.id, result: await callPlugin(p, command, args) }
        } catch (err) {
            return { pluginId: p.id, error: String(err?.message ?? err).slice(0, 300) }
        }
    }))
}

/**
 * 链解析：先按 priority 降序试所有启用的 provider（不检查原命令是否禁用），
 * 第一个成功即返回；provider 全败 → 检查原命令 → 调原插件。
 * 返回单个结果（不是数组）。
 */
async function resolveChain(pluginId, command, args) {
    const state = await readState()
    const plugins = await discover()
    const target = plugins.find((p) => p.id === pluginId)
    if (!target) throw new Error(`插件 ${pluginId} 不存在`)
    if (state.disabled.has(pluginId)) throw new Error(`插件 ${pluginId} 已禁用`)

    const providers = []
    for (const p of plugins) {
        if (!p.enabled || state.disabled.has(p.id)) continue
        for (const contribution of p.providers ?? []) {
            const t = contribution?.targetPlugin ?? contribution?.targetPluginId
            if (t !== pluginId || contribution?.command !== command) continue
            const key = providerKey(p.id, pluginId, command)
            if (state.disabledProviders.has(key)) continue
            providers.push({ plugin: p, priority: Number(contribution?.priority ?? 0) })
        }
    }
    providers.sort((a, b) => b.priority - a.priority)

    for (const entry of providers) {
        try {
            return await callPlugin(entry.plugin, command, args)
        } catch (err) {
            logAt('WARN', `provider ${entry.plugin.id} 处理 ${pluginId}:${command} 失败：${String(err?.message ?? err).slice(0, 300)}`)
        }
    }

    if (!isCommandEnabled(state, pluginId, command)) {
        throw new Error(
            providers.length > 0
                ? `所有 provider 均未能处理 ${pluginId}:${command}，且原命令已禁用`
                : `命令 ${pluginId}:${command} 已禁用且无可用 provider`,
        )
    }
    return await callPlugin(target, command, args)
}

const methods = {
    ping: () => ({ pong: true, protocol: PROTOCOL, pid: process.pid }),

    // ---- 发现（设置页展示用） ----
    'plugin.list': async () => ({ plugins: (await discover()).map(publicInfo), dir: pluginsDir }),
    'plugin.contributions': async () => {
        const plugins = await discover()
        const state = await readState()
        const commands = []
        const menus = []
        for (const p of plugins) {
            if (!p.enabled) continue
            for (const c of p.commands ?? []) {
                const name = typeof c === 'string' ? c : c?.command
                if (isCommandEnabled(state, p.id, name)) commands.push({ pluginId: p.id, ...c })
            }
            for (const m of p.menus ?? []) menus.push({ pluginId: p.id, ...m })
        }
        return { commands, menus, views: [] }
    },
    'plugin.dir': () => pluginsDir,

    // ---- 领域方法（宿主是客户端，只发请求） ----
    // 聚合类：search / searchSuggest / hotSearch → 各插件原始结果数组
    search: (params) => aggregate(params?.scope, 'search', [params?.keyword ?? '', {
        page: params?.page ?? 1,
        pageSize: params?.pageSize ?? 20,
    }]),
    searchSuggest: (params) => aggregate(params?.scope, 'searchSuggest', [params?.keyword ?? '']),
    hotSearch: (params) => aggregate(params?.scope, 'hotSearch', []),

    // 链解析类：getSongLink / getSongLyric → 单值
    getSongLink: (params) => resolveChain(params?.pluginId, 'getSongLink', [
        params?.meta ?? {},
        { quality: params?.quality ?? 'Standard' },
    ]),
    getSongLyric: (params) => resolveChain(params?.pluginId, 'getSongLyric', [params?.meta ?? {}]),

    // ---- 配置（改完立即生效，不重启插件） ----
    'plugin:setEnabled': async (params) => {
        const state = await readState()
        if (params?.enabled) state.disabled.delete(params.pluginId)
        else state.disabled.add(params.pluginId)
        await writeState(state)
        return true
    },
    'plugin:setCommandEnabled': async (params) => {
        const state = await readState()
        state.disabledCommands[params.pluginId] ??= []
        const list = state.disabledCommands[params.pluginId]
        const i = list.indexOf(params.command)
        if (params.enabled) { if (i >= 0) list.splice(i, 1) }
        else if (i < 0) list.push(params.command)
        await writeState(state)
        return true
    },
    'plugin:setProviderEnabled': async (params) => {
        const state = await readState()
        const key = providerKey(params.providerPluginId, params.targetPluginId, params.command)
        if (params.enabled) state.disabledProviders.delete(key)
        else state.disabledProviders.add(key)
        await writeState(state)
        return true
    },
    'plugin:uninstall': async (params) => {
        const state = await readState()
        state.disabled.add(params.pluginId)
        await writeState(state)
        logAt('WARN', `卸载 ${params.pluginId}：已标记禁用，目录需人工清理（本阶段不删文件）`)
        return { success: true }
    },
}

// ---------------------------------------------------------------- HTTP

const server = createServer((req, res) => {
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
    process.stdout.write(
        JSON.stringify({ ready: true, protocol: PROTOCOL, port, token, pid: process.pid }) + '\n',
    )
    log(`插件目录 ${pluginsDir}，监听 127.0.0.1:${port}`)
})

// ---------------------------------------------------------------- 退出

function shutdown(reason) {
    log(`退出：${reason}`)
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 500).unref()
}

process.stdin.resume()
process.stdin.on('end', () => shutdown('stdin 关闭'))
process.stdin.on('close', () => shutdown('stdin 关闭'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', (err) => logAt('ERROR', '未处理的 rejection：', err))
