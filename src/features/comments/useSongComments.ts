import { useCallback, useEffect, useRef, useState } from 'react'
import { isOk } from '@shared/result'
import { COMMENT_PAGE_SIZE, fetchSongComments, type CommentTab } from './commentService'
import { useCommentCapability } from './useCommentCapability'

/**
 * 评论面板的数据状态：按分类（全部 / 精彩 / 近期热评）各自分页。
 *
 * - 面板打开（或切歌 / 插件能力变化）时并行拉各分类第 1 页：
 *   全部评论必须成功（失败 → 面板级错误 + 重试）；精选分类失败或首页为空 → 不出现该页签；
 * - 每个分类独立维护 items / isEnd / nextPage / 加载更多状态，切页签不互相覆盖；
 * - 关闭面板即卸载，下次打开重拉（评论不缓存）；
 * - 用 epoch 丢弃过期响应：切歌 / 重试 / 卸载后迟到的响应一律作废；
 *   同一分类的加载更多用 inflight 集合防重入（滚动触底可能高频触发）；
 * - 下一页的触发方式：每个分类初始 `autoLoad = false`，首屏之后必须先点底部「查看更多」；
 *   一旦触发过下一页，该分类置 `autoLoad = true`，此后由面板触底自动续拉。
 *   状态随首屏重建（toTabState）归零，不跨歌曲 / 跨面板会话共享。
 */

export interface CommentTabState {
    items: leafy.Plugin.SongComment[]
    /** 该列表总数（全部评论是评论总数）；插件未提供时为 null */
    total: number | null
    isEnd: boolean
    /** 下一次「查看更多」的页码（第 1 页已加载后从 2 起） */
    nextPage: number
    loadingMore: boolean
    /** 「查看更多」失败原因；空串表示无错误 */
    moreError: string
    /** 是否已经手动触发过下一页：false = 底部只显示「查看更多」等待点击；true = 触底自动加载 */
    autoLoad: boolean
}

export interface SongCommentsState {
    songId: string
    phase: 'loading' | 'ready' | 'error'
    /** phase === 'error' 时的失败原因 */
    error: string
    /** 已加载首屏的分类：all 恒有；精选分类仅当插件声明对应命令且首页非空才有 */
    tabs: Partial<Record<CommentTab, CommentTabState>>
}

function normalizeTotal(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.round(value)
        : null
}

function toTabState(page: leafy.Plugin.SongCommentPage): CommentTabState {
    return {
        items: Array.isArray(page.items) ? page.items : [],
        total: normalizeTotal(page.total),
        isEnd: page.isEnd !== false,
        nextPage: 2,
        loadingMore: false,
        moreError: '',
        autoLoad: false,
    }
}

export interface SongCommentsController {
    /** 对应当前歌曲的状态；切歌首帧旧状态尚未被 effect 替换时返回 null（面板按加载态渲染） */
    state: SongCommentsState | null
    /** 失败后重拉首屏 */
    retry: () => void
    /** 追加指定分类的下一页（点击「查看更多」/ 触底自动加载 / 失败重试共用） */
    loadMore: (tab: CommentTab) => void
}

export function useSongComments(song: leafy.Song | null): SongCommentsController {
    const songId = song?.id ?? ''
    const capability = useCommentCapability(song?.pluginId)
    const wantHot = capability.hot
    const wantRecentHot = capability.recentHot
    const [state, setState] = useState<SongCommentsState | null>(null)
    const epochRef = useRef(0)
    const inflightMoreRef = useRef<Set<CommentTab>>(new Set())

    const load = useCallback(
        (target: leafy.Song, opts: { hot: boolean; recentHot: boolean }) => {
            const epoch = ++epochRef.current
            inflightMoreRef.current.clear()
            setState({ songId: target.id, phase: 'loading', error: '', tabs: {} })

            const wants: CommentTab[] = ['all']
            if (opts.hot) wants.push('hot')
            if (opts.recentHot) wants.push('recentHot')

            const tasks = wants.map(async (tab) => ({
                tab,
                res: await fetchSongComments(target, tab, 1, COMMENT_PAGE_SIZE),
            }))
            void Promise.all(tasks).then((results) => {
                if (epochRef.current !== epoch) return
                const all = results.find((r) => r.tab === 'all')
                if (!all || !isOk(all.res)) {
                    setState({
                        songId: target.id,
                        phase: 'error',
                        error: all && !isOk(all.res) ? all.res.error : '获取评论失败',
                        tabs: {},
                    })
                    return
                }
                const tabs: Partial<Record<CommentTab, CommentTabState>> = {
                    all: toTabState(all.res.value),
                }
                for (const r of results) {
                    if (r.tab === 'all' || !isOk(r.res)) continue
                    const tabState = toTabState(r.res.value)
                    // 首页没有内容的精选分类不出现页签
                    if (tabState.items.length > 0) tabs[r.tab] = tabState
                }
                setState({ songId: target.id, phase: 'ready', error: '', tabs })
            })
        },
        [],
    )

    useEffect(() => {
        if (!song) {
            epochRef.current++
            inflightMoreRef.current.clear()
            setState(null)
            return
        }
        load(song, { hot: wantHot, recentHot: wantRecentHot })
        return () => {
            epochRef.current++
            inflightMoreRef.current.clear()
        }
        // 同一首歌对象换壳（喜欢状态等）不重载；能力变化（插件命令启停）才重拉首屏
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [songId, wantHot, wantRecentHot, load])

    const loadMore = useCallback(
        (tab: CommentTab) => {
            const target = song
            if (!target || !state || state.songId !== target.id || state.phase !== 'ready') return
            const cur = state.tabs[tab]
            if (!cur || cur.isEnd || cur.loadingMore) return
            if (inflightMoreRef.current.has(tab)) return

            inflightMoreRef.current.add(tab)
            const pageNo = cur.nextPage
            const epoch = epochRef.current
            setState((prev) => {
                if (!prev || prev.songId !== target.id) return prev
                const t = prev.tabs[tab]
                if (!t) return prev
                // 任何一次加载下一页（手动点「查看更多」或此后的触底自动）都视为已进入自动续拉阶段
                return {
                    ...prev,
                    tabs: {
                        ...prev.tabs,
                        [tab]: { ...t, loadingMore: true, moreError: '', autoLoad: true },
                    },
                }
            })

            void fetchSongComments(target, tab, pageNo, COMMENT_PAGE_SIZE).then((res) => {
                if (epochRef.current !== epoch) return
                inflightMoreRef.current.delete(tab)
                if (!isOk(res)) {
                    setState((prev) => {
                        const t = prev?.tabs[tab]
                        if (!prev || prev.songId !== target.id || !t) return prev
                        return {
                            ...prev,
                            tabs: { ...prev.tabs, [tab]: { ...t, loadingMore: false, moreError: res.error } },
                        }
                    })
                    return
                }
                const page = res.value
                setState((prev) => {
                    const t = prev?.tabs[tab]
                    if (!prev || prev.songId !== target.id || !t) return prev
                    const incoming = Array.isArray(page.items) ? page.items : []
                    // 翻页期间源站有新内容插入会让偏移变化，按 id 去重避免重复行与 key 冲突
                    const seen = new Set(t.items.map((c) => c.id))
                    const fresh = incoming.filter((c) => !seen.has(c.id))
                    return {
                        ...prev,
                        tabs: {
                            ...prev.tabs,
                            [tab]: {
                                ...t,
                                items: fresh.length > 0 ? [...t.items, ...fresh] : t.items,
                                total: normalizeTotal(page.total) ?? t.total,
                                isEnd: page.isEnd !== false,
                                nextPage: pageNo + 1,
                                loadingMore: false,
                                moreError: '',
                            },
                        },
                    }
                })
            })
        },
        [song, state],
    )

    const retry = useCallback(() => {
        if (song) load(song, { hot: wantHot, recentHot: wantRecentHot })
    }, [song, wantHot, wantRecentHot, load])

    return {
        state: state && state.songId === songId ? state : null,
        retry,
        loadMore,
    }
}
