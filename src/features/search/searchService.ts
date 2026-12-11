import { pluginClient, type PluginScopedResult } from '@renderer/lib/plugin-client'

/**
 * 音乐源插件 search 命令返回契约（见插件开发文档）：
 *   (query, { page, pageSize }) => { songs: leafy.Plugin.Song[], total, isEnd }
 * 兼容两种退化写法：插件直接返回歌曲数组，或返回 { songs } 但不给 total / isEnd
 * （此时按「本页条数 < pageSize」推断已到末页）。
 *
 * `Plugin.Song` 与 `leafy.Song` 同构（由 Song 派生），所以这里没有任何字段映射，
 * 只做聚合、去重与 pluginId 注入。
 */
interface PluginSearchPayload {
    success?: boolean
    songs?: leafy.Plugin.Song[]
    total?: number
    isEnd?: boolean
    error?: string
}

type SearchItem = PluginScopedResult<PluginSearchPayload | leafy.Plugin.Song[]>

/** 单页搜索结果（多插件聚合后） */
interface SearchPageResult {
    songs: leafy.Plugin.Song[]
    /** 各插件 total 之和（用于「共 N 首」展示） */
    total: number
    /** 所有插件都已到末页时为 true */
    isEnd: boolean
    /** 本次请求「失败」的插件数（用于区分「插件挂了」与「真的没结果」） */
    failed: number
}

/** 搜索页分页大小 */
export const SEARCH_PAGE_SIZE = 20

/** 插件返回是否可用：没返回 / 明确 success:false / 结构不对 都算不可用 */
function isValidPayload(
    payload: PluginSearchPayload | leafy.Plugin.Song[] | undefined,
): payload is PluginSearchPayload | leafy.Plugin.Song[] {
    if (!payload) return false
    if (Array.isArray(payload)) return true
    if (payload.success === false) return false
    return Array.isArray(payload.songs)
}

/** 把聚合项的结果收敛为 payload；失败项返回 undefined */
function payloadOf(item: SearchItem): PluginSearchPayload | leafy.Plugin.Song[] | undefined {
    if (item.error || !item.result) return undefined
    return item.result
}

/**
 * 把单个插件的 search 返回收敛为 leafy.Plugin.Song[]（注入 pluginId、按 songKey 去重）。
 * 返回 { songs, total, isEnd }。
 */
function normalizePluginResult(
    payload: PluginSearchPayload | leafy.Plugin.Song[] | undefined,
    pluginId: string,
    pageSize: number,
): { songs: leafy.Plugin.Song[]; total: number; isEnd: boolean } {
    if (!payload) return { songs: [], total: 0, isEnd: true }
    const list = Array.isArray(payload) ? payload : payload.success === false ? [] : payload.songs
    if (!Array.isArray(list)) return { songs: [], total: 0, isEnd: true }

    const songs: leafy.Plugin.Song[] = []
    const seen = new Set<string>()
    for (const song of list) {
        if (!song || typeof song !== 'object') continue
        if (typeof song.pluginSongId !== 'string' || typeof song.name !== 'string') continue
        const pid = song.pluginId || pluginId
        const key = `${pid}:${song.pluginSongId}`
        if (seen.has(key)) continue
        seen.add(key)
        // 插件返回的歌曲不带 pluginId，宿主在此回填。
        songs.push(song.pluginId === pid ? song : { ...song, pluginId: pid })
    }

    const total = Array.isArray(payload) ? list.length : (payload.total ?? list.length)
    const isEnd = Array.isArray(payload)
        ? list.length < pageSize
        : (payload.isEnd ?? list.length < pageSize)
    return { songs, total, isEnd }
}

/**
 * 搜索（宿主=客户端）：一次领域请求，插件进程自己决定调哪些插件、是否启用、
 * 返回各插件原始结果；这里只负责渲染侧的合并、去重与分页判断。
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
    if (!kw) return { songs: [], total: 0, isEnd: true, failed: 0 }

    type Scoped = PluginScopedResult<PluginSearchPayload | leafy.Plugin.Song[]>
    let r: Scoped[]
    try {
        r = await pluginClient.request<Scoped[]>('search', {
            scope: pluginId ?? 'all',
            keyword: kw,
            page,
            pageSize,
        })
    } catch {
        // 请求级错误（指定插件被禁用 / 无此插件）：作为一次失败，不抛给 UI
        return { songs: [], total: 0, isEnd: true, failed: 1 }
    }

    const songs: leafy.Plugin.Song[] = []
    const seen = new Set<string>()
    let total = 0
    let allEnd = true
    let failed = 0

    for (const item of r) {
        const payload = payloadOf(item)
        if (!isValidPayload(payload)) {
            failed++
            continue
        }
        const list = Array.isArray(payload) ? payload : payload.success === false ? [] : payload.songs
        if (!Array.isArray(list)) continue

        const normalized = normalizePluginResult(payload, item.pluginId, pageSize)
        for (const song of normalized.songs) {
            const pid = song.pluginId || item.pluginId
            const key = `${pid}:${song.pluginSongId}`
            if (seen.has(key)) continue
            seen.add(key)
            songs.push(song)
        }
        total += normalized.total
        if (!normalized.isEnd) allEnd = false
    }

    return { songs, total, isEnd: allEnd, failed }
}
