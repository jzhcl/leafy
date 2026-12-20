import type { KeyboardEvent, MouseEvent } from 'react'
import * as CtxMenu from '@radix-ui/react-context-menu'
import { Cover } from '@renderer/components/ui/Cover'
import { ContextMenu } from '@renderer/components/ContextMenu'
import { Icon } from '@renderer/components/Icon'
import { formatPlayTime } from '@shared/format'
import { LP_EVENT } from '@shared/event'
import { isOk } from '@shared/result'
import { useEvent } from '@renderer/hooks/useEvent'
import { useExistingBackfill } from '@renderer/features/search/useExistingBackfill'
import { songKey } from '@renderer/features/song/songKey'
import { ensureSong } from '@renderer/features/song/songIngest'
import { toggleSongLike } from '@renderer/features/song/songActions'
import { SongSingerLine } from '@renderer/features/song/row'
import { player } from '@renderer/features/player/player'
import { RecommendSongMenu, stripRecommendExtras } from './RecommendSongMenu'

/**
 * 推荐歌曲区的双列紧凑网格（每日推荐 / 新歌推荐共用）。
 *
 * 每格：封面 + 歌名 + 歌手行（音质 / VIP / 原唱标签 + 歌手）+ 可选推荐原因 + 右侧时长/操作。
 * 悬停时右侧浮出操作（播放 / 喜欢 / 更多），双击卡片起播（单击不播放）。
 * 喜欢状态来自库内回填（与搜索页同源），未入库歌曲点喜欢时先 ensureSong 落库。
 */
export interface RecommendSongGridProps {
    songs: readonly leafy.Plugin.RecommendSongItem[]
    /** 回填缓存的重置键：换内容区 / 换来源时切换 */
    resetKey: string
    /** 是否显示推荐原因（每日推荐区显示在歌手行尾；默认不显示） */
    showReason?: boolean
}

export function RecommendSongGrid({ songs, resetKey, showReason }: RecommendSongGridProps) {
    const { map, patchLikeById } = useExistingBackfill(songs, resetKey)

    // 跨页同步喜欢状态：底栏 / 其他页面修改后，这里的红心跟着变
    useEvent(LP_EVENT['SONG.LIKED'], (payload) => {
        const id = (payload as { id?: string } | undefined)?.id
        if (id) patchLikeById(id, true)
    })
    useEvent(LP_EVENT['SONG.UNLIKED'], (payload) => {
        const id = (payload as { id?: string } | undefined)?.id
        if (id) patchLikeById(id, false)
    })

    const playSong = (song: leafy.Plugin.RecommendSongItem) => {
        // 剥掉 reason / tags 再入队：队列项落库不能带非 Song 字段
        void player.playAfterCurrent([stripRecommendExtras(song)])
    }

    const toggleLike = async (song: leafy.Plugin.RecommendSongItem) => {
        const existing = map.get(songKey(song.pluginId ?? '', song.pluginSongId))
        const r = await ensureSong(stripRecommendExtras(song), existing?.id)
        if (!isOk(r)) return
        await toggleSongLike(r.value)
    }

    // 「更多」按钮：往卡片上派发一次 contextmenu，复用 Radix 右键菜单的定位与锚点
    const openMore = (e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation()
        const rect = e.currentTarget.getBoundingClientRect()
        e.currentTarget.dispatchEvent(
            new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                view: window,
                clientX: rect.left,
                clientY: rect.bottom,
            }),
        )
    }

    const onCardKeyDown = (e: KeyboardEvent<HTMLDivElement>, song: leafy.Plugin.RecommendSongItem) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            playSong(song)
        }
    }

    return (
        <div className="recommend-song-grid">
            {songs.map((song) => {
                const key = songKey(song.pluginId ?? '', song.pluginSongId)
                const existing = map.get(key)
                const liked = existing?.isLiked ?? false
                return (
                    <CtxMenu.Root key={key} modal={false}>
                        <CtxMenu.Trigger asChild>
                            <div
                                className="recommend-song-card"
                                role="button"
                                tabIndex={0}
                                title={`${song.name}${song.singer ? ` - ${song.singer}` : ''}`}
                                onDoubleClick={() => playSong(song)}
                                onKeyDown={(e) => onCardKeyDown(e, song)}
                            >
                                <Cover pic={song.pic} className="recommend-song-cover" lazy/>
                                <span className="recommend-song-info">
                                    <span className="recommend-song-name ellipsis">{song.name}</span>
                                    <SongSingerLine
                                        singer={song.singer}
                                        meta={song.meta}
                                        className="song-singers recommend-song-singer"
                                        emptySingerText="未知歌手"
                                    />
                                </span>
                                <span className="recommend-song-side">
                                    {showReason && song.reason ? (
                                        <span className="recommend-song-reason ellipsis" title={song.reason}>
                                            {song.reason}
                                        </span>
                                    ) : null}
                                    <span className="recommend-song-duration">{formatPlayTime(song.duration)}</span>
                                    <span
                                        className="recommend-song-actions"
                                        onDoubleClick={(e) => e.stopPropagation()}
                                    >
                                        <button
                                            type="button"
                                            className="recommend-song-action"
                                            title="播放"
                                            aria-label="播放"
                                            onClick={(e) => {
                                                e.stopPropagation()
                                                playSong(song)
                                            }}
                                        >
                                            <Icon name="play" size={16}/>
                                        </button>
                                        <button
                                            type="button"
                                            className={`recommend-song-action${liked ? ' is-active' : ''}`}
                                            title={liked ? '取消喜欢' : '喜欢'}
                                            aria-label={liked ? '取消喜欢' : '喜欢'}
                                            onClick={(e) => {
                                                e.stopPropagation()
                                                void toggleLike(song)
                                            }}
                                        >
                                            <Icon name={liked ? 'heart-fill' : 'heart'} size={16}/>
                                        </button>
                                        <button
                                            type="button"
                                            className="recommend-song-action"
                                            title="更多"
                                            aria-label="更多"
                                            onClick={openMore}
                                        >
                                            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                                <circle cx="5" cy="12" r="1.7"/>
                                                <circle cx="12" cy="12" r="1.7"/>
                                                <circle cx="19" cy="12" r="1.7"/>
                                            </svg>
                                        </button>
                                    </span>
                                </span>
                            </div>
                        </CtxMenu.Trigger>
                        <CtxMenu.Portal>
                            <CtxMenu.Content
                                className="context-menu recommend-menu"
                                collisionPadding={14}
                                onFocusOutside={(e) => e.preventDefault()}
                            >
                                <ContextMenu.Inherit className="recommend-menu">
                                    <RecommendSongMenu songs={[song]}/>
                                </ContextMenu.Inherit>
                            </CtxMenu.Content>
                        </CtxMenu.Portal>
                    </CtxMenu.Root>
                )
            })}
        </div>
    )
}
