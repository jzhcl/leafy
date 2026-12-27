import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { formatCount } from '@shared/format'
import { useInView } from '@renderer/hooks/useInView'
import { useStretchUnderline } from '@renderer/hooks/useStretchUnderline'
import { COMMENT_TAB_LABEL, commentTabs, type CommentTab } from './commentService'
import { CommentThread } from './CommentThread'
import { useSongComments } from './useSongComments'

/** 骨架屏占位条数 */
const SKELETON_ROWS = 20
/** 触底判定提前量：距底部 80px 内即算到底，避免真的滑到最后一像素才请求 */
const LOAD_MORE_ROOT_MARGIN = '0px 0px 80px 0px'

interface CommentPanelProps {
    song: leafy.Song | null
    /** 返回歌词（面板右上角；与评论入口按钮切换等效） */
    onClose: () => void
}

/**
 * 播放详情页右栏的评论面板（与歌词共用右栏，互斥显示）。
 *
 * 分类页签（精彩评论 / 近期热评 / 全部评论）都由插件声明的命令 + 首页是否有内容决定；
 * 每个分类独立分页：首屏之后底部显示「查看更多」按钮，首次加载下一页必须点击该按钮；
 * 点击触发过下一页后（`tabState.autoLoad = true`），改由 IntersectionObserver 监听列表尾部
 * 哨兵（root = 面板滚动容器）触底自动加载——与搜索页触底加载同一套 `useInView` 机制
 * （`reobserveOn: list.length` 让内容不足一屏时也能续拉）。该状态不跨歌曲共享，切歌即回到需点击态。
 */
export function CommentPanel({ song, onClose }: CommentPanelProps) {
    const { state, retry, loadMore } = useSongComments(song)
    const [picked, setPicked] = useState<CommentTab | null>(null)
    const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null)
    const sentinelRef = useRef<HTMLDivElement | null>(null)
    const songId = song?.id ?? ''
    const ready = state?.phase === 'ready'

    // 切歌：分类回到自动选择（按新歌实际可用的分类决定）
    useEffect(() => {
        setPicked(null)
    }, [songId])

    const tabs = useMemo<CommentTab[]>(() => (ready && state ? commentTabs(state.tabs) : []), [ready, state])
    const tab: CommentTab = picked && tabs.includes(picked) ? picked : (tabs[0] ?? 'all')
    const tabState = ready && state ? state.tabs[tab] : undefined
    const list = tabState?.items ?? []
    // 下划线指示条跟着选中分类走
    const { wrapRef: tabsWrapRef, lineRef: tabsLineRef } = useStretchUnderline<HTMLDivElement>(tab, '.play-comments-tab.is-active')

    // 换歌 / 切分类：滚动回到顶部。
    // ⚠️ 必须声明在 useInView 之前：切分类时先复位 scrollTop，再重建观察器，
    // 否则新页签的底部哨兵可能在旧的滚到底位置被立即判定相交、误触自动加载下一页。
    useEffect(() => {
        bodyEl?.scrollTo({ top: 0 })
    }, [songId, tab, bodyEl])

    // 触底自动加载只在「该分类已经点击触发过下一页」之后才生效：
    // 首屏刚加载完时 autoLoad 为 false，此时滚动到底不触发，必须点底部「查看更多」。
    // autoLoad 存在各分类的 tabState 里，随首屏重建（切歌 / 重试 / 重开面板）归零，不跨歌共享。
    const canAutoLoad =
        ready &&
        list.length > 0 &&
        !!tabState &&
        tabState.autoLoad &&
        !tabState.isEnd &&
        !tabState.loadingMore &&
        !tabState.moreError
    const requestMore = useCallback(() => {
        loadMore(tab)
    }, [loadMore, tab])
    useInView(sentinelRef, requestMore, {
        root: bodyEl,
        rootMargin: LOAD_MORE_ROOT_MARGIN,
        disabled: !canAutoLoad,
        reobserveOn: list.length,
    })

    let body: ReactNode
    if (!state || state.phase === 'loading') {
        body = <CommentsSkeleton/>
    } else if (state.phase === 'error') {
        body = (
            <div className="play-comments-state">
                <span className="play-comments-state-text">评论加载失败</span>
                {state.error && <span className="play-comments-state-detail">{state.error}</span>}
                <button type="button" className="play-comments-action" onClick={retry}>重试</button>
            </div>
        )
    } else if (list.length === 0) {
        body = <div className="play-comments-empty">暂无评论</div>
    } else {
        body = (
            <>
                <div className="play-comments-list">
                    {list.map((c, i) => (
                        <CommentThread
                            key={`${songId}:${tab}:${c.id || i}`}
                            song={song}
                            comment={c}
                        />
                    ))}
                </div>
                <div className="play-comments-foot">
                    {tabState?.loadingMore ? (
                        <span>加载中…</span>
                    ) : tabState?.moreError ? (
                        <>
                            <span className="play-comments-foot-error">加载失败：{tabState.moreError}</span>
                            <button type="button" className="play-comments-action" onClick={requestMore}>
                                重试
                            </button>
                        </>
                    ) : tabState?.isEnd ? (
                        <span>没有更多评论了</span>
                    ) : (
                        <button type="button" className="play-comments-more" onClick={requestMore}>
                            查看更多
                        </button>
                    )}
                </div>
                {/* 触底哨兵：仅在点击触发过下一页（autoLoad）后由 useInView 接入观察，滚到底自动续拉；失败态撤掉哨兵，交给「重试」按钮 */}
                {!tabState?.isEnd && !tabState?.moreError && (
                    <div className="play-comments-sentinel" ref={sentinelRef} aria-hidden="true"/>
                )}
            </>
        )
    }

    const total = state?.tabs.all?.total ?? null
    return (
        <section className="play-comments" aria-label="评论">
            <header className="play-comments-head">
                <h2 className="play-comments-title">
                    <span>评论</span>
                    {typeof total === 'number' && (
                        <span className="play-comments-total">{formatCount(total)}</span>
                    )}
                </h2>
                {tabs.length > 1 && (
                    <div className="play-comments-tabs" role="tablist" aria-label="评论分类" ref={tabsWrapRef}>
                        {tabs.map((t) => (
                            <button
                                key={t}
                                type="button"
                                role="tab"
                                aria-selected={tab === t}
                                className={`play-comments-tab${tab === t ? ' is-active' : ''}`}
                                onClick={() => setPicked(t)}
                            >
                                {COMMENT_TAB_LABEL[t]}
                            </button>
                        ))}
                        <span className="play-comments-underline" ref={tabsLineRef} aria-hidden="true"/>
                    </div>
                )}
                <button type="button" className="play-comments-close" onClick={onClose}>
                    返回歌词
                </button>
            </header>
            <div className="play-comments-body" ref={setBodyEl}>
                {body}
            </div>
        </section>
    )
}

/** 首屏 / 切歌时的评论骨架屏 */
function CommentsSkeleton() {
    return (
        <div className="play-comments-skeleton" role="status" aria-label="正在加载评论">
            {Array.from({ length: SKELETON_ROWS }, (_, i) => (
                <div className="play-comment play-comment--skeleton" key={i} aria-hidden="true">
                    <span className="play-comment-avatar play-skeleton"/>
                    <div className="play-comment-main">
                        <span className="play-skeleton play-skeleton-line play-skeleton-line--nick"/>
                        <span className="play-skeleton play-skeleton-line"/>
                        <span className="play-skeleton play-skeleton-line play-skeleton-line--short"/>
                    </div>
                </div>
            ))}
        </div>
    )
}
