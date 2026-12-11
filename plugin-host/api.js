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
 * 类型归属：__list 的返回形状在 src/shared/types/plugin.d.ts（渲染端消费），
 * 插件业务契约（Song / SongLyric / SearchResult / SongLink）在 plugin-host/types/index.d.ts。
 * 本文件只写「每个请求 → data 形状」，不重复字段定义。
 * 下面的 Scoped<T> 只是签名简写：{ pluginId, result?: T, error?: string }[]（aggregate 的返回）。
 *
 * 当前不返回的字段（别当契约用）：
 *  - 分类搜索：song | album | playlist | mv | lyric，各类结果形状不同
 *  - 展示扩展：subtitle / aliases / original / lyricPreview / variants /
 *               releaseDate / mvId / isVip / popularity
 */
import { join, resolve, sep } from 'node:path'
import { rm } from 'node:fs/promises'
import { handle } from './server.mjs'
import { plugins } from './plugins.mjs'
import { InstalledCatalog, assertUnique, providerKey } from './installed.mjs'
import { preparePlugin, commitPlugin } from './installer.mjs'
import { PluginError, ErrorCode, asPluginError, withTimeout } from './errors.mjs'
import { readCatalog, peekCatalog, startCatalogSync, refreshPluginMeta, resolvePlugin } from './catalog.mjs'

const PROVIDER_TIMEOUT = 30_000

/** 索引缓存的落盘位置：__list / __install / __update 与后台刷新共用 */
const catalogCache = () => join(plugins.dataDir, 'catalog-cache.json')

/** 启动后台索引刷新（读上次刷新时间安排下一次）；由 host.mjs 调用一次 */
export function startBackgroundSync() {
    startCatalogSync({
        cacheFile: catalogCache(),
        logger: plugins.logger,
        // D6：只信 remote 来源 —— 每次拿到新鲜远端索引后做一轮自动更新扫描
        onRemoteRefresh: (c) => runAutoUpdateSweep(c),
    })
}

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

/** 跨插件贡献点：只暴露启用插件 + 启用命令。 */
async function contributions() {
    const commands = []
    for (const p of await plugins.discover()) {
        if (p.state !== 'enabled') continue
        for (const c of p.commands) {
            if (c.enable !== false) commands.push({ pluginId: p.id, command: c.command, title: c.title })
        }
    }
    return { commands }
}

// ---------------------------------------------------------------- 业务命令

/** 目前只支持歌曲搜索；album / singer 留给后续（结果形状不同，见 items） */
const SEARCH_TYPES = new Set(['song'])
/** pageSize 上限：不让插件被要求一次返回上千条 */
const MAX_PAGE_SIZE = 100

/**
 * search(keyword, type, scope, page, pageSize) -> { totalCount, type, page, pageSize, failed, results }
 *
 * results 每项：{ pluginId, name, total, isEnd, error?, items }
 *  - `total` 是该插件对关键词的总命中数；`totalCount` 是本次实际返回条数之和
 *  - 失败项固定 `items: []` / `total: 0` / `isEnd: true`，并带 `error`
 *  - `failed` = results 中带 error 的项数（≤ results.length）
 */
handle('search', async (keyword = '', type = 'song', scope = 'all', page = 1, pageSize = 20) => {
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
        // 兼容两种退化形态：插件直接返回数组；旧契约的 songs 字段（插件迁移到 items 后可删这条）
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

/** searchSuggest(keyword, scope?) -> Scoped<{ items: string[] }>[] */
handle('searchSuggest', async (keyword = '', scope = 'all') =>
    success(await aggregate(scope, 'searchSuggest', { keyword })))

/** hotSearch(scope?) -> Scoped<{ items: string[] }>[] */
handle('hotSearch', async (scope = 'all') =>
    success(await aggregate(scope, 'hotSearch', {})))

/**
 * getSongLink(pluginId, pluginSongId, meta, quality?) -> leafy.Plugin.SongLink
 * （provider 链优先，失败回退原命令）
 *
 * pluginSongId 是插件侧主键（宿主从 Song 上取）；meta 是 SongMeta，
 * 插件私有数据在 meta.plugin[自己的 pluginId] 下。
 */
handle('getSongLink', async (pluginId, pluginSongId, meta = {}, quality = 'Standard') =>
    success(await resolveChain(pluginId, 'getSongLink', { pluginSongId, meta, quality })))

/** getSongLyric(pluginId, pluginSongId, meta) -> leafy.Plugin.SongLyric | { success: false } */
handle('getSongLyric', async (pluginId, pluginSongId, meta = {}) =>
    success(await resolveChain(pluginId, 'getSongLyric', { pluginSongId, meta })))

// ---------------------------------------------------------------- 内置命令

/** __ping() -> { pong: true, protocol: 'tauri', pid: number } */
handle('__ping', () => success({ pong: true, protocol: 'tauri', pid: process.pid }))

/**
 * __list() -> { plugins, installed_plugins }
 *   plugins：可安装列表（来自索引缓存，version 为最新版本、icon 为图标地址）
 *   installed_plugins：已安装列表（来自 installed.json，version 为当前版本）
 * 只读本地缓存，不发任何外网请求。
 */
handle('__list', async () => {
    // 只读缓存、绝不联网：索引还没由后台拉到时，可安装列表为空，不影响已安装列表
    const catalogPlugins = (await peekCatalog(catalogCache()))?.plugins ?? []
    // 已安装插件的 icon 取自索引缓存（暂不本地化），索引里没有则为 null
    const iconById = new Map(catalogPlugins.map((c) => [c.id, c.icon]))
    const installed = (await plugins.discover()).map((p) => ({
        ...plugins.publicInfo(p),
        icon: iconById.get(p.id) ?? null,
    }))

    return success({
        plugins: catalogPlugins.map((c) => ({
            id: c.id,
            name: c.name,
            version: c.version,
            description: c.description,
            home_url: c.home_url,
            icon: c.icon,
        })),
        installed_plugins: installed,
    })
})

/** __contributions() -> { commands: { pluginId, command, title }[] } */
handle('__contributions', async () => success(await contributions()))

/** __dir() -> string（插件目录绝对路径） */
handle('__dir', () => success(plugins.pluginsDir))


/** __setEnable(pluginId, enable) -> true（改清单后立即 dispose 实例） */
handle('__setEnable', async (pluginId, enable) => {
    await plugins.withLock(pluginId, async () => {
        await plugins.catalog.update((catalog) => {
            const entry = catalog.plugins.find((p) => p.id === pluginId)
            if (entry) entry.enabled = !!enable
        })
        // 开关改变即丢弃实例：下次请求重新 setup，不沿用过期的运行态。
        await plugins.dispose(pluginId)
    })
    return success(true)
})

/** __setCommandEnable(pluginId, command, enable) -> true */
handle('__setCommandEnable', async (pluginId, command, enable) => {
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
handle('__setProviderEnable', async (providerPluginId, targetPluginId, command, enable) => {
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
 * DB 里的歌曲/歌单等数据归宿主管理，这里不碰。
 * 目录与私有数据目录都必须落在各自根目录之下，防止 manifest.id 里的路径段越界删除。
 */
handle('__uninstall', async (pluginId) => {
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
            // provider key 任一段命中该 id 的都清掉，避免别的插件留下指向它的开关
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

/** __install(name) -> leafy.Plugin.InstalledEntry：按索引里的名字安装 */
handle('__install', async (name = '') => {
    const catalog = await readCatalog({ cacheFile: catalogCache() })
    const entry = resolvePlugin(catalog, String(name))
    return await plugins.withLock(entry.id, async () => {
        // 先查重，避免下载到一半才发现已安装
        if (await plugins.catalog.find(entry.id)) {
            throw new PluginError(ErrorCode.Internal, `插件 ${entry.id} 已安装`)
        }

        const { manifest, source, staging } = await preparePlugin(entry, plugins.logger)
        try {
            const dir = entry.id
            const target = InstalledCatalog.safeDir(plugins.pluginsDir, dir)
            await commitPlugin(source, target, plugins.logger)
            const installed = {
                id: manifest.id,
                name: manifest.name,
                label: manifest.label,
                description: manifest.description,
                version: manifest.version,
                dir,
                main: manifest.main,
                enabled: true,
                autoUpdate: true,
                home_url: entry.home_url,
                download_url: entry.download_url,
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

/**
 * __checkUpdate(pluginId) -> { id, local, latest, hasUpdate }
 * 立即检查一个已安装插件的远端版本（宿主点名的场景），并刷新索引缓存里的版本与图标，
 * 下次 __list 即可反映。整批检查由后台 6 小时的索引刷新负责，这里不查全部。
 */
handle('__checkUpdate', async (pluginId = '') => {
    const id = String(pluginId).trim()
    if (!id) throw new PluginError(ErrorCode.Internal, '缺少 pluginId')
    const entry = await plugins.catalog.find(id)
    if (!entry) throw new PluginError(ErrorCode.NoPlugin, `插件 ${id} 未安装`)
    if (!entry.home_url) throw new PluginError(ErrorCode.Internal, `插件 ${id} 缺少主页地址，无法检查更新`)

    const meta = await refreshPluginMeta(catalogCache(), id, entry.home_url)
    const latest = meta.version
    const hasUpdate = latest ? compareVersions(latest, entry.version) > 0 : false
    return success({ id, local: entry.version, latest, hasUpdate })
})

/** 版本比较：三段数字，与渲染端 compareVersion 同规则 */
function compareVersions(a, b) {
    const pa = String(a).split('.')
    const pb = String(b).split('.')
    for (let i = 0; i < 3; i++) {
        const d = (Number(pa[i]) || 0) - (Number(pb[i]) || 0)
        if (d !== 0) return d
    }
    return 0
}

/** __setAutoUpdate(pluginId, enable) -> true：单插件自动更新开关（清单缺省视为开启） */
handle('__setAutoUpdate', async (pluginId, enable) => {
    await plugins.catalog.update((catalog) => {
        const entry = catalog.plugins.find((p) => p.id === pluginId)
        if (entry) entry.autoUpdate = !!enable
    })
    return success(true)
})

/** 版本号 → 目录名安全段：只留字母数字与 . _ -，其余替换为 - */
const versionSegment = (version) => String(version).replace(/[^A-Za-z0-9._-]/g, '-')

/**
 * 更新一个插件（影子实例方案，D1/D5）：
 * 下载解压到新目录 <id>@<version>（旧目录不动，旧实例继续服务）→ 影子实例激活验证 →
 * 成功才原子切主（注册表换实例 + 清单 dir 换新）→ 旧实例在途请求自然跑完后停用、删旧目录。
 * 失败路径：激活失败 → 删影子目录、记 lastFailedVersion（D3），旧插件毫发无损。
 * auto=true（自动更新路径）时切换前检查在途请求，忙则让路推迟本轮（D2）；
 * 手动更新是用户点名，照常切换。
 */
export async function updatePlugin(pluginId, { auto = false } = {}) {
    return await plugins.withLock(pluginId, async () => {
        const current = await plugins.catalog.find(pluginId)
        if (!current) throw new PluginError(ErrorCode.NoPlugin, `插件 ${pluginId} 未安装`)
        const catalog = await readCatalog({ cacheFile: catalogCache() })
        const entry = catalog.plugins.find((p) => p.id === pluginId)
        if (!entry) throw new PluginError(ErrorCode.NoPlugin, `索引里找不到插件 ${pluginId}`)

        const liveDir = InstalledCatalog.safeDir(plugins.pluginsDir, current.dir)
        const { manifest, source, staging } = await preparePlugin(entry, plugins.logger)
        try {
            const dir = `${pluginId}@${versionSegment(manifest.version)}`
            const target = InstalledCatalog.safeDir(plugins.pluginsDir, dir)
            if (target === liveDir) {
                throw new PluginError(
                    ErrorCode.Internal,
                    `插件 ${pluginId} 已在 v${manifest.version}（目录相同），无法原地更新；如需重装请先卸载`,
                )
            }
            // 暂存目录整体移入新版本目录：老目录不动；目标若有崩溃残骸，commitPlugin 会先备份再换
            await commitPlugin(source, target, plugins.logger)
            const updated = {
                ...current,
                name: manifest.name,
                label: manifest.label,
                description: manifest.description,
                version: manifest.version,
                dir,
                main: manifest.main,
                commands: manifest.commands,
                providers: manifest.providers,
                page: manifest.page,
                home_url: entry.home_url,
                download_url: entry.download_url,
                installedAt: new Date().toISOString(),
                // 新版本激活成功后清掉旧版本的失败记录（JSON 序列化会丢弃 undefined）
                lastFailedVersion: undefined,
            }

            // ① 影子实例先激活验证：这一步之前旧插件全程可用、目录未动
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

            // ② 自动更新让路：切换前有在途请求就推迟，下轮索引刷新再试
            if (auto && plugins.busyCount(pluginId) > 0) {
                await shadow.dispose()
                await rm(target, { recursive: true, force: true }).catch(() => {})
                return { deferred: true }
            }

            // ③ 原子切主：注册表换实例 → 清单换目录 → 旧实例停用、旧目录删除
            const prev = plugins.promote(pluginId, shadow)
            await plugins.catalog.update((list) => {
                const i = list.plugins.findIndex((p) => p.id === pluginId)
                if (i >= 0) list.plugins[i] = updated
            })
            plugins.logger.info(`已更新插件 ${pluginId} → v${manifest.version}（目录 ${dir}）`)
            if (prev) {
                await prev.dispose().catch((err) => plugins.logger.warn(`旧实例停用失败：${pluginId}`, err))
            }
            // 旧目录删除不依赖旧实例存在：插件从未激活过（prev 为 null）也要清
            await rm(liveDir, { recursive: true, force: true }).catch((err) =>
                plugins.logger.warn(`旧插件目录删除失败：${liveDir}`, err))
            return { deferred: false, entry: updated }
        } finally {
            await rm(staging, { recursive: true, force: true }).catch(() => {})
        }
    })
}

/** __update(pluginId) -> leafy.Plugin.InstalledEntry：手动更新走同一条影子实例链路 */
handle('__update', async (pluginId) => {
    const r = await updatePlugin(String(pluginId))
    return success(r.entry)
})

let sweepRunning = false

/**
 * 自动更新扫描（D2/D3/D6）：只在拿到新鲜远端索引后跑（origin === 'remote'）。
 * 插件逐个串行处理，互斥由 withLock 保证；整个扫描重入安全（进行中直接跳过）。
 * 禁用的插件不打扰（用户关掉了它），手动更新仍然可用。
 */
export async function runAutoUpdateSweep(catalog) {
    if (!catalog || catalog.origin !== 'remote' || sweepRunning) return
    sweepRunning = true
    try {
        const { plugins: installed } = await plugins.catalog.load()
        for (const entry of installed) {
            if (entry.autoUpdate === false) continue
            if (entry.enabled === false) continue
            const latest = catalog.plugins.find((p) => p.id === entry.id)?.version
            if (!latest || compareVersions(latest, entry.version) <= 0) continue
            // D3：该版本激活失败过就不再自动重试，等出下个版本
            if (entry.lastFailedVersion === latest) continue
            try {
                const r = await updatePlugin(entry.id, { auto: true })
                if (r?.deferred) {
                    plugins.logger.info(`自动更新 ${entry.id} 推迟：用户正在使用，下轮索引刷新再试`)
                }
            } catch (err) {
                plugins.logger.warn(`自动更新 ${entry.id} 失败`, err)
            }
        }
    } finally {
        sweepRunning = false
    }
}

