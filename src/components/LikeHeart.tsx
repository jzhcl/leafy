import { Icon } from '@renderer/components/Icon'

export interface LikeHeartProps {
    liked: boolean
    /** 图标边长（px），默认 16 */
    size?: number
}

/**
 * 喜欢图标：描边心 + 实心心叠在同一格。
 *
 * 未喜欢时只有描边；变喜欢时实心从中心弹出，取消时快速收回。用两层叠放而不是换一个图标，
 * 才能有「长大的那一下」—— 换图标会直接跳变。
 */
export function LikeHeart({ liked, size = 16 }: LikeHeartProps) {
    return (
        <span
            className={`like-heart${liked ? ' is-liked' : ''}`}
            style={{ width: size, height: size }}
            aria-hidden="true"
        >
            <Icon name="heart" size={size} className="like-heart-outline"/>
            <Icon name="heart-fill" size={size} className="like-heart-fill"/>
        </span>
    )
}
