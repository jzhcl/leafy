/**
 * 插件进程对外 API —— 业务层：聚合、provider 链、启用判断、开关写入、贡献点、响应构造。
 * 模块级单例 plugins 提供全部插件及其状态；顶层 handle() 注册对外能力。
 *
 * 契约：
 *  - 业务命令用裸名（对应插件注册的同名命令）；内置命令一律 `__` 前缀。
 *  - 请求体是对象，键名 = handler 形参名，默认值在形参上声明。
 *  - 响应 { code: 200, msg, data } / { code: 400, msg } 在本文件构造，rpc 只透传。
 *  - 根 package.json 为 type:module，本文件用 .js 扩展名即 ESM。
 *
 * 类型唯一定义：plugin-host/types/index.d.ts（全局 leafy.Plugin.*，靠 tsconfig include 自动发现）。
 * 本文件只写「每个请求 → data 形状」，不重复字段定义。
 * 下面的 Scoped<T> 只是签名简写：{ pluginId, result?: T, error?: string }[]（aggregate 的返回）。
 *
 * 尚未实现（2026-12-05 真网调研结论，不是当前返回字段，别当契约用）：
 *  - 分类搜索：song | album | playlist | mv | lyric，各类结果形状不同
 *  - 展示扩展：subtitle / aliases / original / lyricPreview / variants /
 *               releaseDate / mvId / isVip / popularity（两个 mapper 目前都没返回）
 */
import { join } from 'node:path'
import { handle } from './server.mjs'
import { plugins } from './plugins.mjs'
import { StateStore } from './StateStore.mjs'
import { PluginError, ErrorCode, asPluginError, withTimeout } from './errors.mjs'
import { readCatalog, refreshCatalog, resolvePlugin } from './catalog.mjs'

const PROVIDER_TIMEOUT = 30_000
const commandName = (c) => (typeof c === 'string' ? c : c?.command)
const pluginTarget = (p) => p?.targetPlugin ?? p?.targetPluginId

// ---------------------------------------------------------------- 响应构造

/** 统一响应形状；data 为 undefined 时不带该字段。 */
export function buildResponse(code, msg, data) {
    const out = { code, msg }
    if (data !== undefined) out.data = data
    return out
}

export function success(data, msg = 'Success') {
    return buildResponse(200, msg, data)
}

export function error(msg, code = 400) {
    return buildResponse(code, msg)
}

/** 业务异常 → 结构化失败；由组合根注入 server，供 404 与 handler 抛错共用。 */
export function errorResponse(err) {
    return error(asPluginError(err).message)
}

// ---------------------------------------------------------------- 业务编排

/** 插件 / 命令被禁用时，请求直接失败（由宿主决定如何提示）。 */
async function requireEnabled(descriptor, command) {
    const state = await plugins.state.load()
    if (state.disabled.has(descriptor.id)) {
        throw new PluginError(ErrorCode.Disabled, `插件 ${descriptor.id} 已禁用`)
    }
    if (command && !StateStore.commandEnabled(state, descriptor.id, command)) {
        throw new PluginError(ErrorCode.Disabled, `插件 ${descriptor.id} 的 ${command} 命令已禁用`)
    }
}

/** 聚合：返回各插件原始结果，失败项带 error，渲染端自己合并。 */
async function aggregate(scope, command, args) {
    const state = await plugins.state.load()
    const all = await plugins.discover()
    let targets

    if (scope === 'all' || scope === undefined || scope === null) {
        targets = all.filter((p) =>
            p.enabled &&
            p.commands.some((c) => commandName(c) === command) &&
            StateStore.commandEnabled(state, p.id, command),
        )
    } else {
        const p = all.find((x) => x.id === scope)
        if (!p) throw new PluginError(ErrorCode.NoPlugin, `插件 ${scope} 不存在`)
        await requireEnabled(p, command)
        targets = [p]
    }

    return Promise.all(targets.map(async (p) => {
        try {
            const instance = await plugins.instanceFor(p)
            return { pluginId: p.id, result: await instance.invoke(command, args) }
        } catch (err) {
            return { pluginId: p.id, error: String(err?.message ?? err).slice(0, 300) }
        }
    }))
}

/** 链解析：provider 按 priority 降序试，第一个成功即返回；全败后回退原命令。 */
async function resolveChain(pluginId, command, args) {
    const target = await plugins.find(pluginId)
    await requireEnabled(target, null)

    const state = await plugins.state.load()
    const all = await plugins.discover()
    const candidates = []

    for (const p of all) {
        if (!p.enabled || state.disabled.has(p.id)) continue
        const declares = p.providers.some((item) =>
            pluginTarget(item) === pluginId && item?.command === command,
        )
        if (!declares) continue
        const key = StateStore.providerKey(p.id, pluginId, command)
        if (state.disabledProviders.has(key)) continue

        try {
            const instance = await plugins.instanceFor(p)
            await instance.activate()
            for (const provider of instance.providers) {
                if (provider.targetPluginId === pluginId && provider.command === command) {
                    candidates.push(provider)
                }
            }
        } catch (err) {
            plugins.logger.warn(`provider ${p.id} 激活失败`, err)
        }
    }
    candidates.sort((a, b) => b.priority - a.priority)

    for (const provider of candidates) {
        try {
            return await withTimeout(provider.handler(args), PROVIDER_TIMEOUT, `${provider.providerPluginId}:${command}`)
        } catch (err) {
            plugins.logger.warn(`provider ${provider.providerPluginId} 处理 ${pluginId}:${command} 失败`, err)
        }
    }

    await requireEnabled(target, command)
    const instance = await plugins.instanceFor(target)
    return await instance.invoke(command, args)
}

/** 跨插件贡献点：只暴露启用插件 + 启用命令。 */
async function contributions() {
    const state = await plugins.state.load()
    const commands = []
    const menus = []
    for (const p of await plugins.discover()) {
        if (!p.enabled) continue
        for (const c of p.commands) {
            const name = commandName(c)
            if (StateStore.commandEnabled(state, p.id, name)) commands.push({ pluginId: p.id, ...c })
        }
        for (const m of p.menus) menus.push({ pluginId: p.id, ...m })
    }
    return { commands, menus }
}

// ---------------------------------------------------------------- 业务命令

/** search(keyword, scope?, page?, pageSize?) -> Scoped<leafy.Plugin.SearchResult | leafy.Plugin.Song[]>[] */
handle('search', async (keyword = '', scope = 'all', page = 1, pageSize = 20) =>
    success(await aggregate(scope, 'search', { keyword, page, pageSize })))

/** searchSuggest(keyword, scope?) -> Scoped<{ items: string[] }>[] */
handle('searchSuggest', async (keyword = '', scope = 'all') =>
    success(await aggregate(scope, 'searchSuggest', { keyword })))

/** hotSearch(scope?) -> Scoped<{ items: string[] }>[] */
handle('hotSearch', async (scope = 'all') =>
    success(await aggregate(scope, 'hotSearch', {})))

/** getSongLink(pluginId, meta, quality?) -> leafy.Plugin.SongLink（provider 链优先，失败回退原命令） */
handle('getSongLink', async (pluginId, meta = {}, quality = 'Standard') =>
    success(await resolveChain(pluginId, 'getSongLink', { meta, quality })))

/** getSongLyric(pluginId, meta) -> leafy.Plugin.SongLyric | { success: false } */
handle('getSongLyric', async (pluginId, meta = {}) =>
    success(await resolveChain(pluginId, 'getSongLyric', { meta })))

// ---------------------------------------------------------------- 内置命令

/** __ping() -> { pong: true, protocol: 'tauri', pid: number } */
handle('__ping', () => success({ pong: true, protocol: 'tauri', pid: process.pid }))

/** __list() -> { plugins: leafy.Plugin.PluginInfo[], dir: string } */
handle('__list', async () => success({
    plugins: (await plugins.discover()).map((p) => plugins.publicInfo(p)),
    dir: plugins.pluginsDir,
}))

/** __contributions() -> { commands: object[], menus: object[] } */
handle('__contributions', async () => success(await contributions()))

/** __dir() -> string（插件目录绝对路径） */
handle('__dir', () => success(plugins.pluginsDir))

/** __catalog(name?) -> leafy.Plugin.Catalog；传 name 则返回解析到的 leafy.Plugin.CatalogEntry（短名解析） */
handle('__catalog', async (name = '') => {
    const { at, ...catalog } = await readCatalog({ cacheFile: join(plugins.dataDir, 'catalog-cache.json') })
    return success(name ? resolvePlugin(catalog, name) : catalog)
})

/** __catalogRefresh() -> true（丢掉内存里的索引，下次 __catalog 重新拉取） */
handle('__catalogRefresh', () => {
    refreshCatalog()
    return success(true)
})

/** __setEnable(pluginId, enable) -> true（改状态后立即 dispose 实例） */
handle('__setEnable', async (pluginId, enable) => {
    await plugins.state.update((state) => {
        if (enable) state.disabled.delete(pluginId)
        else state.disabled.add(pluginId)
    })
    // 开关改变即丢弃实例：下次请求重新 setup，不沿用过期的运行态。
    await plugins.dispose(pluginId)
    return success(true)
})

/** __setCommandEnable(pluginId, command, enable) -> true */
handle('__setCommandEnable', async (pluginId, command, enable) => {
    await plugins.state.update((state) => {
        const list = state.disabledCommands[pluginId] ??= []
        const i = list.indexOf(command)
        if (enable) {
            if (i >= 0) list.splice(i, 1)
        } else if (i < 0) {
            list.push(command)
        }
    })
    return success(true)
})

/** __setProviderEnable(providerPluginId, targetPluginId, command, enable) -> true */
handle('__setProviderEnable', async (providerPluginId, targetPluginId, command, enable) => {
    const key = StateStore.providerKey(providerPluginId, targetPluginId, command)
    await plugins.state.update((state) => {
        if (enable) state.disabledProviders.delete(key)
        else state.disabledProviders.add(key)
    })
    return success(true)
})

/**
 * __uninstall(pluginId) -> { success: true }
 * 当前只标记禁用并 dispose，不删插件目录（日志里已注明「目录需人工清理」）。
 */
handle('__uninstall', async (pluginId) => {
    await plugins.state.update((state) => state.disabled.add(pluginId))
    await plugins.dispose(pluginId)
    plugins.logger.warn(`卸载 ${pluginId}：已标记禁用，目录需人工清理（本阶段不删文件）`)
    return success({ success: true })
})
