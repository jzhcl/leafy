import { Icon } from '@renderer/components/Icon'
import { formatCommentBadge } from './commentFormat'
import { useCommentCapability } from './useCommentCapability'
import { useSongCommentCount } from './useSongCommentCount'

interface SongCommentButtonProps {
    song: leafy.Song | null | undefined
    /** 评论面板是否处于展开态（高亮） */
    active: boolean
    onToggle: () => void
}

/**
 * 播放详情页的评论入口：喜欢按钮左侧的 chat-dots 图标按钮，
 * 评论数以徽标形式贴在图标右上角（<999 显具体数字；999+ / 1w+ / 10w+）。
 *
 * 仅当歌曲所属插件声明并启用了 getSongComments 才出现（本地歌曲自然没有）；
 * 数字来自 getSongCommentCount，切歌立即刷新，加载中或失败只显示图标、不出徽标。
 */
export function SongCommentButton({ song, active, onToggle }: SongCommentButtonProps) {
    const can = useCommentCapability(song?.pluginId)
    const count = useSongCommentCount(song, can.panel && can.count)
    if (!song || !can.panel) return null

    const badge = count !== null ? formatCommentBadge(count) : ''
    return (
        <button
            className={`play-button play-comment-btn${badge ? ' has-badge' : ''}${active ? ' is-active' : ''}`}
            type="button"
            title={count !== null ? `评论（${count} 条）` : '评论'}
            aria-label={count !== null ? `评论，共 ${count} 条` : '评论'}
            aria-pressed={active}
            onClick={onToggle}
        >
            <Icon name="comment" size={18}/>
            {badge && <span className="play-comment-badge" aria-hidden="true">{badge}</span>}
        </button>
    )
}
