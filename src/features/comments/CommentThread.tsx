import { Icon } from '@renderer/components/Icon'
import { formatCount } from '@shared/format'
import { CommentItem } from './CommentItem'
import { useCommentReplies } from './useCommentReplies'

interface CommentThreadProps {
    song: leafy.Song | null
    /** 顶层评论（replyCount > 2 时显示折叠开关；1~2 条回复直接展开） */
    comment: leafy.Plugin.SongComment
}

/**
 * 一条顶层评论 + 其回复楼层。
 *
 * - 回复 1~2 条：直接展开显示子评论（不显示「查看 N 条回复」开关）；
 * - 回复超过 2 条：保持折叠，显示「查看 N 条回复」开关，展开后每页 10 条、底部「查看更多回复」；
 * - 子评论缩进展示，回复楼主不显示前缀，回复同楼其他回复显示「回复 @昵称：」。
 */
export function CommentThread({ song, comment }: CommentThreadProps) {
    const replyCount =
        typeof comment.replyCount === 'number' && Number.isFinite(comment.replyCount) && comment.replyCount > 0
            ? Math.round(comment.replyCount)
            : 0
    /** 1~2 条回复直接展开；超过 2 条保持折叠 */
    const autoExpand = replyCount > 0 && replyCount <= 2
    const collapsible = replyCount > 2
    const replies = useCommentReplies(song, comment.id, autoExpand)

    return (
        <div className="play-comment-thread">
            <CommentItem comment={comment}/>

            {(replyCount > 0 || replies.expanded) && (
                <div className="play-comment-replies">
                    {collapsible && (
                        <button
                            type="button"
                            className="play-comment-replies-toggle"
                            aria-expanded={replies.expanded}
                            onClick={replies.toggle}
                        >
                            <span>{replies.expanded ? '收起回复' : `查看 ${formatCount(replyCount) || replyCount} 条回复`}</span>
                            <Icon name="chevron-down" size={12} className={replies.expanded ? 'is-open' : undefined}/>
                        </button>
                    )}

                    {replies.expanded && (
                        <div className="play-comment-reply-list">
                            {(replies.state.phase === 'idle' || replies.state.phase === 'loading') && (
                                <div className="play-comment-replies-state">回复加载中…</div>
                            )}

                            {replies.state.phase === 'error' && (
                                <div className="play-comment-replies-state">
                                    <span className="play-comment-replies-state-text" title={replies.state.error}>
                                        回复加载失败
                                    </span>
                                    <button
                                        type="button"
                                        className="play-comment-replies-action"
                                        onClick={replies.retry}
                                    >
                                        重试
                                    </button>
                                </div>
                            )}

                            {replies.state.phase === 'ready' && (
                                replies.state.items.length === 0 ? (
                                    <div className="play-comment-replies-state">暂无回复</div>
                                ) : (
                                    <>
                                        {replies.state.items.map((reply, i) => (
                                            <CommentItem
                                                key={reply.id || `${comment.id}-reply-${i}`}
                                                comment={reply}
                                                rootId={comment.id}
                                                compact
                                            />
                                        ))}

                                        {replies.state.loadingMore ? (
                                            <div className="play-comment-replies-state">加载中…</div>
                                        ) : replies.state.moreError ? (
                                            <div className="play-comment-replies-state">
                                                <span
                                                    className="play-comment-replies-state-text"
                                                    title={replies.state.moreError}
                                                >
                                                    加载失败
                                                </span>
                                                <button
                                                    type="button"
                                                    className="play-comment-replies-action"
                                                    onClick={replies.loadMore}
                                                >
                                                    重试
                                                </button>
                                            </div>
                                        ) : !replies.state.isEnd ? (
                                            <button
                                                type="button"
                                                className="play-comment-replies-more"
                                                onClick={replies.loadMore}
                                            >
                                                查看更多回复
                                            </button>
                                        ) : null}
                                    </>
                                )
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    )
}
