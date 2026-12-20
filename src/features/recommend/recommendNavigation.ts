/**
 * 推荐页子页面导航辅助：路由路径 + 点击时摘要对象的短期缓存。
 *
 * 详情命令入参是完整摘要对象，不能只凭路由里的 id 重新拼装；
 * 卡片点击时把摘要放进本模块的 Map，子页面按 (pluginId, id) 取回原对象。
 * 直接深链进入（缓存缺失）时由子页面用最小摘要兜底。
 */

const playlistSummaries = new Map<string, leafy.Plugin.RecommendPlaylistSummary>()
const topListSummaries = new Map<string, leafy.Plugin.TopListSummary>()

const cacheKey = (pluginId: string, id: string): string => `${pluginId}\u0000${id}`

/** 推荐歌单子页路径 */
export function recommendPlaylistPath(pluginId: string, playlistId: string): string {
    return `/recommend/playlist/${encodeURIComponent(pluginId)}/${encodeURIComponent(playlistId)}`
}

/** 榜单子页路径 */
export function recommendTopListPath(pluginId: string, topListId: string): string {
    return `/recommend/toplist/${encodeURIComponent(pluginId)}/${encodeURIComponent(topListId)}`
}

/** 进歌单子页前记住摘要（含 meta），供详情命令原样回传 */
export function rememberPlaylistSummary(
    pluginId: string,
    summary: leafy.Plugin.RecommendPlaylistSummary,
): void {
    playlistSummaries.set(cacheKey(pluginId, summary.pluginPlaylistId), summary)
}

/** 取回进歌单子页前记住的摘要 */
export function getRememberedPlaylistSummary(
    pluginId: string,
    playlistId: string,
): leafy.Plugin.RecommendPlaylistSummary | undefined {
    return playlistSummaries.get(cacheKey(pluginId, playlistId))
}

/** 进榜单子页前记住摘要（含 meta） */
export function rememberTopListSummary(pluginId: string, summary: leafy.Plugin.TopListSummary): void {
    topListSummaries.set(cacheKey(pluginId, summary.pluginTopListId), summary)
}

/** 取回进榜单子页前记住的摘要 */
export function getRememberedTopListSummary(
    pluginId: string,
    topListId: string,
): leafy.Plugin.TopListSummary | undefined {
    return topListSummaries.get(cacheKey(pluginId, topListId))
}
