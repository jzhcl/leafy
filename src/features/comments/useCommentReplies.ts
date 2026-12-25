import { useCallback, useEffect, useRef, useState } from 'react'
import { isOk } from '@shared/result'
import { COMMENT_REPLY_PAGE_SIZE, fetchSongCommentReplies } from './commentService'

/**
 * 单条顶层评论的回复（楼层）状态：
 *  - `autoOpen`（评论只有 1~2 条回复时由调用方传 true）：挂载即展开并拉第 1 页；
 *  - 其余默认折叠、不请求；首次展开才拉第 1 页；收起保留已加载内容，再展开不重复请求；
 *  - 加载失败可在原位重试；用请求序号丢弃收起 / 重试 / 切页时迟到的响应。
 */

export interface CommentRepliesState {
    phase: 'idle' | 'loading' | 'ready' | 'error'
    /** phase === 'error' 时的失败原因 */
    error: string
    items: leafy.Plugin.SongComment[]
    /** 该评论的回复总数；插件未提供时为 null */
    total: number | null
    isEnd: boolean
    /** 下一次「查看更多回复」的页码 */
    nextPage: number
    loadingMore: boolean
    /** 「查看更多回复」失败原因；空串表示无错误 */
    moreError: string
}

const IDLE: CommentRepliesState = {
    phase: 'idle',
    error: '',
    items: [],
    total: null,
    isEnd: true,
    nextPage: 2,
    loadingMore: false,
    moreError: '',
}

export interface CommentRepliesController {
    expanded: boolean
    state: CommentRepliesState
    /** 展开 / 收起；首次展开或上次失败时自动拉第 1 页 */
    toggle: () => void
    /** 第 1 页失败后重试 */
    retry: () => void
    /** 追加下一页回复 */
    loadMore: () => void
}

function normalizeTotal(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.round(value)
        : null
}

export function useCommentReplies(
    song: leafy.Song | null,
    commentId: string,
    autoOpen = false,
): CommentRepliesController {
    const [expanded, setExpanded] = useState(autoOpen)
    const [state, setState] = useState<CommentRepliesState>(IDLE)
    const seqRef = useRef(0)
    // 供自动展开 effect 读最新阶段：已就绪/加载中/失败都不再自动触发，避免重复请求与失败循环
    const phaseRef = useRef(state.phase)
    phaseRef.current = state.phase

    // 卸载（切歌 / 切分类）后迟到的响应直接作废
    useEffect(() => {
        return () => {
            seqRef.current++
        }
    }, [])

    const loadFirst = useCallback(() => {
        if (!song || !commentId) return
        const seq = ++seqRef.current
        setState({ ...IDLE, phase: 'loading' })
        void fetchSongCommentReplies(song, commentId, 1, COMMENT_REPLY_PAGE_SIZE).then((res) => {
            if (seqRef.current !== seq) return
            if (!isOk(res)) {
                setState({ ...IDLE, phase: 'error', error: res.error })
                return
            }
            const page = res.value
            setState({
                phase: 'ready',
                error: '',
                items: Array.isArray(page.items) ? page.items : [],
                total: normalizeTotal(page.total),
                isEnd: page.isEnd !== false,
                nextPage: 2,
                loadingMore: false,
                moreError: '',
            })
        })
    }, [song, commentId])

    // 自动展开（1~2 条回复）：挂载后拉首屏；StrictMode 双跑时第二次因阶段已是 loading 跳过，
    // 即使都触发也由 fetchSongCommentReplies 的同页在途合并兜住
    useEffect(() => {
        if (!autoOpen || expanded === false) return
        if (phaseRef.current !== 'idle') return
        loadFirst()
    }, [autoOpen, expanded, loadFirst])

    const toggle = useCallback(() => {
        if (expanded) {
            setExpanded(false)
            return
        }
        setExpanded(true)
        // 已就绪（曾经展开过）直接复用；未拉过或上次失败才请求
        if (state.phase === 'idle' || state.phase === 'error') loadFirst()
    }, [expanded, state.phase, loadFirst])

    const retry = useCallback(() => {
        loadFirst()
    }, [loadFirst])

    const loadMore = useCallback(() => {
        if (!song || !expanded) return
        if (state.phase !== 'ready' || state.isEnd || state.loadingMore) return

        const pageNo = state.nextPage
        const seq = ++seqRef.current
        setState((prev) => ({ ...prev, loadingMore: true, moreError: '' }))
        void fetchSongCommentReplies(song, commentId, pageNo, COMMENT_REPLY_PAGE_SIZE).then((res) => {
            if (seqRef.current !== seq) return
            if (!isOk(res)) {
                setState((prev) => ({ ...prev, loadingMore: false, moreError: res.error }))
                return
            }
            const page = res.value
            setState((prev) => {
                const incoming = Array.isArray(page.items) ? page.items : []
                const seen = new Set(prev.items.map((c) => c.id))
                const fresh = incoming.filter((c) => !seen.has(c.id))
                return {
                    ...prev,
                    items: fresh.length > 0 ? [...prev.items, ...fresh] : prev.items,
                    total: normalizeTotal(page.total) ?? prev.total,
                    isEnd: page.isEnd !== false,
                    nextPage: pageNo + 1,
                    loadingMore: false,
                    moreError: '',
                }
            })
        })
    }, [song, commentId, expanded, state])

    return { expanded, state, toggle, retry, loadMore }
}
