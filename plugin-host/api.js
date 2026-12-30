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
import { fetchChangelog, localVersionPublishedAt } from './changelog.mjs'
import { fetchReadme } from './readme.mjs'
import { compareVersions } from './utils.mjs'
import { pushToHost } from './transport.mjs'
import { recordRoute, listRoutes } from './routeLog.mjs'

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

/** 快照里的能力索引：只列当前可服务的 (插件身份, 命令) */
function buildCapabilities(all) {
    return buildChains(all)
        .filter((chain) => chain.enable)
        .map((chain) => ({ pluginId: chain.receiverId, command: chain.command }))
}

/** 快照版本：进程启动时间打底，每次推送递增，渲染端据此失效缓存与重取详情 */
let snapshotRev = Date.now() * 1000

/**
 * 推一次全量同步数据：快照版本 / node 来源与版本 / 已安装插件摘要 / 可服务能力索引。
 * 启动就绪时推一次；任何清单或编排变更后再推一次。详情与命令链按需走 __pluginDetail。
 */
export async function pushSnapshot() {
    const all = await plugins.discover()
    return pushToHost('host:snapshot', {
        rev: ++snapshotRev,
        runtimeKind,
        nodeVersion: process.version,
        installed: all.map((p) => plugins.publicInfo(p)),
        capabilities: buildCapabilities(all),
    })
}

/** 推检查更新结果；主动 __checkUpdate 走请求-响应，不推送 */
export function pushUpdateCheck(result) {
    return pushToHost('host:updateCheck', result)
}

/** 会改已安装清单的命令；成功后统一推全量，渲染端不自行刷新 */
const SNAPSHOT_METHODS = new Set([
    '__install', '__update', '__uninstall',
    '__setEnable', '__setCommandEnable', '__setProviderEnable', '__setChainOrder', '__resetChainOrder',
    '__setAutoUpdate',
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
const QUALITY_ORDER = ['Standard', 'HQ', 'SQ', 'Hi-Res']
const qualityRank = (q) => QUALITY_ORDER.indexOf(q)

/** descriptor 是否处于启用态（被用户禁用才是 disabled；运行时 error 仍算启用，尝试会得到 error）。 */
const isPluginUsable = (p) => p.state !== 'disabled'

/** 某插件声明的命令（含被禁用的声明）；未声明返回 null。 */
const commandDeclOf = (p, command) => (p.commands ?? []).find((c) => c.command === command) ?? null

/** 某插件为 receiverId 的 command 声明的 provider（含被禁用的声明）。 */
const providerDeclsOf = (p, receiverId, command) =>
    (p.providers ?? []).filter((pr) => pr.toPluginId === receiverId && pr.command === command)

/**
 * 某插件身份能否处理某条契约命令（决定它是否进入 results 与有效能力）：
 *  - 插件被禁用 → 否；
 *  - 自身声明了该命令且启用 → 是；
 *  - 否则存在启用插件的启用 provider 为其提供该命令 → 是；
 *  - 其余情况（自身命令关闭且没有启用的增强）→ 否。
 * 自身项被禁用只让该项在链里记为 skipped，不否决其它启用的增强。
 */
function canServeCommand(all, receiver, command) {
    if (!isPluginUsable(receiver)) return false
    const decl = commandDeclOf(receiver, command)
    if (decl && decl.enable !== false) return true
    return all.some(
        (p) =>
            isPluginUsable(p) &&
            providerDeclsOf(p, receiver.id, command).some((pr) => pr.enable !== false),
    )
}

/**
 * 构建某插件身份的命令链计划（attempts 的全集）。
 * 顺序：priority 降序 → 同 priority 时 provider 先于 target → 同 kind 按 pluginId 升序。
 * provider 优先级来自用户在宿主侧的编排（providerPriorities，缺省 0）；target 固定 0 作锚点。
 */
function planAttempts(all, receiver, command) {
    const planned = []
    for (const q of all) {
        for (const pr of providerDeclsOf(q, receiver.id, command)) {
            planned.push({
                pluginId: q.id,
                kind: 'provider',
                priority: Number.isFinite(pr.priority) ? pr.priority : 0,
                descriptor: q,
                providerDecl: pr,
            })
        }
    }
    const decl = commandDeclOf(receiver, command)
    if (decl) {
        planned.push({
            pluginId: receiver.id,
            kind: 'target',
            priority: 0,
            descriptor: receiver,
            commandDecl: decl,
        })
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
    if (item.kind === 'target' && item.commandDecl?.enable === false) {
        return { ...base, status: 'skipped', detail: '自身命令已被禁用' }
    }
    return null
}

/** 某身份某命令的命令链快照 */
function chainInfoFor(all, receiver, command) {
    const own = commandDeclOf(receiver, command)
    const candidates = planAttempts(all, receiver, command).map((item) => ({
        pluginId: item.pluginId,
        kind: item.kind,
        title: item.kind === 'provider'
            ? (item.providerDecl?.title ?? command)
            : (item.commandDecl?.title ?? command),
        priority: item.priority,
        enable: item.kind === 'provider'
            ? item.providerDecl?.enable !== false
            : item.commandDecl?.enable !== false,
    }))
    let providerTitle
    if (!own) {
        for (const p of all) {
            const decl = providerDeclsOf(p, receiver.id, command)[0]
            if (decl?.title) {
                providerTitle = decl.title
                break
            }
        }
    }
    return {
        receiverId: receiver.id,
        command,
        title: own?.title ?? providerTitle ?? command,
        own: Boolean(own),
        enable: canServeCommand(all, receiver, command),
        candidates,
    }
}

/**
 * 全量命令链：每个插件身份的自身声明命令 ∪ 别人为其声明增强的命令。
 * 含被禁用项与暂无效的能力（enable:false），供插件详情继续编排/恢复；不含顺序之外的推断。
 */
function buildChains(all) {
    const out = []
    for (const receiver of all) {
        const commands = new Set()
        for (const c of receiver.commands ?? []) {
            if (typeof c.command === 'string' && c.command) commands.add(c.command)
        }
        for (const p of all) {
            for (const pr of p.providers ?? []) {
                if (pr.toPluginId === receiver.id && typeof pr.command === 'string' && pr.command) {
                    commands.add(pr.command)
                }
            }
        }
        for (const command of [...commands].sort((a, b) => a.localeCompare(b))) {
            out.push(chainInfoFor(all, receiver, command))
        }
    }
    return out.sort((a, b) => a.receiverId.localeCompare(b.receiverId) || a.command.localeCompare(b.command))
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

// ---------------------------------------------------------------- 路由记录

/** 路由记录 id：完成时刻（36 进制）+ 进程内序号，便于同毫秒内唯一并按 id 游标 */
let routeSeq = 0

/** 路由名称：优先目标身份的命令标题，其次任一插件对该命令的自身/增强声明标题，最后命令名 */
function routeTitleOf(all, command, receiverId) {
    const receiver = receiverId ? all.find((p) => p.id === receiverId) : null
    const own = receiver ? commandDeclOf(receiver, command) : null
    if (own?.title) return own.title
    if (receiverId) {
        for (const p of all) {
            const decl = providerDeclsOf(p, receiverId, command).find((pr) => pr.title)
            if (decl?.title) return decl.title
        }
    }
    for (const p of all) {
        const decl = commandDeclOf(p, command)
        if (decl?.title) return decl.title
        for (const pr of p.providers ?? []) {
            if (pr.command === command && pr.title) return pr.title
        }
    }
    return command
}

const ROUTE_STRING_LIMIT = 120

const clip = (value) => (value.length > ROUTE_STRING_LIMIT ? `${value.slice(0, ROUTE_STRING_LIMIT)}…` : value)

/**
 * 请求参数摘要：只留可识别、体积有界的字段（song 只取身份字段，歌单/榜单只取 id 与名字）。
 * 不存整首歌/整份 meta，避免单条路由记录被业务数据撑大。
 */
function summarizeRouteArgs(args) {
    if (!args || typeof args !== 'object') return undefined
    const out = {}
    for (const [key, value] of Object.entries(args)) {
        if (value === undefined || value === null) continue
        if (typeof value === 'string') out[key] = clip(value)
        else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value
        else if (typeof value === 'object') {
            const picked = {}
            for (const field of ['id', 'pluginId', 'pluginSongId', 'pluginPlaylistId', 'pluginTopListId', 'name', 'singer', 'album']) {
                const v = value[field]
                if (typeof v === 'string' && v) picked[field] = clip(v)
                else if (typeof v === 'number' && Number.isFinite(v)) picked[field] = v
            }
            if (Object.keys(picked).length > 0) out[key] = picked
        }
    }
    return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 路由结果摘要：每个命令自己定义，只有成功尝试才会调用。
 * 未列出的命令不记录 resultSummary（不做通用序列化兜底）。
 */
const ROUTE_RESULT_SUMMARIZERS = {
    search(value) {
        const items = Array.isArray(value) ? value : (Array.isArray(value?.items) ? value.items : null)
        if (!items) return undefined
        const summary = { count: items.length }
        if (typeof value?.total === 'number') summary.total = value.total
        if (typeof value?.isEnd === 'boolean') summary.isEnd = value.isEnd
        return summary
    },
    getSongLink(value) {
        if (!value || typeof value !== 'object') return undefined
        return {
            isTrial: Boolean(value.isTrial),
            ...(typeof value.quality === 'string' ? { quality: value.quality } : {}),
        }
    },
}

/** 调用命令自身的摘要函数；返回 undefined / 抛错 / 不可序列化都视为无摘要 */
function summarizeAttemptResult(command, value, args) {
    const summarize = ROUTE_RESULT_SUMMARIZERS[command]
    if (typeof summarize !== 'function') return undefined
    try {
        const summary = summarize(value, args)
        if (summary === undefined) return undefined
        return JSON.parse(JSON.stringify(summary))
    } catch (err) {
        plugins.logger.warn(`路由结果摘要生成失败：${command}`, err)
        return undefined
    }
}

/** 把一次调用的 results 转成可落盘的路由记录：剥掉原始 result，只留命令自身给出的摘要 */
function buildRouteRecord({
    command,
    title,
    aggregate: isAggregate,
    args,
    requestArgs,
    startedAt,
    chains = [],
    error,
    receiverId,
}) {
    const at = Date.now()
    const request = summarizeRouteArgs(requestArgs ?? args)
    return {
        id: `${at.toString(36)}-${(routeSeq++).toString(36)}`,
        at,
        command,
        ...(title ? { title } : {}),
        aggregate: isAggregate,
        durationMs: Math.max(0, at - startedAt),
        // 指名命令记录请求目标身份；即使没有任何链路（请求级失败）也能知道问的是谁
        ...(receiverId !== undefined ? { receiverId } : {}),
        // 请求级失败（无可用插件 / 可服务身份为空）：没有链路，只留失败原因
        ...(error !== undefined ? { error } : {}),
        ...(request ? { request } : {}),
        chains: chains.map(({ result, durationMs }) => {
            const attempts = result.trace.attempts.map((attempt) => {
                const item = {
                    pluginId: attempt.pluginId,
                    kind: attempt.kind,
                    priority: attempt.priority,
                    status: attempt.status,
                }
                if (attempt.detail !== undefined) item.detail = attempt.detail
                if (attempt.error !== undefined) item.error = attempt.error
                if (attempt.durationMs !== undefined) item.durationMs = attempt.durationMs
                if (attempt.status === 'success') {
                    const summary = summarizeAttemptResult(command, attempt.result, args)
                    if (summary !== undefined) item.resultSummary = summary
                }
                return item
            })
            const chain = {
                receiverId: result.pluginId,
                success: result.success,
                durationMs: Math.max(0, durationMs),
                picked: result.trace.picked,
                attempts,
            }
            if (result.error !== undefined) chain.error = result.error
            return chain
        }),
    }
}

/** 路由完成后记录；写日志失败不影响本次命令响应 */
async function persistRoute(params) {
    try {
        await recordRoute(buildRouteRecord(params))
    } catch (err) {
        plugins.logger.warn(`记录路由日志失败：${params.command}`, err)
    }
}

/**
 * 聚合：对每个可服务的插件身份各跑一条链，完成后记一条聚合路由。
 * 请求级失败（无可用插件 / 没有能处理此命令的身份）同样记一条无链路的失败路由。
 * 返回 { failure } 或 { results }（results 顺序按 pluginId 升序，discover 已排序）。
 */
async function aggregate(scope, command, args) {
    const startedAt = Date.now()
    const all = await plugins.discover()
    const title = routeTitleOf(all, command, typeof scope === 'string' && scope !== 'all' ? scope : undefined)
    const fail = async (error) => {
        await persistRoute({
            command,
            title,
            aggregate: true,
            args,
            requestArgs: { ...args, scope },
            startedAt,
            chains: [],
            error,
        })
        return { failure: error }
    }
    if (!hasUsablePlugin(all)) return fail('没有可用插件')
    const receivers = selectReceivers(all, command, scope)
    if (receivers.length === 0) return fail('没有能处理此命令的插件')
    const chains = await Promise.all(
        receivers.map(async (receiver) => {
            const started = Date.now()
            const result = await runChain(all, receiver, command, args)
            return { result, durationMs: Date.now() - started }
        }),
    )
    const resolvedTitle = routeTitleOf(all, command, chains[0]?.result?.pluginId)
    await persistRoute({
        command,
        title: resolvedTitle,
        aggregate: true,
        args,
        requestArgs: { ...args, scope },
        startedAt,
        chains,
    })
    return { results: chains.map((item) => item.result) }
}

/** 指名命令：只对指定插件身份跑一条链（policy 缺省为首个 success 即短路），完成后记一条路由。 */
async function resolveChain(pluginId, command, args, policy) {
    const startedAt = Date.now()
    const all = await plugins.discover()
    const title = routeTitleOf(all, command, pluginId)
    const fail = async (error) => {
        await persistRoute({
            command,
            title,
            aggregate: false,
            args,
            startedAt,
            receiverId: pluginId,
            chains: [],
            error,
        })
        return { failure: error }
    }
    if (!hasUsablePlugin(all)) return fail('没有可用插件')
    const receiver = all.find((p) => p.id === pluginId)
    if (!receiver || !canServeCommand(all, receiver, command)) {
        return fail('没有能处理此命令的插件')
    }
    const started = Date.now()
    const result = await runChain(all, receiver, command, args, policy)
    await persistRoute({
        command,
        title,
        aggregate: false,
        args,
        startedAt,
        receiverId: pluginId,
        chains: [{ result, durationMs: Date.now() - started }],
    })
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

/** 链顺序换算成显式优先级的步长：相邻候选差 10，方便以后手工插值 */
const CHAIN_PRIORITY_STEP = 10

/**
 * __setChainOrder(receiverPluginId, command, order) -> true
 * order 为该链全部候选的排列：provider 写插件 id，自身写 null。
 * 自身固定 0 锚点：排在自身前的 provider 取正优先级（越靠前越大），之后的取负优先级；
 * 没有自身项的链（provider-only）全部取正值。写进各 provider 插件条目的 providerPriorities。
 */
register('__setChainOrder', async (receiverPluginId = '', command = '', order = []) => {
    const receiverId = String(receiverPluginId ?? '')
    const cmd = String(command ?? '')
    if (!receiverId || !cmd) return error('缺少插件或命令标识')
    if (!Array.isArray(order)) return error('order 必须是数组')
    const all = await plugins.discover()
    const receiver = all.find((p) => p.id === receiverId)
    if (!receiver) return error(`插件 ${receiverId} 不存在`)
    const own = commandDeclOf(receiver, cmd)
    const declaredProviders = all
        .filter((p) => providerDeclsOf(p, receiverId, cmd).length > 0)
        .map((p) => p.id)
        .sort((a, b) => a.localeCompare(b))
    if (!own && declaredProviders.length === 0) {
        return error(`插件 ${receiverId} 没有 ${cmd} 的命令链`)
    }

    const normalized = []
    let anchor = -1
    for (const item of order) {
        if (item === null) {
            if (anchor !== -1) return error('order 中自身（null）只能出现一次')
            anchor = normalized.length
            normalized.push(null)
            continue
        }
        if (typeof item !== 'string' || !item) return error('order 的候选项必须是插件 id 或 null')
        if (normalized.includes(item)) return error(`order 中插件重复：${item}`)
        normalized.push(item)
    }
    if (own && anchor === -1) return error('order 缺少自身项（null）')
    if (!own && anchor !== -1) return error('该命令没有自身项，order 不应包含 null')
    const wanted = normalized.filter((item) => item !== null).sort((a, b) => a.localeCompare(b))
    if (
        wanted.length !== declaredProviders.length ||
        declaredProviders.some((id, index) => id !== wanted[index])
    ) {
        return error('order 必须恰好包含该链的全部增强提供者')
    }

    const priorities = new Map()
    const total = normalized.length
    normalized.forEach((providerId, index) => {
        if (providerId === null) return
        if (anchor === -1) {
            priorities.set(providerId, (total - index) * CHAIN_PRIORITY_STEP)
        } else if (index < anchor) {
            priorities.set(providerId, (anchor - index) * CHAIN_PRIORITY_STEP)
        } else {
            priorities.set(providerId, -(index - anchor) * CHAIN_PRIORITY_STEP)
        }
    })

    await plugins.catalog.update((catalog) => {
        for (const entry of catalog.plugins) {
            const priority = priorities.get(entry.id)
            if (priority === undefined) continue
            if (
                !entry.providerPriorities ||
                typeof entry.providerPriorities !== 'object' ||
                Array.isArray(entry.providerPriorities)
            ) {
                entry.providerPriorities = {}
            }
            entry.providerPriorities[providerKey(entry.id, receiverId, cmd)] = priority
        }
    })
    return success(true)
})

/** __resetChainOrder(receiverPluginId, command) -> true：清掉该链的优先级覆写，回到默认顺序 */
register('__resetChainOrder', async (receiverPluginId = '', command = '') => {
    const receiverId = String(receiverPluginId ?? '')
    const cmd = String(command ?? '')
    if (!receiverId || !cmd) return error('缺少插件或命令标识')
    await plugins.catalog.update((catalog) => {
        for (const entry of catalog.plugins) {
            if (
                !entry.providerPriorities ||
                typeof entry.providerPriorities !== 'object' ||
                Array.isArray(entry.providerPriorities)
            ) continue
            delete entry.providerPriorities[providerKey(entry.id, receiverId, cmd)]
        }
    })
    return success(true)
})

/**
 * __routes(day?, before?, limit?, offset?) -> RouteListResult
 * 只返回已完成的 route 记录（没有在途记录）；day 缺省最新一天。
 * 分页两种方式：offset（第 offset 条起）或 before（已取到的最旧一条 id 之后）。
 */
register('__routes', async (day = '', before = '', limit = 100, offset = 0) => success(
    await listRoutes({ day, before, limit, offset }),
))

/**
 * __pluginDetail(pluginId) -> PluginDetailResult
 * 插件详情展示字段与该插件相关的命令链（它作为 receiver 的链 + 它作为 provider 涉及的链）。
 * 按需读取，不进 host:snapshot。
 */
register('__pluginDetail', async (pluginId = '') => {
    const id = String(pluginId ?? '').trim()
    if (!id) return error('缺少插件标识')
    const all = await plugins.discover()
    const target = all.find((p) => p.id === id)
    if (!target) return error(`插件 ${id} 未安装`)
    const icon = target.icon ?? cachedCatalog().find((c) => c.id === id)?.icon ?? null
    const versionPublishedAt = target.versionPublishedAt
        ?? await localVersionPublishedAt(target.dirPath, target.version)
    const chains = buildChains(all).filter((chain) =>
        chain.receiverId === id ||
        chain.candidates.some((c) => c.kind === 'provider' && c.pluginId === id),
    )
    return success({
        id,
        info: {
            description: target.description ?? '',
            author: target.author,
            home_url: target.home_url ?? '',
            icon,
            autoUpdate: target.autoUpdate !== false,
            versionPublishedAt: versionPublishedAt ?? null,
        },
        chains,
    })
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
                if (
                    p.providerPriorities &&
                    typeof p.providerPriorities === 'object' &&
                    !Array.isArray(p.providerPriorities)
                ) {
                    for (const key of Object.keys(p.providerPriorities)) {
                        if (key.split(':').includes(pluginId)) delete p.providerPriorities[key]
                    }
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
            const versionPublishedAt = await localVersionPublishedAt(target, manifest.version)
            const installed = {
                id: manifest.id,
                name: manifest.name,
                alias: manifest.alias,
                description: manifest.description,
                version: manifest.version,
                author: manifest.author,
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
                versionPublishedAt,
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

/**
 * 文档来源解析：显式 homeUrl 优先（发现页读未安装插件）；否则按 pluginId 查已安装清单。
 */
async function resolveDocSource(pluginId = '', homeUrl = '') {
    const explicit = String(homeUrl ?? '').trim()
    const id = String(pluginId ?? '').trim()
    if (explicit) return { id, homeUrl: explicit }
    if (!id) throw new PluginError(ErrorCode.InvalidArg, '缺少 pluginId')
    const entry = await plugins.catalog.find(id)
    if (!entry) throw new PluginError(ErrorCode.NoPlugin, `插件 ${id} 未安装`)
    return { id, homeUrl: entry.home_url }
}

/** __changelog(pluginId, homeUrl?) -> ChangelogResult：读 <home_url>/CHANGELOG.md 并解析成版本块。 */
register('__changelog', async (pluginId = '', homeUrl = '') => {
    const source = await resolveDocSource(pluginId, homeUrl)
    const r = await fetchChangelog(source.homeUrl)
    return success({ id: source.id, ...r })
})

/** __readme(pluginId, homeUrl?) -> ReadmeResult：读 <home_url>/README.md 原文。 */
register('__readme', async (pluginId = '', homeUrl = '') => {
    const source = await resolveDocSource(pluginId, homeUrl)
    const r = await fetchReadme(source.homeUrl)
    return success({ id: source.id, ...r })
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
            const versionPublishedAt = await localVersionPublishedAt(target, manifest.version)
            const updated = {
                ...current,
                name: manifest.name,
                alias: manifest.alias,
                description: manifest.description,
                version: manifest.version,
                author: manifest.author ?? current.author,
                dir,
                main: manifest.main,
                icon: localIcon ?? current.icon ?? null,
                commands: manifest.commands,
                providers: manifest.providers,
                page: manifest.page,
                home_url: entry.home_url,
                download_url: entry.download_url,
                installedAt: current.installedAt ?? new Date().toISOString(),
                versionPublishedAt,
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
