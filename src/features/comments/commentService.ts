import { LRUCache } from 'lru-cache'
import { fail, ok } from '@shared/result'
import { pluginClient } from '@renderer/lib/plugin-client'

/**
 * 歌曲评论数据服务：评论数（入口角标）+ 评论列表分页（全部 / 精彩 / 近期热评 / 楼层回复）。
 *
 * 全部是指名契约命令，直接向歌曲所属插件要数据（provider 增强在宿主命令链里完成）：
 *  - `getSongCommentCount(song)` → `CommandResult<number>`
 *  - `getSongComments(song, page, pageSize)` → 全部评论（顶层，时间倒序）
 *  - `getSongHotComments(song, page, pageSize)` → 精彩评论（顶层）
 *  - `getSongRecentHotComments(song, page, pageSize)` → 近期热评（顶层，平台可选）
 *  - `getSongCommentReplies(song, commentId, page, pageSize)` → 某条顶层评论的回复
 *  后四者统一返回 `SongCommentPage { items, isEnd, total? }`。
 *
 * 评论内容不落库、不进缓存（每次打开面板都是最新一页）；只有评论数进 5 分钟内存缓存，
 * 同一首歌来回切时不再重复打接口。
 */

/** 评论列表每页条数（全部 / 精彩 / 近期热评共用） */
export const COMMENT_PAGE_SIZE = 20

/** 回复每页条数（楼层展开一次 10 条） */
export const COMMENT_REPLY_PAGE_SIZE = 10

/** 评论数缓存时长 */
const COUNT_TTL_MS = 5 * 60 * 1000

const countCache = new LRUCache<string, number>({ max: 200, ttl: COUNT_TTL_MS })
const countInflight = new Map<string, Promise<number | null>>()
const pageInflight = new Map<string, Promise<Result<leafy.Plugin.SongCommentPage>>>()
const replyInflight = new Map<string, Promise<Result<leafy.Plugin.SongCommentPage>>>()

/** 评论分类：精彩评论 / 近期热评（平台可选）/ 全部评论（显示顺序） */
export type CommentTab = 'hot' | 'recentHot' | 'all'

export const COMMENT_TAB_LABEL: Record<CommentTab, string> = {
    hot: '精彩评论',
    recentHot: '近期热评',
    all: '全部评论',
}

/** 分类 → 对应的指名契约命令 */
const TAB_COMMAND: Record<CommentTab, CommentCommand> = {
    hot: 'getSongHotComments',
    recentHot: 'getSongRecentHotComments',
    all: 'getSongComments',
}

/** 评论域全部契约命令（能力判定用） */
export type CommentCommand =
    | 'getSongCommentCount'
    | 'getSongComments'
    | 'getSongHotComments'
    | 'getSongRecentHotComments'
    | 'getSongCommentReplies'

/**
 * 某插件当前是否启用了指定评论命令。
 * 入口/页签显隐与请求前置判断共用：插件被禁用、命令未声明或被关闭都算不支持。
 */
export function pluginSupportsComment(
    installed: readonly leafy.Plugin.Info[],
    pluginId: string | undefined,
    command: CommentCommand,
): boolean {
    if (!pluginId) return false
    const info = installed.find((p) => p.id === pluginId)
    if (!info || info.state === 'disabled') return false
    return info.commands.some((c) => c.command === command && c.enable !== false)
}

/**
 * 面板的分类页签（按显示顺序）：本轮拿到内容（首页非空）的精选分类才出现，全部评论恒在最后。
 * 只剩「全部评论」一个分类时由渲染层隐藏页签行。
 */
export function commentTabs(
    tabs: Partial<Record<CommentTab, { items: readonly unknown[] }>>,
): CommentTab[] {
    const out: CommentTab[] = []
    if ((tabs.hot?.items.length ?? 0) > 0) out.push('hot')
    if ((tabs.recentHot?.items.length ?? 0) > 0) out.push('recentHot')
    out.push('all')
    return out
}

/** 从指名命令的 results 里取该歌曲所属插件的那一项（缺失时退回第一项） */
function pickResult<T>(
    results: readonly leafy.Plugin.CommandResult<T>[],
    pluginId: string,
): leafy.Plugin.CommandResult<T> | undefined {
    if (!Array.isArray(results)) return undefined
    return results.find((r) => r?.pluginId === pluginId) ?? results[0]
}

/** 某首歌已拿到的评论数；未命中缓存返回 undefined */
export function peekCommentCount(songId: string): number | undefined {
    return countCache.get(songId)
}

/**
 * 拉取某首歌的评论总数（用于入口角标）。
 * 命中缓存或已有在途请求时直接复用；失败返回 null 且不缓存，下次切回还能重试。
 */
export function fetchCommentCount(song: leafy.Song): Promise<number | null> {
    const key = song.id
    const hit = countCache.get(key)
    if (hit !== undefined) return Promise.resolve(hit)
    const pending = countInflight.get(key)
    if (pending) return pending

    const task = (async (): Promise<number | null> => {
        try {
            const raw = await pluginClient.request<leafy.Plugin.CommandResult<number>[]>(
                'getSongCommentCount',
                { song },
            )
            const item = pickResult(raw, song.pluginId)
            if (!item?.success) return null
            const value = item.value
            if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
            const count = Math.round(value)
            countCache.set(key, count)
            return count
        } catch {
            return null
        } finally {
            countInflight.delete(key)
        }
    })()
    countInflight.set(key, task)
    return task
}

async function requestSongComments(
    song: leafy.Song,
    tab: CommentTab,
    page: number,
    pageSize: number,
): Promise<Result<leafy.Plugin.SongCommentPage>> {
    let raw: leafy.Plugin.CommandResult<leafy.Plugin.SongCommentPage>[]
    try {
        raw = await pluginClient.request(TAB_COMMAND[tab], { song, page, pageSize })
    } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
    }
    const item = pickResult(raw, song.pluginId)
    if (!item) return fail('插件未返回评论数据')
    if (!item.success || !item.value) return fail(item.error?.message || '获取评论失败')
    const value = item.value
    if (!Array.isArray(value.items)) return fail('插件返回的评论数据无效')
    return ok(value)
}

/**
 * 拉取某首歌某个分类的一页评论（全部 / 精彩 / 近期热评）。
 * 同歌同分类同页的在途请求合并（StrictMode 双挂载 / 连点重试都只发一次）；
 * 插件失败原因（CommandError.message）原样收口成 Result 交给面板展示。
 */
export function fetchSongComments(
    song: leafy.Song,
    tab: CommentTab,
    page = 1,
    pageSize = COMMENT_PAGE_SIZE,
): Promise<Result<leafy.Plugin.SongCommentPage>> {
    const key = `${song.id}:${tab}:${page}:${pageSize}`
    const pending = pageInflight.get(key)
    if (pending) return pending
    const task = requestSongComments(song, tab, page, pageSize).finally(() => {
        pageInflight.delete(key)
    })
    pageInflight.set(key, task)
    return task
}

async function requestSongCommentReplies(
    song: leafy.Song,
    commentId: string,
    page: number,
    pageSize: number,
): Promise<Result<leafy.Plugin.SongCommentPage>> {
    let raw: leafy.Plugin.CommandResult<leafy.Plugin.SongCommentPage>[]
    try {
        raw = await pluginClient.request('getSongCommentReplies', {
            song,
            commentId,
            page,
            pageSize,
        })
    } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
    }
    const item = pickResult(raw, song.pluginId)
    if (!item) return fail('插件未返回回复数据')
    if (!item.success || !item.value) return fail(item.error?.message || '获取回复失败')
    const value = item.value
    if (!Array.isArray(value.items)) return fail('插件返回的回复数据无效')
    return ok(value)
}

/**
 * 拉取某条顶层评论下的一页回复（展开楼层 / 查看更多回复）。
 * 同评论同页的在途请求合并；插件失败原因原样收口成 Result。
 */
export function fetchSongCommentReplies(
    song: leafy.Song,
    commentId: string,
    page = 1,
    pageSize = COMMENT_REPLY_PAGE_SIZE,
): Promise<Result<leafy.Plugin.SongCommentPage>> {
    const key = `${song.id}:replies:${commentId}:${page}:${pageSize}`
    const pending = replyInflight.get(key)
    if (pending) return pending
    const task = requestSongCommentReplies(song, commentId, page, pageSize).finally(() => {
        replyInflight.delete(key)
    })
    replyInflight.set(key, task)
    return task
}
