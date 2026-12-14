/**
 * 插件进程对外 API。
 *
 * 契约：
 *  - 内置命令一律 `__` 前缀；反向推送一律 `host:` 前缀。
 *  - 请求体是对象，键名 = handler 形参名，默认值在形参上声明；`config` 形参取信封顶层。
 *  - 响应 { code: 200, msg, data } / { code: 400, msg }。
 *  - 清单变更类命令经 register 包装，成功后自动推一次 host:snapshot 全量数据。
 *
 * 类型：对外 data 形状统一定义在
 * plugin-host/types/index.d.ts 的 leafy.Plugin 命名空间；本文件不重复字段定义。
 */
import { join, resolve, sep } from 'node:path'
import { rm } from 'node:fs/promises'
import { handle, paramNames } from './server.mjs'
import { plugins } from './plugins.mjs'
import { InstalledCatalog, assertUnique, providerKey } from './installed.mjs'
import { preparePlugin, commitPlugin, iconOf } from './installer.mjs'
import { PluginError, ErrorCode, asPluginError, withTimeout } from './errors.mjs'
import { getCatalog, readCatalog, cachedCatalog, catalogEntry, fetchMetas, resolvePlugin } from './catalog.mjs'
import { fetchChangelog } from './changelog.mjs'
import { compareVersions } from './utils.mjs'
import { pushToHost } from './transport.mjs'

const PROVIDER_TIMEOUT = 30_000

/** 6 小时检查调度的状态文件（上次检查时间） */
export const stateFile = () => join(plugins.dataDir, 'check-state.json')

/** node 来源由 Rust 启动参数传入 */
const runtimeKind = (() => {
    const i = process.argv.indexOf('--runtime-kind')
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : 'unknown'
})()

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

// ---------------------------------------------------------------- 反向推送

/** 已安装插件的展示态：补上 icon 与恒为 null 的版本发布时间 */
async function installedInfo() {
    const iconById = new Map(cachedCatalog().map((c) => [c.id, c.icon]))
    return (await plugins.discover()).map((p) => ({
        ...plugins.publicInfo(p),
        icon: iconById.get(p.id) ?? null,
        versionPublishedAt: null,
    }))
}

/**
 * 推一次全量宿主展示数据：node 来源 / node 版本 / 已安装插件列表。
 * 就绪时推一次；任何清单变更后再推一次。
 */
export async function pushSnapshot() {
    return pushToHost('host:snapshot', {
        runtimeKind,
        nodeVersion: process.version,
        installed: await installedInfo(),
    })
}

/** 推检查更新结果；主动 __checkUpdate 走请求-响应，不推送 */
export function pushUpdateCheck(result) {
    return pushToHost('host:updateCheck', result)
}

/** 会改已安装清单的命令；成功后统一推全量，宿主不再自己刷新 */
const SNAPSHOT_METHODS = new Set([
    '__install', '__update', '__uninstall',
    '__setEnable', '__setCommandEnable', '__setProviderEnable', '__setAutoUpdate',
])

/** 集中处理「变更后推全量」，不逐个 handler 写推送 */
const register = (method, func) => {
    const wrapped = async (...args) => {
        const response = await func(...args)
        if (response?.code === 200 && SNAPSHOT_METHODS.has(method)) {
            await pushSnapshot().catch((err) => plugins.logger.warn('推送全量数据失败', err))
        }
        return response
    }
    return handle(method, wrapped, paramNames(func))
}

// ---------------------------------------------------------------- 业务编排

/** 命令是否启用：descriptor 里已内联成 enable */
const commandOn = (p, command) => p.commands?.find((c) => c.command === command)?.enable !== false

/** 插件 / 命令被禁用时，请求直接失败（由宿主决定如何提示）。 */
async function requireEnabled(descriptor, command) {
    if (descriptor.state !== 'enabled') {
        throw new PluginError(ErrorCode.Disabled, `插件 ${descriptor.id} 已${descriptor.state === 'error' ? '异常' : '禁用'}`)
    }
    if (command && !commandOn(descriptor, command)) {
        throw new PluginError(ErrorCode.Disabled, `插件 ${descriptor.id} 的 ${command} 命令已禁用`)
    }
}

/** 聚合：返回各插件原始结果，失败项带 error，渲染端自己合并。 */
async function aggregate(scope, command, args) {
    const all = await plugins.discover()
    let targets

    if (scope === 'all' || scope === undefined || scope === null) {
        targets = all.filter((p) =>
            p.state === 'enabled' &&
            p.commands.some((c) => c.command === command) &&
            commandOn(p, command),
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
            return { pluginId: p.id, name: p.name ?? p.id, result: await instance.invoke(command, args) }
        } catch (err) {
            return { pluginId: p.id, name: p.name ?? p.id, error: String(err?.message ?? err).slice(0, 300) }
        }
    }))
}

function collectSuggestItems(scoped) {
    const seen = new Set()
    const items = []
    for (const entry of scoped) {
        if (entry.error || !entry.result) continue
        const raw = entry.result
        const list = Array.isArray(raw) ? raw : raw.success === false ? [] : raw.items
        if (!Array.isArray(list)) continue
        for (const text of list) {
            if (typeof text !== 'string' || !text.trim() || seen.has(text)) continue
            seen.add(text)
            items.push(text)
        }
    }
    return items
}

/** 链解析：provider 按 priority 降序试，第一个成功即返回；全败后回退原命令。 */
async function resolveChain(pluginId, command, args) {
    const target = await plugins.find(pluginId)
    await requireEnabled(target, null)

    const all = await plugins.discover()
    const candidates = []

    for (const p of all) {
        if (p.state !== 'enabled') continue
        const declares = p.providers.some((item) =>
            item.toPluginId === pluginId && item?.command === command,
        )
        if (!declares) continue
        const key = providerKey(p.id, pluginId, command)
        if (p.providers.find((item) => item.toPluginId === pluginId && item.command === command)?.enable === false) continue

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

// ---------------------------------------------------------------- 业务命令

const SEARCH_TYPES = new Set(['song'])
const MAX_PAGE_SIZE = 100

register('search', async (keyword = '', type = 'song', scope = 'all', page = 1, pageSize = 20) => {
    if (!SEARCH_TYPES.has(type)) {
        throw new PluginError(ErrorCode.InvalidArg, `暂不支持的搜索类型：${type}`)
    }
    const size = Math.min(Math.max(1, Number(pageSize) || 20), MAX_PAGE_SIZE)
    const scoped = await aggregate(scope, 'search', { keyword, type, page, pageSize: size })

    const results = scoped.map((item) => {
        if (item.error) {
            return { pluginId: item.pluginId, name: item.name, total: 0, isEnd: true, error: item.error, items: [] }
        }
        const raw = item.result
        const list = Array.isArray(raw) ? raw : (raw?.items ?? raw?.songs)
        const items = Array.isArray(list) ? list : []
        const total = Array.isArray(raw) ? items.length : (raw?.total ?? items.length)
        const isEnd = Array.isArray(raw) ? items.length < size : (raw?.isEnd ?? items.length < size)
        return { pluginId: item.pluginId, name: item.name, total, isEnd, items }
    })

    return success({
        totalCount: results.reduce((n, r) => n + r.items.length, 0),
        type,
        page,
        pageSize: size,
        failed: results.filter((r) => r.error).length,
        results,
    })
})

register('searchSuggest', async (keyword = '', scope = 'all') =>
    success({ items: collectSuggestItems(await aggregate(scope, 'searchSuggest', { keyword })) }))

register('hotSearch', async (scope = 'all') =>
    success({ items: collectSuggestItems(await aggregate(scope, 'hotSearch', {})) }))

register('getSongLink', async (pluginId, pluginSongId, meta = {}, quality = 'Standard') =>
    success(await resolveChain(pluginId, 'getSongLink', { pluginSongId, meta, quality })))

register('getSongLyric', async (pluginId, pluginSongId, meta = {}) =>
    success(await resolveChain(pluginId, 'getSongLyric', { pluginSongId, meta })))

// ---------------------------------------------------------------- 内置命令

/** __ping() -> { pong: true, pid: number } */
register('__ping', () => success({ pong: true, pid: process.pid }))

/**
 * 视图开关通知（渲染端 → 插件进程）：按 pluginId 找已激活实例触发 onOpen/onClose。
 * 未激活 / 未注册回调时 no-op。
 */
register('__viewOpened', (pluginId) => {
    plugins.peekInstance(String(pluginId ?? ''))?.notifyViewOpen()
    return success(true)
})
register('__viewClosed', (pluginId) => {
    plugins.peekInstance(String(pluginId ?? ''))?.notifyViewClose()
    return success(true)
})

/**
 * 页面主动请求后端（viewBridge 的 lv:call → req）。
 * 调实例用 ctx.view.handle 注册的对应 action handler，返回 Result<T>（页面侧构造的规则同形）。
 * handler 抛错/未注册 → success({success:false,error})。
 */
register('__viewCall', async (pluginId, action, payload) => {
    const instance = plugins.peekInstance(String(pluginId ?? ''))
    if (!instance || instance.status !== 'active') {
        return success({ success: false, error: '插件未激活' })
    }
    const event = {
        action: String(action ?? ''),
        payload,
        pluginId: instance.id,
        timestamp: Date.now(),
    }
    try {
        const value = await instance.callViewHandler(String(action ?? ''), event)
        return success({ success: true, value })
    } catch (err) {
        return success({ success: false, error: String(err?.message ?? err).slice(0, 300) })
    }
})

/**
 * __list(config) -> CatalogEntry[]：返回可安装插件列表。
 * config.cache（秒）由宿主指定内存缓存时长；缓存新鲜直接返回。
 */
register('__list', async (config) => {
    const cacheSeconds = Number(config?.cache) || 0
    const catalog = await getCatalog(cacheSeconds)
    return success(catalog.plugins.map(catalogEntry))
})

/** __dir() -> string（插件目录绝对路径） */
register('__dir', () => success(plugins.pluginsDir))

/** __setEnable(pluginId, enable) -> true（改清单后立即 dispose 实例） */
register('__setEnable', async (pluginId, enable) => {
    await plugins.withLock(pluginId, async () => {
        await plugins.catalog.update((catalog) => {
            const entry = catalog.plugins.find((p) => p.id === pluginId)
            if (entry) entry.enabled = !!enable
        })
        await plugins.dispose(pluginId)
    })
    return success(true)
})

/** __setCommandEnable(pluginId, command, enable) -> true */
register('__setCommandEnable', async (pluginId, command, enable) => {
    await plugins.catalog.update((catalog) => {
        const entry = catalog.plugins.find((p) => p.id === pluginId)
        if (!entry) return
        const list = entry.disabledCommands ??= []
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
register('__setProviderEnable', async (providerPluginId, targetPluginId, command, enable) => {
    const key = providerKey(providerPluginId, targetPluginId, command)
    await plugins.catalog.update((catalog) => {
        const entry = catalog.plugins.find((p) => p.id === providerPluginId)
        if (!entry) return
        const list = entry.disabledProviders ??= []
        const i = list.indexOf(key)
        if (enable) {
            if (i >= 0) list.splice(i, 1)
        } else if (i < 0) {
            list.push(key)
        }
    })
    return success(true)
})

/**
 * __uninstall(pluginId) -> { success: true }
 * 真卸载：dispose 实例 → 删插件目录 → 删 .data/<id> 私有数据 → 清状态残留。
 */
register('__uninstall', async (pluginId) => {
    return await plugins.withLock(pluginId, async () => {
        const descriptor = await plugins.find(pluginId)
        const root = resolve(plugins.pluginsDir)
        const target = resolve(descriptor.dirPath)
        const dataRoot = resolve(plugins.dataDir)
        const dataTarget = resolve(dataRoot, pluginId)
        const inside = (child, parent) => child !== parent && child.startsWith(parent + sep)
        if (!inside(target, root) || !inside(dataTarget, dataRoot)) {
            throw new PluginError(ErrorCode.Internal, `插件 ${pluginId} 的路径越界，拒绝卸载`)
        }

        await plugins.dispose(pluginId)
        await rm(target, { recursive: true, force: true })
        try {
            await rm(dataTarget, { recursive: true, force: true })
        } catch (err) {
            plugins.logger.warn(`卸载 ${pluginId}：私有数据删除失败`, err)
        }
        await plugins.catalog.update((catalog) => {
            catalog.plugins = catalog.plugins.filter((p) => p.id !== pluginId)
            for (const p of catalog.plugins) {
                if (Array.isArray(p.disabledProviders)) {
                    p.disabledProviders = p.disabledProviders.filter((key) => !key.split(':').includes(pluginId))
                }
            }
        })
        plugins.logger.info(`已卸载 ${pluginId}：目录 ${target}`)
        return success({ success: true })
    })
})

// ---------------------------------------------------------------- 安装 / 更新

/** __install(name) -> InstalledEntry：按索引里的名字安装 */
register('__install', async (name = '') => {
    const catalog = await getCatalog(0)
    const entry = resolvePlugin(catalog, String(name))
    return await plugins.withLock(entry.id, async () => {
        if (await plugins.catalog.find(entry.id)) {
            throw new PluginError(ErrorCode.Internal, `插件 ${entry.id} 已安装`)
        }

        const { manifest, source, staging } = await preparePlugin(entry, plugins.logger)
        try {
            const dir = entry.id
            const target = InstalledCatalog.safeDir(plugins.pluginsDir, dir)
            await commitPlugin(source, target, plugins.logger)
            // 本地图标：包内确实有 manifest.icon 指向的文件才记相对路径，否则沿用市场索引的远端 icon
            const localIcon = await iconOf(manifest.icon, target)
            const installed = {
                id: manifest.id,
                name: manifest.name,
                alias: manifest.alias,
                description: manifest.description,
                version: manifest.version,
                dir,
                main: manifest.main,
                enabled: true,
                autoUpdate: true,
                home_url: entry.home_url,
                download_url: entry.download_url,
                icon: localIcon ?? entry.icon ?? null,
                commands: manifest.commands,
                providers: manifest.providers,
                page: manifest.page,
                disabledCommands: [],
                disabledProviders: [],
                installedAt: new Date().toISOString(),
            }
            await plugins.catalog.update((list) => {
                assertUnique(list, installed.id)
                list.plugins.push(installed)
            })
            plugins.logger.info(`已安装插件 ${installed.id} v${installed.version}`)
            return success(installed)
        } finally {
            await rm(staging, { recursive: true, force: true }).catch(() => {})
        }
    })
})

/** 检查更新结果 */
export async function buildCheckResult() {
    const installed = (await plugins.catalog.load()).plugins
    const targets = installed
        .filter((p) => p.home_url)
        .map((p) => ({ id: p.id, homeUrl: p.home_url }))
    const fetched = await fetchMetas(targets)
    const byId = new Map(fetched.map((f) => [f.id, f]))

    const results = installed.map((p) => {
        const local = p.version ?? '0.0.0'
        const base = { id: p.id, local, latest: null, latestPublishedAt: null, hasUpdate: false, error: null }
        if (!p.home_url) return { ...base, error: '缺少主页地址，无法检查更新' }
        const hit = byId.get(p.id)
        const latest = hit?.meta?.version ?? null
        if (!latest) return { ...base, error: hit?.error ?? '远端未提供版本号' }
        return {
            id: p.id, local, latest,
            latestPublishedAt: hit?.meta?.publishedAt ?? null,
            hasUpdate: compareVersions(latest, local) > 0,
            error: null,
        }
    })
    return { checkedAt: new Date().toISOString(), results }
}

/** __checkUpdate() -> UpdateCheckResult */
register('__checkUpdate', async () => success(await buildCheckResult()))

/** __changelog(pluginId) -> ChangelogResult：读 <home_url>/CHANGELOG.md 并解析成版本块。 */
register('__changelog', async (pluginId = '') => {
    const id = String(pluginId).trim()
    if (!id) throw new PluginError(ErrorCode.InvalidArg, '缺少 pluginId')
    const entry = await plugins.catalog.find(id)
    if (!entry) throw new PluginError(ErrorCode.NoPlugin, `插件 ${id} 未安装`)
    const r = await fetchChangelog(entry.home_url)
    return success({ id, ...r })
})

/** __setAutoUpdate(pluginId, enable) -> true：单插件自动更新开关 */
register('__setAutoUpdate', async (pluginId, enable) => {
    await plugins.catalog.update((catalog) => {
        const entry = catalog.plugins.find((p) => p.id === pluginId)
        if (entry) entry.autoUpdate = !!enable
    })
    return success(true)
})

/** 版本号 → 目录名安全段：只留字母数字与 . _ -，其余替换为 - */
const versionSegment = (version) => String(version).replace(/[^A-Za-z0-9._-]/g, '-')

/**
 * 更新一个插件（影子实例方案）：下载到新目录 → 影子实例激活验证 → 原子切主 → 清旧目录。
 * catalog 可由 6 小时自动扫描传入，避免重复访问远端；不传则即时拉一次。
 */
export async function updatePlugin(pluginId, { auto = false, catalog = null } = {}) {
    return await plugins.withLock(pluginId, async () => {
        const current = await plugins.catalog.find(pluginId)
        if (!current) throw new PluginError(ErrorCode.NoPlugin, `插件 ${pluginId} 未安装`)
        const source = catalog ?? await readCatalog()
        const entry = source.plugins.find((p) => p.id === pluginId)
        if (!entry) throw new PluginError(ErrorCode.NoPlugin, `索引里找不到插件 ${pluginId}`)

        const liveDir = InstalledCatalog.safeDir(plugins.pluginsDir, current.dir)
        const { manifest, source: stagingSource, staging } = await preparePlugin(entry, plugins.logger)
        try {
            const dir = `${pluginId}@${versionSegment(manifest.version)}`
            const target = InstalledCatalog.safeDir(plugins.pluginsDir, dir)
            if (target === liveDir) {
                throw new PluginError(
                    ErrorCode.Internal,
                    `插件 ${pluginId} 已在 v${manifest.version}（目录相同），无法原地更新；如需重装请先卸载`,
                )
            }
            await commitPlugin(stagingSource, target, plugins.logger)
            // 新版本可能换图标：以新目录里的 manifest.icon 为准重新探测
            const localIcon = await iconOf(manifest.icon, target)
            const updated = {
                ...current,
                name: manifest.name,
                alias: manifest.alias,
                description: manifest.description,
                version: manifest.version,
                dir,
                main: manifest.main,
                icon: localIcon ?? current.icon ?? null,
                commands: manifest.commands,
                providers: manifest.providers,
                page: manifest.page,
                home_url: entry.home_url,
                download_url: entry.download_url,
                installedAt: new Date().toISOString(),
                lastFailedVersion: undefined,
            }

            let shadow
            try {
                shadow = await plugins.activateShadow(updated)
            } catch (err) {
                await rm(target, { recursive: true, force: true }).catch(() => {})
                await plugins.catalog.update((list) => {
                    const e = list.plugins.find((p) => p.id === pluginId)
                    if (e) e.lastFailedVersion = manifest.version
                })
                plugins.logger.warn(`插件 ${pluginId} 更新到 v${manifest.version} 激活失败，已回滚`, err)
                throw err
            }

            if (auto && plugins.busyCount(pluginId) > 0) {
                await shadow.dispose()
                await rm(target, { recursive: true, force: true }).catch(() => {})
                return { deferred: true }
            }

            const prev = plugins.promote(pluginId, shadow)
            await plugins.catalog.update((list) => {
                const i = list.plugins.findIndex((p) => p.id === pluginId)
                if (i >= 0) list.plugins[i] = updated
            })
            plugins.logger.info(`已更新插件 ${pluginId} → v${manifest.version}（目录 ${dir}）`)
            if (prev) {
                await prev.dispose().catch((err) => plugins.logger.warn(`旧实例停用失败：${pluginId}`, err))
            }
            await rm(liveDir, { recursive: true, force: true }).catch((err) =>
                plugins.logger.warn(`旧插件目录删除失败：${liveDir}`, err))
            return { deferred: false, entry: updated, fromVersion: current.version }
        } finally {
            await rm(staging, { recursive: true, force: true }).catch(() => {})
        }
    })
}

/** __update(pluginId) -> InstalledEntry：手动更新走同一条影子实例链路 */
register('__update', async (pluginId) => {
    const r = await updatePlugin(String(pluginId))
    return success(r.entry)
})
