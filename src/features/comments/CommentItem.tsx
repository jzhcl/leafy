import { useState } from 'react'
import { formatDate, formatCount } from '@shared/format'
import { Icon } from '@renderer/components/Icon'
import { formatCommentTime } from './commentFormat'

/** 毫秒时间戳可被 Date 正常解析的上限 */
const MAX_TIME_MS = 8.64e15

interface CommentItemProps {
    comment: leafy.Plugin.SongComment
    /**
     * 所属顶层评论 id（仅嵌套回复传入）：
     * 回复楼主的 replyTo.id === rootId，不显示「回复 @楼主」；回复同楼其他回复才显示前缀。
     */
    rootId?: string
    /** 子评论（楼层回复）紧凑样式 */
    compact?: boolean
}

/**
 * 单条评论：头像 + 昵称 + 时间 + 正文（回复同楼他人时带「回复 @xxx」前缀）+ 点赞数。
 * 插件若返回 images（图片评论）当前不渲染，契约已预留。
 */
export function CommentItem({ comment, rootId, compact = false }: CommentItemProps) {
    const [avatarFailed, setAvatarFailed] = useState(false)
    const nickname = comment.user?.nickname?.trim() || '匿名用户'
    const content = (comment.content ?? '').trim()
    const avatar = comment.user?.avatar?.trim() ?? ''
    const time = Number(comment.createdAt)
    const validTime = Number.isFinite(time) && time > 0 && time <= MAX_TIME_MS
    const liked =
        typeof comment.likedCount === 'number' && Number.isFinite(comment.likedCount) && comment.likedCount > 0
            ? comment.likedCount
            : null
    const replyTo = comment.replyTo
    const replyNick = replyTo?.nickname?.trim() ?? ''
    // 直接回复楼主不重复「回复 @楼主」，回复同楼其他回复才显示
    const showReplyTo = replyNick.length > 0 && replyTo?.id !== rootId

    return (
        <article className={`play-comment${compact ? ' play-comment--reply' : ''}`}>
            {avatar && !avatarFailed ? (
                <img
                    className="play-comment-avatar"
                    src={avatar}
                    alt=""
                    loading="lazy"
                    draggable={false}
                    onError={() => setAvatarFailed(true)}
                />
            ) : (
                <span className="play-comment-avatar play-comment-avatar--fallback" aria-hidden="true">
                    {nickname.slice(0, 1)}
                </span>
            )}
            <div className="play-comment-main">
                <div className="play-comment-head">
                    <span className="play-comment-nick ellipsis" title={nickname}>{nickname}</span>
                    {liked !== null && (
                        <span className="play-comment-like" title={`${liked} 个赞`}>
                            <Icon name="heart" size={12}/>
                            <span>{formatCount(liked)}</span>
                        </span>
                    )}
                    {validTime && (
                        <time
                            className="play-comment-time"
                            dateTime={new Date(time).toISOString()}
                            title={formatDate(time, 'YYYY-MM-DD HH:mm')}
                        >
                            {formatCommentTime(time)}
                        </time>
                    )}
                </div>
                <p className="play-comment-content">
                    {showReplyTo ? <span className="play-comment-reply">回复 @{replyNick}：</span> : null}
                    {content}
                </p>
            </div>
        </article>
    )
}
