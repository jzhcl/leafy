import { useMemo, type KeyboardEvent, type MouseEvent } from 'react'
import * as CtxMenu from '@radix-ui/react-context-menu'
import { Cover } from '@renderer/components/ui/Cover'
import { ContextMenu } from '@renderer/components/ContextMenu'
import { Icon } from '@renderer/components/Icon'
import { flyToQueueButton } from '@renderer/lib/motion'
import { queueEntryKey, songKey } from '@renderer/features/song/songKey'
import { SongSingerLine } from '@renderer/features/song/row'
import { player } from '@renderer/features/player/player'
import { useQueueStore } from '@renderer/store'
import { RecommendSongMenu, stripRecommendExtras } from './RecommendSongMenu'

/**
 * 推荐歌曲区的双列紧凑网格（每日推荐 / 新歌推荐共用）。
 *
 * 每格：封面 + 歌名 + 歌手行（VIP / 原唱标签 + 歌手）+ 可选推荐原因 + 右侧图标按钮。
 */
export interface RecommendSongGridProps {
    songs: readonly leafy.Plugin.RecommendSongItem[]
    /** 是否显示推荐原因（每日推荐区显示在歌手行尾；默认不显示） */
    showReason?: boolean
}

export function RecommendSongGrid({ songs, showReason }: RecommendSongGridProps) {
    // 队列成员变化（加入 / 移除 / 清空）→ 已入队的卡片不再显示添加按钮
    const queue = useQueueStore((s) => s.queue)
    const queuedKeys = useMemo(() => new Set(queue.map(queueEntryKey)), [queue])

    const playSong = (song: leafy.Plugin.RecommendSongItem) => {
        // 剥掉 reason / tags 再入队：队列项落库不能带非 Song 字段
        void player.playAfterCurrent([stripRecommendExtras(song)])
    }

    // 与右键菜单「添加到队列」同语义：插到当前曲之后
    const addToQueue = (song: leafy.Plugin.RecommendSongItem, btn: HTMLButtonElement, key: string) => {
        // 先取按钮原位并放飞克隆体，再加队列
        flyToQueueButton(btn, key)
        player.addToQueue([stripRecommendExtras(song)])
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
                const queued = queuedKeys.has(key)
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
                                <Cover pic={song.pic} className="recommend-song-cover" lazy placeholder="skeleton"/>
                                <span className="recommend-song-info">
                                    <span className="recommend-song-name ellipsis">{song.name}</span>
                                    <SongSingerLine
                                        singer={song.singer}
                                        meta={song.meta}
                                        showQuality={false}
                                        className="song-singers recommend-song-singer"
                                        emptySingerText="未知歌手"
                                    />
                                </span>
                                {showReason && song.reason ? (
                                    <span className="recommend-song-side">
                                        <span className="recommend-song-reason ellipsis" title={song.reason}>
                                            {song.reason}
                                        </span>
                                    </span>
                                ) : null}
                                <span
                                    className="recommend-song-actions"
                                    onDoubleClick={(e) => e.stopPropagation()}
                                >
                                    {/* 已入队只隐藏、不销毁：保留 28px 槽位，相邻「更多」位置不漂移 */}
                                    <button
                                        type="button"
                                        className={`recommend-song-action${queued ? ' is-queued' : ''}`}
                                        title="添加到播放队列"
                                        aria-label="添加到播放队列"
                                        aria-hidden={queued || undefined}
                                        tabIndex={queued ? -1 : undefined}
                                        onClick={(e) => {
                                            e.stopPropagation()
                                            addToQueue(song, e.currentTarget, key)
                                        }}
                                    >
                                        <Icon name="add" size={16}/>
                                    </button>
                                    <button
                                        type="button"
                                        className="recommend-song-action"
                                        title="更多"
                                        aria-label="更多"
                                        onClick={openMore}
                                    >
                                        <Icon name="more" size={16}/>
                                    </button>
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
