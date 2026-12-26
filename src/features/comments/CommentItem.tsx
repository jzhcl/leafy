import { useLayoutEffect, useState } from 'react'
import { formatDate, formatCount } from '@shared/format'
import { Icon } from '@renderer/components/Icon'
import { ModalShell } from '@renderer/components/ui/Modal'
import { acquireModalDepth, releaseModalDepth } from '@renderer/lib/modalDepth'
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

/** 一条评论媒体：普通配图（可放大）或贴图 / 表情（小图直出，不可点） */
interface CommentMedia {
    url: string
    sticker: boolean
}

/** 只收 http(s) 地址并去重；脏数据 / 非图片协议直接丢掉 */
function commentMedia(images: leafy.Plugin.SongCommentImage[] | undefined): CommentMedia[] {
    if (!Array.isArray(images)) return []
    const out: CommentMedia[] = []
    for (const image of images) {
        const url = typeof image?.url === 'string' ? image.url.trim() : ''
        if (!/^https?:\/\//i.test(url) || out.some((item) => item.url === url)) continue
        out.push({ url, sticker: image.sticker === true })
    }
    return out
}

/**
 * 评论附图。
 *  - 普通配图：方形缩略图（多图自动换行）+ 点击打开裸图预览（ModalShell 只渲染图片，无标题 / 底板 / 内边距）；
 *  - 贴图 / 表情（sticker）：按原图比例小尺寸直出，不裁剪、不提供点击放大 —— 源图只有 160~300px，
 *    放大只会发糊，它是正文的替代内容而不是可细看的照片。
 *
 * 单张加载失败只剔除那一条，全部失败时整组消失 —— 不留破图占位。
 * `referrerPolicy="no-referrer"`：图床在第三方域名，不把播放器页面地址带过去（也避免热链拦截）。
 */
function CommentImages({ media }: { media: CommentMedia[] }) {
    const [failed, setFailed] = useState<string[]>([])
    const [preview, setPreview] = useState<string | null>(null)
    const previewOpen = preview !== null
    // 裸图预览同样要占一层 modal depth：默认 0 是插件层，会压不到播放详情浮层上
    const [depth, setDepth] = useState(0)
    useLayoutEffect(() => {
        if (!previewOpen) return
        const acquired = acquireModalDepth()
        setDepth(acquired)
        return () => releaseModalDepth(acquired)
    }, [previewOpen])

    const fail = (url: string) => setFailed((prev) => (prev.includes(url) ? prev : [...prev, url]))
    const visible = media.filter((item) => !failed.includes(item.url))
    if (visible.length === 0) return null
    const stickers = visible.filter((item) => item.sticker)
    const photos = visible.filter((item) => !item.sticker)

    return (
        <>
            {stickers.length > 0 && (
                <div className="play-comment-stickers">
                    {stickers.map((item) => (
                        <img
                            key={item.url}
                            className="play-comment-sticker"
                            src={item.url}
                            alt="表情"
                            loading="lazy"
                            decoding="async"
                            draggable={false}
                            referrerPolicy="no-referrer"
                            onError={() => fail(item.url)}
                        />
                    ))}
                </div>
            )}
            {photos.length > 0 && (
                <div className="play-comment-images">
                    {photos.map((item, i) => (
                        <button
                            key={item.url}
                            type="button"
                            className="play-comment-image"
                            aria-label={`查看评论图片 ${i + 1}`}
                            title="点击查看大图"
                            onClick={() => setPreview(item.url)}
                        >
                            <img
                                src={item.url}
                                alt=""
                                loading="lazy"
                                decoding="async"
                                draggable={false}
                                referrerPolicy="no-referrer"
                                onError={() => fail(item.url)}
                            />
                        </button>
                    ))}
                </div>
            )}
            <ModalShell
                open={previewOpen}
                onOpenChange={(open) => {
                    if (!open) setPreview(null)
                }}
                className="play-comment-image-modal"
                contentLabel="图片预览"
                maskClosable
                depth={depth}
            >
                {preview && (
                    <img
                        className="play-comment-image-preview"
                        src={preview}
                        alt="评论图片"
                        draggable={false}
                        referrerPolicy="no-referrer"
                    />
                )}
            </ModalShell>
        </>
    )
}

/**
 * 单条评论：头像 + 昵称 + 时间 + 正文（回复同楼他人时带「回复 @xxx」前缀）+ 点赞数 + 附图。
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
    const media = commentMedia(comment.images)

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
                {media.length > 0 && <CommentImages media={media}/>}
            </div>
        </article>
    )
}
