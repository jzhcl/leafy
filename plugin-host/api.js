/**
 * 插件进程对外 API。
 *
 * 契约：
 *  - 内置命令一律 `__` 前缀；反向推送一律 `host:` 前缀。
 *  - 请求体是对象，键名 = handler 形参名，默认值在形参上声明；`config` 形参取信封顶层。
 *  - 内置命令响应 { code: 200, msg, data } / { code: 400, msg }；
 *    契约命令响应 { code: 200, msg, results } / { code: 400, msg, results: [] }。
 *  - 清单变更类命令经 register 包装，成功后自动推一次 host:snapshot 全量数据。
 *
 * 类型：对外响应形状统一定义在 plugin-host/types/index.d.ts 的 leafy.Plugin 命名空间；
 * 本文件不重复字段定义。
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

/** 统一响应形状；data 为 undefined 时不带该字段。内置命令沿用此形状。 */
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

/**
 * 契约命令成功信封：{ code: 200, msg, results }。
 * 与内置命令的 data 不同，结果始终是「每个可服务插件身份一项」的数组。
 */
export function commandSuccess(results, msg = 'Success') {
    return { code: 200, msg, results }
}

/** 契约命令请求级失败信封：{ code: 400, msg, results: [] }。 */
export function commandError(msg) {
    return { code: 400, msg, results: [] }
}

/** 业务异常 → 结构化失败；由组合根注入 server，供 404 与 handler 抛错共用。 */
export function errorResponse(err) {
    return commandError(asPluginError(err).message)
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

/** 宿主音质档位从低到高（getSongLink 完整链接仲裁用）。 */
const QUALITY_ORDER = ['Standard', 'HQ', 'SQ', 'Hi-Res', 'Master']
const qualityRank = (q) => QUALITY_ORDER.indexOf(q)

/** descriptor 是否处于启用态（被用户禁用才是 disabled；运行时 error 仍算启用，尝试会得到 error）。 */
const isPluginUsable = (p) => p.state !== 'disabled'

/** 某插件声明的命令（含被禁用的声明）；未声明返回 null。 */
const commandDeclOf = (p, command) => (p.commands ?? []).find((c) => c.command === command) ?? null

/** 某插件为 receiverId 的 command 声明的 provider（含被禁用的声明）。 */
const providerDeclsOf = (p, receiverId, command) =>
    (p.providers ?? []).filter((pr) => pr.toPluginId === receiverId && pr.command === command)

/**
 * 某插件身份能否处理某条契约命令（决定它是否进入 results）：
 *  - 插件被禁用 → 否；
 *  - 插件声明了该命令但该命令被禁用 → 否（任何增强也不能绕过）；
 *  - 插件未声明该命令、但有启用插件的启用 provider 为其提供该命令 → 是（算它的能力）；
 *  - 否则看插件自己是否声明并启用了该命令。
 */
function canServeCommand(all, receiver, command) {
    if (!isPluginUsable(receiver)) return false
    const decl = commandDeclOf(receiver, command)
    if (decl && decl.enable === false) return false
    if (decl) return true
    return all.some(
        (p) =>
            isPluginUsable(p) &&
            providerDeclsOf(p, receiver.id, command).some((pr) => pr.enable !== false),
    )
}

/**
 * 构建某插件身份的命令链计划（attempts 的全集）。
 * 顺序：priority 降序 → 同 priority 时 provider 先于 target → 同 kind 按 pluginId 升序。
 * 当前声明里的 provider / target 优先级均为 0；字段预留给以后自定义执行顺序。
 */
function planAttempts(all, receiver, command) {
    const planned = []
    for (const q of all) {
        for (const pr of providerDeclsOf(q, receiver.id, command)) {
            planned.push({
                pluginId: q.id,
                kind: 'provider',
                priority: 0,
                descriptor: q,
                providerDecl: pr,
            })
        }
    }
    if (commandDeclOf(receiver, command)) {
        planned.push({ pluginId: receiver.id, kind: 'target', priority: 0, descriptor: receiver })
    }
    const kindOrder = (a) => (a.kind === 'provider' ? 0 : 1)
    planned.sort(
        (a, b) =>
            b.priority - a.priority ||
            kindOrder(a) - kindOrder(b) ||
            a.pluginId.localeCompare(b.pluginId),
    )
    return planned
}

/** 执行前即可确定不参与的企图 → skipped；null 表示需要实际尝试。 */
function preSkippedAttempt(item) {
    const base = { pluginId: item.pluginId, kind: item.kind, priority: item.priority }
    if (item.kind === 'provider') {
        if (item.descriptor.state === 'disabled') {
            return { ...base, status: 'skipped', detail: '提供者插件已被禁用' }
        }
        if (item.providerDecl?.enable === false) {
            return { ...base, status: 'skipped', detail: '该增强已被禁用' }
        }
    }
    return null
}

/** 任意抛出物 → CommandError（保留可选 code 标注，message 清理并截断）。 */
function toCommandError(err) {
    let raw = ''
    try {
        raw = String(err?.message ?? err ?? '')
    } catch {
        raw = ''
    }
    const message = raw.replace(/\s+/g, ' ').trim().slice(0, 500) || '未知错误'
    const code = typeof err?.code === 'string' && err.code ? err.code : undefined
    return code ? { code, message } : { message }
}

/** 调用层 PluginError（超时 / 激活失败等）→ CommandError。 */
function invocationError(err) {
    const code = err instanceof PluginError && err.code === ErrorCode.Timeout ? 'timeout' : 'internal'
    const message = String(err?.message ?? err).replace(/\s+/g, ' ').trim().slice(0, 500) || '调用失败'
    return { code, message }
}

/**
 * 执行一次实际企图。
 * 正常返回 = success；handler throw = failure（保留错误 code 标注）；调用层错误 = error。
 */
async function executeAttempt(receiver, command, args, item) {
    const skipped = preSkippedAttempt(item)
    if (skipped) return skipped

    const base = { pluginId: item.pluginId, kind: item.kind, priority: item.priority }
    const started = Date.now()
    const elapsed = () => Date.now() - started
    try {
        if (item.kind === 'provider') {
            const instance = await plugins.instanceFor(item.descriptor)
            await instance.activate()
            const registered = instance.providers.find(
                (p) => p.targetPluginId === receiver.id && p.command === command,
            )
            if (!registered) {
                const message = `插件 ${item.pluginId} 未注册 ${receiver.id}:${command} 的增强`
                return { ...base, status: 'error', error: { code: 'internal', message }, durationMs: elapsed() }
            }
            const result = await withTimeout(
                Promise.resolve().then(() => registered.handler(args)),
                PROVIDER_TIMEOUT,
                `${item.pluginId}:${command}`,
            )
            return { ...base, status: 'success', durationMs: elapsed(), result }
        }

        const instance = await plugins.instanceFor(item.descriptor)
        const result = await instance.invoke(command, args)
        return { ...base, status: 'success', durationMs: elapsed(), result }
    } catch (err) {
        const isInvocation = err instanceof PluginError
        const error = isInvocation ? invocationError(err) : toCommandError(err)
        if (isInvocation) plugins.logger.warn(`插件 ${item.pluginId} 调用 ${command} 出错`, err)
        return {
            ...base,
            status: isInvocation ? 'error' : 'failure',
            error,
            durationMs: elapsed(),
        }
    }
}

/** 短路后未执行项：可提前确定不可用的仍记 skipped，其余记 not-attempted。 */
function unreachedAttempt(item) {
    const skipped = preSkippedAttempt(item)
    if (skipped) return skipped
    return {
        pluginId: item.pluginId,
        kind: item.kind,
        priority: item.priority,
        status: 'not-attempted',
        detail: '前序已短路',
    }
}

/** 组装单个插件身份的最终结果。 */
function buildCommandResult(pluginId, attempts, picked) {
    const result = { pluginId, success: picked !== null }
    if (picked !== null) {
        result.value = attempts[picked].result
    } else {
        // 失败依据：按计划顺序最后一个被实际执行且未成功的 attempt
        let basis = null
        for (const a of attempts) {
            if (a && (a.status === 'failure' || a.status === 'error')) basis = a
        }
        if (basis?.error) {
            result.error = { ...basis.error }
        } else {
            const message = `${pluginId} 未返回可用结果`
            result.error = { message }
        }
    }
    result.trace = { attempts, picked }
    return result
}

/**
 * 链决策器接口（runChain 的外部决策逻辑）：
 *
 *  - init(): 为该条链创建独立的决策状态（runChain 不解读其内容）；
 *  - onSuccess(state, { index, attempt }): 每次出现 status:'success' 的尝试后调用；
 *    可更新 state；返回 { stop: true } 表示立即短路（后续计划项记为 unreached）；
 *  - pick(state): 全部计划项走完（或短路后）时返回最终采纳的 attempts 下标；
 *    返回 null 表示无可用结果。runChain 会校验下标必须指向 success，非法值按 null 处理。
 *
 * 默认策略：首个 success 即采纳并短路。
 */
const FIRST_SUCCESS_POLICY = {
    init: () => ({ picked: null }),
    onSuccess(state, { index }) {
        state.picked = index
        return { stop: true }
    },
    pick: (state) => state.picked,
}

/**
 * getSongLink 的选档决策器：
 *  - 完整 > 试听；完整之间档位越高越好（同档保留先到）；试听之间保留先到；
 *  - 遇到「完整 && 档位 >= 请求档位」立即短路；
 *  - 未短路时采纳保留的 best。
 */
function createSongLinkPolicy(requestedQuality) {
    return {
        init: () => ({ best: null }),
        onSuccess(state, { index, attempt }) {
            const value = attempt.result
            if (!value || typeof value !== 'object') return {}
            const isTrial = Boolean(value.isTrial)
            const quality = value.quality
            const current = { index, quality, isTrial }
            const { best } = state
            const better =
                !best ||
                (best.isTrial && !isTrial) ||
                (!best.isTrial && !isTrial && qualityRank(quality) > qualityRank(best.quality))
            if (better) state.best = current
            if (!isTrial && qualityRank(quality) >= qualityRank(requestedQuality)) {
                state.best = current
                return { stop: true }
            }
            return {}
        },
        pick: (state) => state.best?.index ?? null,
    }
}

/**
 * 执行某插件身份的一条命令链。
 * 只负责：按计划顺序执行 attempts、收集结果、短路后补齐 unreached、组装 CommandResult。
 * 「成功尝试如何比较、何时短路、最终采纳哪一项」全部交给外部传入的 policy。
 */
async function runChain(all, receiver, command, args, policy = FIRST_SUCCESS_POLICY) {
    const plan = planAttempts(all, receiver, command)
    const attempts = new Array(plan.length).fill(null)
    const state = policy.init()

    for (let i = 0; i < plan.length; i++) {
        const attempt = await executeAttempt(receiver, command, args, plan[i])
        attempts[i] = attempt
        if (attempt.status !== 'success') continue
        const decision = policy.onSuccess(state, { index: i, attempt }) ?? {}
        if (decision.stop) {
            for (let j = i + 1; j < plan.length; j++) attempts[j] = unreachedAttempt(plan[j])
            break
        }
    }

    const candidate = policy.pick(state)
    const picked = Number.isInteger(candidate) && attempts[candidate]?.status === 'success'
        ? candidate
        : null
    return buildCommandResult(receiver.id, attempts, picked)
}

/** 是否有可用插件（零安装或全部被禁用 → 无）。 */
function hasUsablePlugin(all) {
    return all.some((p) => p.state !== 'disabled')
}

/** 聚合命令的接收者：所有可服务该命令的插件身份，可被 scope 限定单个 pluginId。 */
function selectReceivers(all, command, scope) {
    const eligible = all.filter((p) => canServeCommand(all, p, command))
    if (scope === undefined || scope === null || scope === 'all') return eligible
    return eligible.filter((p) => p.id === scope)
}

/**
 * 聚合：对每个可服务的插件身份各跑一条链。
 * 返回 { failure } 或 { results }（results 顺序按 pluginId 升序，discover 已排序）。
 */
async function aggregate(scope, command, args) {
    const all = await plugins.discover()
    if (!hasUsablePlugin(all)) return { failure: '没有可用插件' }
    const receivers = selectReceivers(all, command, scope)
    if (receivers.length === 0) return { failure: '没有能处理此命令的插件' }
    const results = await Promise.all(
        receivers.map((receiver) => runChain(all, receiver, command, args)),
    )
    return { results }
}

/** 指名命令：只对指定插件身份跑一条链（policy 缺省为首个 success 即短路）。 */
async function resolveChain(pluginId, command, args, policy) {
    const all = await plugins.discover()
    if (!hasUsablePlugin(all)) return { failure: '没有可用插件' }
    const receiver = all.find((p) => p.id === pluginId)
    if (!receiver || !canServeCommand(all, receiver, command)) {
        return { failure: '没有能处理此命令的插件' }
    }
    const result = await runChain(all, receiver, command, args, policy)
    return { results: [result] }
}

/** 聚合/指名结果的统一出口：failure → 400 信封，否则 200 + results。 */
function commandReply(outcome) {
    return outcome.failure ? commandError(outcome.failure) : commandSuccess(outcome.results)
}

// ---------------------------------------------------------------- 业务命令

const SEARCH_TYPES = new Set(['song'])
const MAX_PAGE_SIZE = 100
/** 推荐内容区默认每页条数：歌曲区 8（4 行 × 2 列），卡片区 6（单行 6 张） */
const RECOMMEND_SONG_PAGE_SIZE = 8
const RECOMMEND_CARD_PAGE_SIZE = 6
/** 评论默认每页条数 */
const COMMENT_PAGE_SIZE = 20
/** 评论回复默认每页条数（楼层展开一次 10 条） */
const COMMENT_REPLY_PAGE_SIZE = 10

/** 契约命令分页参数归一化：page >= 1，pageSize 取 [1, MAX_PAGE_SIZE]，缺省/非法回落默认值 */
function normalizePaging(page, pageSize, defaultSize) {
    const safePage = Math.max(1, Math.floor(Number(page) || 1))
    const safeSize = Math.min(Math.max(1, Math.floor(Number(pageSize) || defaultSize)), MAX_PAGE_SIZE)
    return { page: safePage, pageSize: safeSize }
}

register('search', async (keyword = '', type = 'song', scope = 'all', page = 1, pageSize = 20) => {
    if (!SEARCH_TYPES.has(type)) return commandError(`暂不支持的搜索类型：${type}`)
    const size = Math.min(Math.max(1, Number(pageSize) || 20), MAX_PAGE_SIZE)
    return commandReply(
        await aggregate(scope, 'search', { keyword, type, page, pageSize: size }),
    )
})

register('searchSuggest', async (keyword = '', scope = 'all') =>
    commandReply(await aggregate(scope, 'searchSuggest', { keyword })))

register('hotSearch', async (scope = 'all') =>
    commandReply(await aggregate(scope, 'hotSearch', {})))

register('getSongLink', async (song = {}, quality = 'Standard') => {
    if (!song || typeof song !== 'object' || typeof song.pluginId !== 'string' || !song.pluginId) {
        return commandError('缺少歌曲信息或 pluginId')
    }
    if (!QUALITY_ORDER.includes(quality)) return commandError(`不支持的音质档位：${quality}`)
    return commandReply(
        await resolveChain(
            song.pluginId,
            'getSongLink',
            { song, quality },
            createSongLinkPolicy(quality),
        ),
    )
})

register('getSongLyric', async (song = {}) => {
    if (!song || typeof song !== 'object' || typeof song.pluginId !== 'string' || !song.pluginId) {
        return commandError('缺少歌曲信息或 pluginId')
    }
    return commandReply(
        await resolveChain(song.pluginId, 'getSongLyric', { song }),
    )
})

register('getSongCommentCount', async (song = {}) => {
    if (!song || typeof song !== 'object' || typeof song.pluginId !== 'string' || !song.pluginId) {
        return commandError('缺少歌曲信息或 pluginId')
    }
    return commandReply(
        await resolveChain(song.pluginId, 'getSongCommentCount', { song }),
    )
})

/**
 * 评论列表类指名命令（全部评论 / 精彩评论 / 近期热评）：同一套入参 `{ song, page, pageSize }`
 * 与分页归一化，只有命令名（以及由插件决定的数据源）不同。
 */
const registerSongCommentList = (command) =>
    register(command, async (song = {}, page = 1, pageSize = COMMENT_PAGE_SIZE) => {
        if (!song || typeof song !== 'object' || typeof song.pluginId !== 'string' || !song.pluginId) {
            return commandError('缺少歌曲信息或 pluginId')
        }
        const paging = normalizePaging(page, pageSize, COMMENT_PAGE_SIZE)
        return commandReply(
            await resolveChain(song.pluginId, command, { song, ...paging }),
        )
    })

registerSongCommentList('getSongComments')
registerSongCommentList('getSongHotComments')
registerSongCommentList('getSongRecentHotComments')

register('getSongCommentReplies', async (song = {}, commentId = '', page = 1, pageSize = COMMENT_REPLY_PAGE_SIZE) => {
    if (!song || typeof song !== 'object' || typeof song.pluginId !== 'string' || !song.pluginId) {
        return commandError('缺少歌曲信息或 pluginId')
    }
    if (typeof commentId !== 'string' || !commentId.trim()) {
        return commandError('缺少评论 ID（commentId）')
    }
    const paging = normalizePaging(page, pageSize, COMMENT_REPLY_PAGE_SIZE)
    return commandReply(
        await resolveChain(song.pluginId, 'getSongCommentReplies', {
            song,
            commentId: commentId.trim(),
            ...paging,
        }),
    )
})

// ---------------------------------------------------------------- 推荐命令

register('getRecommendDaily', async (scope = 'all', page = 1, pageSize = RECOMMEND_SONG_PAGE_SIZE) =>
    commandReply(
        await aggregate(
            scope,
            'getRecommendDaily',
            normalizePaging(page, pageSize, RECOMMEND_SONG_PAGE_SIZE),
        ),
    ))

register('getRecommendPlaylists', async (scope = 'all', page = 1, pageSize = RECOMMEND_CARD_PAGE_SIZE) =>
    commandReply(
        await aggregate(
            scope,
            'getRecommendPlaylists',
            normalizePaging(page, pageSize, RECOMMEND_CARD_PAGE_SIZE),
        ),
    ))

register('getRecommendPlaylistDetail', async (pluginId = '', playlist = null) => {
    if (typeof pluginId !== 'string' || !pluginId.trim()) return commandError('缺少插件标识')
    if (
        !playlist || typeof playlist !== 'object' || Array.isArray(playlist) ||
        typeof playlist.pluginPlaylistId !== 'string' || !playlist.pluginPlaylistId.trim()
    ) {
        return commandError('缺少推荐歌单摘要或 pluginPlaylistId')
    }
    return commandReply(
        await resolveChain(pluginId.trim(), 'getRecommendPlaylistDetail', { playlist }),
    )
})

register('getRecommendNewSongs', async (scope = 'all', page = 1, pageSize = RECOMMEND_SONG_PAGE_SIZE) =>
    commandReply(
        await aggregate(
            scope,
            'getRecommendNewSongs',
            normalizePaging(page, pageSize, RECOMMEND_SONG_PAGE_SIZE),
        ),
    ))

register('getTopLists', async (scope = 'all', page = 1, pageSize = RECOMMEND_CARD_PAGE_SIZE) =>
    commandReply(
        await aggregate(
            scope,
            'getTopLists',
            normalizePaging(page, pageSize, RECOMMEND_CARD_PAGE_SIZE),
        ),
    ))

register('getTopListDetail', async (pluginId = '', topList = null) => {
    if (typeof pluginId !== 'string' || !pluginId.trim()) return commandError('缺少插件标识')
    if (
        !topList || typeof topList !== 'object' || Array.isArray(topList) ||
        typeof topList.pluginTopListId !== 'string' || !topList.pluginTopListId.trim()
    ) {
        return commandError('缺少榜单摘要或 pluginTopListId')
    }
    return commandReply(
        await resolveChain(pluginId.trim(), 'getTopListDetail', { topList }),
    )
})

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
 * 更新一个插件（影子实例）：下载到新目录 → 影子实例激活验证 → 原子切主 → 清旧目录。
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
