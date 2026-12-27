import { memo } from 'react'
import { LikeHeart } from '@renderer/components/LikeHeart'
import { burstHeart } from '@renderer/lib/motion'

/** 喜欢按钮 */
export interface LikeButtonProps<T> {
    /** 该行数据，原样回传给 onToggle */
    row: T
    isLiked: boolean
    onToggle: (row: T) => void
}

function LikeButtonImpl<T>({ row, isLiked, onToggle }: LikeButtonProps<T>) {
    return (
        <button
            className={`song-action song-action--like${isLiked ? ' is-active' : ''}`}
            type="button"
            title={isLiked ? '取消喜欢' : '喜欢'}
            onClick={(e) => {
                e.stopPropagation()
                // 只在「变成已喜欢」的那一下迸发；已喜欢的行挂载时不播
                if (!isLiked) burstHeart(e.currentTarget)
                onToggle(row)
            }}
        >
            <LikeHeart liked={isLiked} size={15}/>
        </button>
    )
}

export const LikeButton = memo(LikeButtonImpl) as typeof LikeButtonImpl
