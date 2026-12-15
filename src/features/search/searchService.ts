import { pluginClient } from '@renderer/lib/plugin-client'
import { usePluginStore } from '@renderer/store/pluginStore'

/**
 * 搜索契约（插件进程 `api.js` 的 search handler）：
 *
 *   请求：{ keyword, type, scope, page, pageSize }
 *   响应：{ code: 200, msg, results: CommandResult<RawSearchResult>[] }
 *   results[i]：{ pluginId, success, value?, error?, trace }
 *
 * 两种总量的区别：
 *   - 单个身份的 total：该插件对关键词的总命中数（「共 N 首」）
 *   - items.length：本次实际返回的条数（「已加载 M 首」）
 */

/** 目前只支持歌曲搜索（album / singer 的 items 形状未定） */
export type SearchType = 'song'

/** 插件 search 成功返回的原始形状（历史上有 items / songs 两种键，渲染侧兼容归一化） */
interface RawSearchResult {
    items?: unknown
    songs?: unknown
    total?: number
    isEnd?: boolean
}

/** 单个插件身份归一化后的结果 */
interface NormalizedResult {
    pluginId: string
    success: boolean
    items: leafy.Plugin.SearchItem[]
    total: number
    isEnd: boolean
    error?: string
}

/** 单页搜索结果（多插件聚合后，供页面消费） */
export interface SearchPageResult {
    /**
     * 搜索结果项：歌曲 + 本次搜索的补充信息（歌词命中片段等）。
     * 页面若要入库，需先剥成 `Plugin.Song` —— 补充信息不属于歌曲本身。
     */
    items: leafy.Plugin.SearchItem[]
    /** 各插件 total 之和（用于「共 N 首」展示） */
    total: number
    /** 成功的插件都已到末页；无插件或全失败时为 false，留重试机会 */
    isEnd: boolean
    /** 本次请求「失败」的插件数 */
    failed: number
    /** 本次结果涉及的插件（id + 名称），供 Tab 显示 */
    plugins: Array<{ pluginId: string; name: string }>
}

/** 搜索页分页大小 */
export const SEARCH_PAGE_SIZE = 20

/** 插件展示名：取插件清单里的 name，未加载到清单时兜底 pluginId */
function pluginName(pluginId: string): string {
    const info = usePluginStore.getState().installed.find((p) => p.id === pluginId)
    return info?.name ?? pluginId
}

/** 归一化单个插件身份的结果 */
function normalizeResult(
    raw: leafy.Plugin.CommandResult<RawSearchResult>,
    pageSize: number,
): NormalizedResult {
    if (!raw.success) {
        return {
            pluginId: raw.pluginId,
            success: false,
            items: [],
            total: 0,
            isEnd: true,
            error: raw.error?.message ?? '未返回可用结果',
        }
    }

    const value = raw.value
    const list = Array.isArray(value) ? value : (value?.items ?? value?.songs)
    const items = Array.isArray(list) ? (list as leafy.Plugin.SearchItem[]) : []
    const total = Array.isArray(value) ? items.length : (value?.total ?? items.length)
    const isEnd = Array.isArray(value)
        ? items.length < pageSize
        : (value?.isEnd ?? items.length < pageSize)
    return { pluginId: raw.pluginId, success: true, items, total, isEnd }
}

/**
 * 搜索（宿主=客户端）：一次领域请求，插件进程对每个可服务身份各跑一条链，
 * 这里把各身份的最终结果摊平、去重并计算分页信号。
 *
 * @param keyword 搜索关键词
 * @param page 页码（从 1 开始）
 * @param pageSize 每页条数
 * @param pluginId 指定时只搜该插件（单插件 Tab），否则综合搜索所有启用的插件
 */
export async function searchSongsByPlugin(
    keyword: string,
    page = 1,
    pageSize = SEARCH_PAGE_SIZE,
    pluginId?: string,
): Promise<SearchPageResult> {
    const kw = keyword.trim()
    if (!kw) return { items: [], total: 0, isEnd: true, failed: 0, plugins: [] }

    let rawResults: leafy.Plugin.CommandResult<RawSearchResult>[]
    try {
        rawResults = await pluginClient.request<leafy.Plugin.CommandResult<RawSearchResult>[]>('search', {
            keyword: kw,
            type: 'song',
            scope: pluginId ?? 'all',
            page,
            pageSize,
        })
    } catch {
        // 请求级错误（没有可用插件 / 没有能处理此命令的插件 / type 不支持）：作为一次失败，不抛给 UI
        return { items: [], total: 0, isEnd: true, failed: 1, plugins: [] }
    }
    if (!Array.isArray(rawResults) || rawResults.length === 0) {
        return { items: [], total: 0, isEnd: true, failed: 1, plugins: [] }
    }

    const results = rawResults.map((r) => normalizeResult(r, pageSize))

    const items: leafy.Plugin.SearchItem[] = []
    const seen = new Set<string>()
    for (const result of results) {
        if (!result.success) continue
        for (const song of result.items) {
            // 插件返回的歌曲不带 pluginId，宿主在此回填（失败条目没有 items）
            const pid = song.pluginId || result.pluginId
            const key = `${pid}:${song.pluginSongId}`
            if (seen.has(key)) continue
            seen.add(key)
            items.push(song.pluginId === pid ? song : { ...song, pluginId: pid })
        }
    }

    // 成功的插件（身份）供页面渲染 Tab；名字取插件清单，兜底 pluginId
    const ok = results.filter((r) => r.success)
    const plugins = ok.map((r) => ({ pluginId: r.pluginId, name: pluginName(r.pluginId) }))

    // 「共 N 首」用各成功身份 total 之和；失败项 total 为 0，不参与
    const total = ok.reduce((n, r) => n + r.total, 0)
    // 只看成功的插件：全失败时不能判定「到底」，否则会把重试入口一起关掉
    const isEnd = ok.length > 0 ? ok.every((r) => r.isEnd) : false

    return {
        items,
        total,
        isEnd,
        failed: results.filter((r) => !r.success).length,
        plugins,
    }
}
