import { LRUCache } from 'lru-cache'
import { pluginClient } from '@renderer/lib/plugin-client'
import { usePluginStore } from '@renderer/store/pluginStore'

/**
 * 推荐页数据服务：聚合契约命令（宿主返回 results[]）与详情指名命令的渲染端适配层。
 *
 * 聚合命令（getRecommendDaily / getRecommendPlaylists / getRecommendNewSongs / getTopLists）：
 *  - 宿主按每个可服务插件身份各返回一个 CommandResult；这里归一化成 RecommendSource[]。
 *  - 请求级失败（没有可用插件 / 没有能处理此命令的插件）用 unsupported 标记 → 内容区隐藏；
 *  - 其他异常（插件进程启动失败等）进 requestError → 内容区错误态 + 重试。
 *
 * 歌曲类命令（与详情命令的 songs）在这里统一回填 pluginId：插件契约不写 pluginId，
 * 由宿主聚合层注入；推荐命令走 Host 原样返回，渲染端在入口处补齐，保证后续入库 / 队列身份完整。
 */

export type RecommendCommand =
    | 'getRecommendDaily'
    | 'getRecommendPlaylists'
    | 'getRecommendNewSongs'
    | 'getTopLists'

export type RecommendSectionKey = 'daily' | 'playlists' | 'newsongs' | 'toplists'

export interface RecommendSectionDef {
    /** 内容区键：同时也是设置里记住来源选择用的命令名 */
    key: RecommendSectionKey
    /** 内容区标题（页面上直接显示，不做页面级页头） */
    title: string
    /** 聚合契约命令 */
    command: RecommendCommand
    /** 数据形态：决定卡片网格 / 双列歌曲网格的渲染方式 */
    kind: 'songs' | 'playlists' | 'toplists'
    /** 每页条数（宿主按该值传给插件；歌曲区 8，卡片区 6） */
    pageSize: number
}

/** 推荐页内容区固定顺序：推荐歌单 → 每日推荐 → 排行榜 → 新歌推荐 */
export const RECOMMEND_SECTIONS: readonly RecommendSectionDef[] = [
    { key: 'playlists', title: '推荐歌单', command: 'getRecommendPlaylists', kind: 'playlists', pageSize: 6 },
    { key: 'daily', title: '每日推荐', command: 'getRecommendDaily', kind: 'songs', pageSize: 8 },
    { key: 'toplists', title: '排行榜', command: 'getTopLists', kind: 'toplists', pageSize: 6 },
    { key: 'newsongs', title: '新歌推荐', command: 'getRecommendNewSongs', kind: 'songs', pageSize: 8 },
]

/** 单个插件身份对某条聚合命令的最终结果（归一化后） */
export interface RecommendSource<T> {
    pluginId: string
    pluginName: string
    success: boolean
    items: T[]
    isEnd: boolean
    /** 仅 success:false 时给出：插件失败原因（来自 CommandError.message） */
    error?: string
}

/** 一次聚合分页请求的归一化结果 */
export interface RecommendPageResult<T> {
    /** 本请求涉及的插件身份（scope='all' 时即全部可服务插件，含失败项） */
    sources: RecommendSource<T>[]
    /** true = 没有插件能处理该命令（内容区应整块隐藏） */
    unsupported: boolean
    /** 请求级错误（不是「没有插件」）：内容区显示错误 + 重试 */
    requestError?: string
}

/** 详情请求结果（指名命令只会有一个插件结果） */
export interface RecommendDetailResult<T> {
    success: boolean
    value?: T
    error?: string
}

export interface RecommendPageOptions {
    page: number
    pageSize: number
    scope?: 'all' | string
    appendOwner?: boolean
}

/** 宿主结果缓存：5 分钟、最多 80 条（页结果 + 详情共用） */
const CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_MAX = 80
const cache = new LRUCache<string, object>({ max: CACHE_MAX })
const inflight = new Map<string, Promise<object>>()

/** 已安装插件 / 启停 / 命令与增强开关、链顺序的指纹：变了就说明旧推荐结果可能来自已失效的插件配置 */
function pluginEpoch(): string {
    const { installed, chains } = usePluginStore.getState()
    const pluginSig = installed
        .map((p) => {
            const commands = p.commands
                .filter((c) => c.enable)
                .map((c) => c.command)
                .join(',')
            return `${p.id}@${p.version}:${p.state}:${p.name}:${commands}`
        })
        .join('|')
    // 仅由增强提供的命令不在 commands 里，链顺序也会改变取用结果，所以把宿主算好的链一并纳入指纹
    const chainSig = chains
        .map((c) => {
            const candidates = c.candidates
                .map((k) => `${k.kind === 'provider' ? 'p' : 't'}:${k.pluginId}:${k.priority}:${k.enable ? 1 : 0}`)
                .join(',')
            return `${c.receiverId}:${c.command}:${c.enable ? 1 : 0}[${candidates}]`
        })
        .join('|')
    return `${pluginSig}#${chainSig}`
}

let lastEpoch: string | null = null

/** 同步插件纪元：检测到变化时清空缓存与在途请求表，返回当前纪元 */
function syncEpoch(): string {
    const epoch = pluginEpoch()
    if (lastEpoch !== null && lastEpoch !== epoch) {
        cache.clear()
        inflight.clear()
    }
    lastEpoch = epoch
    return epoch
}

function cacheGet<T>(key: string): T | undefined {
    syncEpoch()
    return cache.get(key) as unknown as T | undefined
}

function cacheSet(key: string, value: object, epoch: string): void {
    if (syncEpoch() !== epoch) return
    cache.set(key, value, { ttl: CACHE_TTL_MS })
}

function pageCacheKey(
    command: RecommendCommand,
    scope: string,
    page: number,
    pageSize: number,
    appendOwner: boolean,
): string {
    return `page:${command}:${scope}:${page}:${pageSize}:${appendOwner ? 1 : 0}`
}

/** 插件展示名：取已安装清单里的 name，兜底 pluginId */
function pluginDisplayName(pluginId: string): string {
    const info = usePluginStore.getState().installed.find((p) => p.id === pluginId)
    return info?.name ?? pluginId
}

const UNSUPPORTED_MESSAGES = ['没有可用插件', '没有能处理此命令的插件'] as const

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err)
}

function normalizeSource<T>(
    raw: leafy.Plugin.CommandResult<leafy.Plugin.PagedResult<T>>,
    appendOwner: boolean,
): RecommendSource<T> {
    const pluginId = typeof raw?.pluginId === 'string' ? raw.pluginId : ''
    const pluginName = pluginDisplayName(pluginId)
    const value = raw?.value
    if (raw?.success === true && value && Array.isArray(value.items)) {
        const items = value.items.map((item) => {
            if (!appendOwner || !item || typeof item !== 'object') return item
            const song = item as T & { pluginId?: string }
            // 插件不写 pluginId；宿主聚合层也会注入，这里兜底保证歌曲身份可用
            return song.pluginId ? song : { ...song, pluginId }
        })
        return {
            pluginId,
            pluginName,
            success: true,
            items,
            isEnd: value.isEnd === true,
        }
    }
    return {
        pluginId,
        pluginName,
        success: false,
        items: [],
        isEnd: true,
        error: raw?.error?.message ?? '插件未返回有效推荐内容',
    }
}

/** 只有全部来源成功的结果才入缓存：失败项要留给重试，不能被缓存固定成错误态 */
function shouldCachePage<T>(res: RecommendPageResult<T>): boolean {
    return !res.unsupported && !res.requestError && res.sources.length > 0 &&
        res.sources.every((s) => s.success)
}

/**
 * 读已缓存的推荐页结果（同步）。用于重挂载首帧直接渲染，避免先闪骨架屏再切到内容。
 * 返回 undefined = 未命中 / 已过期 / 插件配置已变化。
 */
export function peekRecommendPage<T>(
    command: RecommendCommand,
    opts: RecommendPageOptions,
): RecommendPageResult<T> | undefined {
    const scope = opts.scope ?? 'all'
    const appendOwner = opts.appendOwner === true
    return cacheGet<RecommendPageResult<T>>(
        pageCacheKey(command, scope, opts.page, opts.pageSize, appendOwner),
    )
}

/**
 * 发一次推荐内容区聚合请求（命中缓存则不发 IPC；在途同 key 请求合并）。
 *
 * @param command 内容区对应的聚合命令
 * @param opts.scope 'all' = 拿全部可服务插件的结果（首屏发现来源用）；pluginId = 只请求当前选中来源（翻页用）
 * @param opts.appendOwner 歌曲类命令为 true：把 pluginId 回填到每个歌曲条目上
 */
export async function fetchRecommendPage<T>(
    command: RecommendCommand,
    opts: RecommendPageOptions,
): Promise<RecommendPageResult<T>> {
    const scope = opts.scope ?? 'all'
    const appendOwner = opts.appendOwner === true
    const key = pageCacheKey(command, scope, opts.page, opts.pageSize, appendOwner)

    const epoch = syncEpoch()
    const hit = cache.get(key) as RecommendPageResult<T> | undefined
    if (hit) return hit
    const pending = inflight.get(key)
    if (pending) return pending as Promise<RecommendPageResult<T>>

    const task = (async (): Promise<RecommendPageResult<T>> => {
        let raw: unknown
        try {
            raw = await pluginClient.request<leafy.Plugin.CommandResult<leafy.Plugin.PagedResult<T>>[]>(command, {
                scope,
                page: opts.page,
                pageSize: opts.pageSize,
            })
        } catch (err) {
            const message = errorText(err)
            if (UNSUPPORTED_MESSAGES.some((m) => message.includes(m))) {
                return { sources: [], unsupported: true }
            }
            return { sources: [], unsupported: false, requestError: message }
        }
        const list = Array.isArray(raw) ? raw : []
        const result: RecommendPageResult<T> = {
            sources: list.map((item) => normalizeSource<T>(item, appendOwner)),
            unsupported: false,
        }
        if (!result.unsupported && !result.requestError && result.sources.length > 0 &&
            syncEpoch() === epoch) {
            // scope='all' 首屏一次拿齐所有来源：顺手把每个成功来源的第 N 页按单来源 key 缓存，
            // 之后切源 / 翻回这一页可以直接命中，不必再发一次 scope=pluginId 请求。
            // 单个来源失败不影响其它来源各自的缓存；整包只在全部成功时才缓存（失败项要留给重试）。
            if (scope === 'all') {
                for (const source of result.sources) {
                    if (!source.pluginId || !source.success) continue
                    cache.set(
                        pageCacheKey(command, source.pluginId, opts.page, opts.pageSize, appendOwner),
                        { sources: [source], unsupported: false },
                        { ttl: CACHE_TTL_MS },
                    )
                }
            }
            if (shouldCachePage(result)) cache.set(key, result, { ttl: CACHE_TTL_MS })
        }
        return result
    })()

    inflight.set(key, task)
    const cleanup = (): void => {
        if (inflight.get(key) === task) inflight.delete(key)
    }
    void task.then(cleanup, cleanup)
    return task
}

/** 给详情命令返回的歌曲补 pluginId（插件不写；详情走单插件指名，来源即入参 pluginId） */
function withOwner<T extends leafy.Plugin.Song>(value: T, pluginId: string): T {
    return value.pluginId ? value : { ...value, pluginId }
}

function playlistDetailKey(pluginId: string, playlist: leafy.Plugin.RecommendPlaylistSummary): string {
    return `getRecommendPlaylistDetail:${pluginId}:${playlist.pluginPlaylistId}`
}

/** 榜单详情依赖摘要里的 updateFrequency / group（源站未给时回退摘要），摘要不同缓存分开 */
function topListDetailKey(pluginId: string, topList: leafy.Plugin.TopListSummary): string {
    return `getTopListDetail:${pluginId}:${topList.pluginTopListId}:${topList.updateFrequency ?? ''}:${topList.group ?? ''}`
}

async function requestDetail<T>(
    command: 'getRecommendPlaylistDetail' | 'getTopListDetail',
    params: Record<string, unknown>,
    cacheKey: string,
    fixup?: (value: T) => T,
): Promise<RecommendDetailResult<T>> {
    const key = `detail:${cacheKey}`
    const epoch = syncEpoch()
    const hit = cache.get(key) as RecommendDetailResult<T> | undefined
    if (hit) return hit
    const pending = inflight.get(key)
    if (pending) return pending as Promise<RecommendDetailResult<T>>

    const task = (async (): Promise<RecommendDetailResult<T>> => {
        let raw: unknown
        try {
            raw = await pluginClient.request<leafy.Plugin.CommandResult<T>[]>(command, params)
        } catch (err) {
            return { success: false, error: errorText(err) }
        }
        const result = Array.isArray(raw) ? raw[0] : undefined
        if (!result) return { success: false, error: '插件未返回结果' }
        if (result.success === true && result.value !== undefined && result.value !== null) {
            const out: RecommendDetailResult<T> = {
                success: true,
                value: fixup ? fixup(result.value) : result.value,
            }
            cacheSet(key, out, epoch)
            return out
        }
        return { success: false, error: result.error?.message ?? '插件未返回结果' }
    })()

    inflight.set(key, task)
    const cleanup = (): void => {
        if (inflight.get(key) === task) inflight.delete(key)
    }
    void task.then(cleanup, cleanup)
    return task
}

/** 读已缓存的歌单详情（同步，供子页首帧免闪烁使用） */
export function peekRecommendPlaylistDetail(
    pluginId: string,
    playlist: leafy.Plugin.RecommendPlaylistSummary,
): RecommendDetailResult<leafy.Plugin.RecommendPlaylistDetail> | undefined {
    return cacheGet<RecommendDetailResult<leafy.Plugin.RecommendPlaylistDetail>>(
        `detail:${playlistDetailKey(pluginId, playlist)}`,
    )
}

/** 读已缓存的榜单详情（同步，供子页首帧免闪烁使用） */
export function peekTopListDetail(
    pluginId: string,
    topList: leafy.Plugin.TopListSummary,
): RecommendDetailResult<leafy.Plugin.TopListDetail> | undefined {
    return cacheGet<RecommendDetailResult<leafy.Plugin.TopListDetail>>(
        `detail:${topListDetailKey(pluginId, topList)}`,
    )
}

/** 推荐歌单详情：摘要原样回传给插件（含 meta），返回摘要 + 完整曲目 */
export function fetchRecommendPlaylistDetail(
    pluginId: string,
    playlist: leafy.Plugin.RecommendPlaylistSummary,
): Promise<RecommendDetailResult<leafy.Plugin.RecommendPlaylistDetail>> {
    return requestDetail<leafy.Plugin.RecommendPlaylistDetail>(
        'getRecommendPlaylistDetail',
        { pluginId, playlist },
        playlistDetailKey(pluginId, playlist),
        (value) => ({
            ...value,
            songs: Array.isArray(value.songs) ? value.songs.map((s) => withOwner(s, pluginId)) : [],
        }),
    )
}

/** 榜单详情：榜单摘要原样回传给插件（含 meta），返回摘要 + 完整曲目 */
export function fetchTopListDetail(
    pluginId: string,
    topList: leafy.Plugin.TopListSummary,
): Promise<RecommendDetailResult<leafy.Plugin.TopListDetail>> {
    return requestDetail<leafy.Plugin.TopListDetail>(
        'getTopListDetail',
        { pluginId, topList },
        topListDetailKey(pluginId, topList),
        (value) => ({
            ...value,
            songs: Array.isArray(value.songs) ? value.songs.map((s) => withOwner(s, pluginId)) : [],
        }),
    )
}
