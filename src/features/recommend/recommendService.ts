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

/**
 * 发一次推荐内容区聚合请求。
 *
 * @param command 内容区对应的聚合命令
 * @param opts.scope 'all' = 拿全部可服务插件的结果（首屏发现来源用）；pluginId = 只请求当前选中来源（翻页用）
 * @param opts.appendOwner 歌曲类命令为 true：把 pluginId 回填到每个歌曲条目上
 */
export async function fetchRecommendPage<T>(
    command: RecommendCommand,
    opts: { page: number; pageSize: number; scope?: 'all' | string; appendOwner?: boolean },
): Promise<RecommendPageResult<T>> {
    let raw: unknown
    try {
        raw = await pluginClient.request<leafy.Plugin.CommandResult<leafy.Plugin.PagedResult<T>>[]>(command, {
            scope: opts.scope ?? 'all',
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
    const appendOwner = opts.appendOwner === true
    return {
        sources: list.map((item) => normalizeSource<T>(item, appendOwner)),
        unsupported: false,
    }
}

/** 详情请求结果（指名命令只会有一个插件结果） */
export interface RecommendDetailResult<T> {
    success: boolean
    value?: T
    error?: string
}

/** 给详情命令返回的歌曲补 pluginId（插件不写；详情走单插件指名，来源即入参 pluginId） */
function withOwner<T extends leafy.Plugin.Song>(value: T, pluginId: string): T {
    return value.pluginId ? value : { ...value, pluginId }
}

async function requestDetail<T>(
    command: 'getRecommendPlaylistDetail' | 'getTopListDetail',
    params: Record<string, unknown>,
    fixup?: (value: T) => T,
): Promise<RecommendDetailResult<T>> {
    let raw: unknown
    try {
        raw = await pluginClient.request<leafy.Plugin.CommandResult<T>[]>(command, params)
    } catch (err) {
        return { success: false, error: errorText(err) }
    }
    const result = Array.isArray(raw) ? raw[0] : undefined
    if (!result) return { success: false, error: '插件未返回结果' }
    if (result.success === true && result.value !== undefined && result.value !== null) {
        return { success: true, value: fixup ? fixup(result.value) : result.value }
    }
    return { success: false, error: result.error?.message ?? '插件未返回结果' }
}

/** 推荐歌单详情：摘要原样回传给插件（含 meta），返回摘要 + 完整曲目 */
export function fetchRecommendPlaylistDetail(
    pluginId: string,
    playlist: leafy.Plugin.RecommendPlaylistSummary,
): Promise<RecommendDetailResult<leafy.Plugin.RecommendPlaylistDetail>> {
    return requestDetail<leafy.Plugin.RecommendPlaylistDetail>(
        'getRecommendPlaylistDetail',
        { pluginId, playlist },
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
        (value) => ({
            ...value,
            songs: Array.isArray(value.songs) ? value.songs.map((s) => withOwner(s, pluginId)) : [],
        }),
    )
}
