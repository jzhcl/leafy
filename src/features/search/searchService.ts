import { pluginClient } from '@renderer/lib/plugin-client'

/**
 * 搜索契约（插件进程 `api.js` 的 search handler）：
 *
 *   请求：{ keyword, type, scope, page, pageSize }
 *   响应：{ code, msg, data: { totalCount, type, page, pageSize, failed, results } }
 *   results[i]：{ pluginId, name, total, isEnd, error?, items }
 *
 * 两种总量的区别（别混）：
 *   - `results[i].total`：该插件对关键词的**总命中数**（「共 N 首」）
 *   - `data.totalCount`：本次**实际返回**的条数之和（「已加载 M 首」）
 *
 * 这里只做渲染侧的摊平与去重 —— 结果已按插件分组，字段形状与插件返回一致，没有映射。
 */

/** 目前只支持歌曲搜索（album / singer 的 items 形状未定） */
export type SearchType = 'song'

/** 单个插件的搜索结果 */
export interface PluginSearchResult {
    pluginId: string
    /** 插件显示名（插件进程已回落到 pluginId） */
    name: string
    /** 该插件对关键词的总命中数（不是本页条数） */
    total: number
    /** 该插件是否已到末页 */
    isEnd: boolean
    /** 失败时的错误消息；成功时缺省 */
    error?: string
    /** 本页歌曲 */
    items: leafy.Plugin.SearchItem[]
}

/** 插件进程返回的 data */
interface SearchData {
    /** 本次实际返回的条数之和 */
    totalCount: number
    type: SearchType
    page: number
    pageSize: number
    /** results 中带 error 的项数（≤ results.length） */
    failed: number
    results: PluginSearchResult[]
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

/**
 * 搜索（宿主=客户端）：一次领域请求，插件进程自己决定调哪些插件、是否启用、
 * 返回各插件结果；这里只负责渲染侧的合并、去重与分页判断。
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

    let data: SearchData
    try {
        data = await pluginClient.request<SearchData>('search', {
            keyword: kw,
            type: 'song',
            scope: pluginId ?? 'all',
            page,
            pageSize,
        })
    } catch {
        // 请求级错误（scope 指定的插件不存在 / 被禁用 / type 不支持）：作为一次失败，不抛给 UI
        return { items: [], total: 0, isEnd: true, failed: 1, plugins: [] }
    }

    const items: leafy.Plugin.SearchItem[] = []
    const seen = new Set<string>()
    for (const result of data.results) {
        for (const song of result.items) {
            // 插件返回的歌曲不带 pluginId，宿主在此回填
            const pid = song.pluginId || result.pluginId
            const key = `${pid}:${song.pluginSongId}`
            if (seen.has(key)) continue
            seen.add(key)
            items.push(song.pluginId === pid ? song : { ...song, pluginId: pid })
        }
    }

    // 成功的插件自带 id + 名称，页面用它渲染 Tab
    const plugins = data.results
        .filter((r) => !r.error)
        .map((r) => ({ pluginId: r.pluginId, name: r.name }))

    // 「共 N 首」用各插件 total 之和；失败项 total 为 0，不参与
    const total = data.results.reduce((n, r) => n + r.total, 0)
    // 只看成功的插件：全失败时不能判定「到底」，否则会把重试入口一起关掉
    const ok = data.results.filter((r) => !r.error)
    const isEnd = data.results.length === 0 ? true : ok.length > 0 ? ok.every((r) => r.isEnd) : false

    return { items, total, isEnd, failed: data.failed, plugins }
}
