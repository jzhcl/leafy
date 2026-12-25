import { useEffect, useState } from 'react'
import { fetchCommentCount, peekCommentCount } from './commentService'

/**
 * 当前歌曲的评论数。切歌即请求（入口可见且插件声明了计数命令时），成功进内存缓存。
 *
 * 结果按 songId 对号入座：切歌后的首帧就算 state 里还攥着上一首的数字也不会挂错人；
 * 缓存命中时同一帧直接返回，不再闪一次「无数字」。
 */
export function useSongCommentCount(song: leafy.Song | null | undefined, enabled: boolean): number | null {
    const songId = song?.id ?? ''
    const [got, setGot] = useState<{ songId: string; count: number } | null>(null)

    useEffect(() => {
        if (!enabled || !song) return
        if (peekCommentCount(song.id) !== undefined) return
        let alive = true
        void fetchCommentCount(song).then((count) => {
            if (alive && count !== null) setGot({ songId: song.id, count })
        })
        return () => {
            alive = false
        }
        // 同一首歌对象换壳（喜欢状态等）不重新请求
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [songId, enabled])

    if (!enabled || !song) return null
    const cached = peekCommentCount(song.id)
    if (cached !== undefined) return cached
    return got && got.songId === songId ? got.count : null
}
