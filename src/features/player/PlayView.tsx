import { useCallback, useEffect, useState } from 'react'
import { formatPlayTime } from '@shared/format'
import type { IconName } from '@assets/icons'
import { Icon } from '@renderer/components/Icon'
import { LikeHeart } from '@renderer/components/LikeHeart'
import { burstHeart, nudgeSkip } from '@renderer/lib/motion'
import { Cover } from '@renderer/components/ui/Cover'
import { SwapCover } from '@renderer/components/ui/SwapCover'
import { Slider } from '@renderer/components/ui/Slider'
import { useCurrentSongLike } from '@renderer/features/song/useCurrentSongLike'
import { CommentPanel } from '@renderer/features/comments/CommentPanel'
import { SongCommentButton } from '@renderer/features/comments/SongCommentButton'
import { useCommentCapability } from '@renderer/features/comments/useCommentCapability'
import { usePlayerStore, useSettingsStore } from '@renderer/store'
import { LyricScrollList } from './LyricScrollList'
import { VolumeKnob } from './VolumeKnob'
import { useVinylSpin } from './useVinylSpin'
import { NEXT_MODE, player } from './player'
import { trialRangeSec } from './trial'

export interface PlayViewProps {
    /** 右栏是否切到评论面板（状态在 PlayOverlay：Esc 先收面板、再收浮层） */
    commentsOpen: boolean
    /** 评论入口按钮：展开 / 收起评论面板 */
    onToggleComments: () => void
}

/**
 * 播放详情页主体。
 *
 * 左栏 43% 从上到下依次是：唱盘 → 容器A（信息 + 评论入口 / 喜欢）→ 进度条 → 容器B（模式 | 上一首/播放/下一首 | 音量）；
 * 右栏 57% 在歌词列表与评论面板之间互斥切换（评论打开时整列换成评论区）。
 *
 * 层序即绘制顺序：`.play-bg` → `.play-veil` → `.play-body`。
 */
export function PlayView({ commentsOpen, onToggleComments }: PlayViewProps) {
    const currentSong = usePlayerStore((s) => s.currentSong)
    const currentTime = usePlayerStore((s) => s.currentTime)
    const duration = usePlayerStore((s) => s.duration)
    const currentTrial = usePlayerStore((s) => s.currentTrial)
    const playState = usePlayerStore((s) => s.state)
    const mode = useSettingsStore((s) => s.settings['player.mode'])
    const { isLiked, toggle: toggleLike } = useCurrentSongLike()
    // 当前歌曲所属插件不提供评论（如本地歌曲 / 未实现评论的插件）时入口不渲染、面板也不显示
    const canComment = useCommentCapability(currentSong?.pluginId).panel
    const showComments = commentsOpen && canComment

    // 拖拽中走本地草稿值、松手才 seek
    const [seeking, setSeeking] = useState<number | null>(null)
    const displayTime = seeking ?? currentTime
    const canSeek = !!currentSong && duration > 0 && playState !== 'loading'
    const isPlaying = playState === 'playing'

    // 切歌键：封面过渡靠它判断换没换歌
    const songKey = currentSong?.id ?? ''

    // 唱盘转速与唱臂角度：每帧推进角速度，见 useVinylSpin；换歌先归正盘面，settledKey 放行后再换图
    const { discRef, armRef, settledKey } = useVinylSpin(isPlaying, songKey)

    // 详情页三处封面（背景 / 色晕 / 圆窗）共用的「已放行」快照：等盘归正后再一起换；
    // 换图期间旧歌封面保持不动（唱盘带着旧图转正）
    const [shownTrack, setShownTrack] = useState<{ key: string; pic?: string }>(() => ({
        key: songKey,
        pic: currentSong?.pic,
    }))
    useEffect(() => {
        setShownTrack((prev) => {
            if (prev.key !== settledKey) return { key: settledKey, pic: currentSong?.pic }
            // 同一首：封面地址后到（占位 → 真图）原地补上
            if (settledKey === songKey && prev.pic !== currentSong?.pic) return { ...prev, pic: currentSong?.pic }
            return prev
        })
    }, [settledKey, songKey, currentSong?.pic])

    const toggleMode = useCallback(() => {
        player.setMode(NEXT_MODE[mode])
    }, [mode])

    const artist = currentSong?.singer || '未知艺术家'
    const subtitle = currentSong?.album ? `${artist} · ${currentSong.album}` : artist

    // 图标名与模式同名
    const modeIcon: IconName = mode
    const modeTitle = mode === 'single' ? '单曲循环' : mode === 'random' ? '随机播放' : '列表循环'

    return (
        <div className={`play-view${isPlaying ? ' is-playing' : ''}`}>
            {/* 背景层：封面放大 + 模糊。低清封面放大到满屏会糊成马赛克，blur 之后只剩色调做氛围。
                没有封面时整层不渲染，靠罩层的实色兜底。 */}
            {shownTrack.pic && (
                <div className="play-bg">
                    <SwapCover
                        swapKey={shownTrack.key}
                        pic={shownTrack.pic}
                        mode="fade"
                        className="play-bg-img"
                        wrapperClassName="play-bg-swap"
                    />
                </div>
            )}

            {/* 罩层：背景可能很亮也可能很暗，统一压一层才能保证文字一直是可读的 */}
            <div className="play-veil"/>

            <div className="play-body">
                <div className="play-left">
                    {/* 唱盘 + 唱臂 */}
                    <div className="play-disc-stage">
                        <div className="play-disc-wrap">
                            <div className="play-disc" ref={discRef}>
                                {/* 内环混色：圆窗外那一圈铺两层不同角度旋转的封面采样（重度模糊 + 径向遮罩），
                                    环的色调仍由封面决定，但读不出与封面同向的图样。 */}
                                <div className="play-disc-tint">
                                    {/* 色晕跟着封面走：盘归正后随封面一起淡换（两层采样图一起换），不滑 */}
                                    <SwapCover
                                        swapKey={shownTrack.key}
                                        pic={shownTrack.pic}
                                        mode="fade"
                                        wrapperClassName="play-disc-tint-swap"
                                        render={(p) => (
                                            <>
                                                <Cover pic={p} className="play-disc-tint-img"/>
                                                <Cover pic={p} className="play-disc-tint-img play-disc-tint-img--alt"/>
                                            </>
                                        )}
                                    />
                                </div>

                                <div className="play-disc-cover">
                                    {/* 圆窗里的封面：随盘转。先由唱盘把旧图转到正位，再换图 ——
                                        此时盘在正位，旧图滑走、新图从另一侧水平滑入 */}
                                    <SwapCover
                                        swapKey={shownTrack.key}
                                        pic={shownTrack.pic}
                                        className="play-disc-cover-img"
                                        wrapperClassName="play-disc-cover-swap"
                                    />
                                </div>
                            </div>

                            {/* 高光：与盘同格的兄弟层，不随盘旋转 */}
                            <div className="play-disc-sheen"/>
                        </div>

                        {/* 唱臂 */}
                        <svg className="play-disc-arm" viewBox="0 0 100 100" aria-hidden="true">
                            <g ref={armRef} transform="rotate(0 99 10)">
                                <line className="play-arm-bar" x1="99" y1="10" x2="100.4" y2="40"/>
                                <line className="play-arm-head" x1="100.4" y1="40" x2="101" y2="49"/>
                                <circle className="play-arm-needle" cx="101" cy="49" r="1.1"/>
                                <circle className="play-arm-weight" cx="98.7" cy="3" r="2.4"/>
                            </g>
                            <circle className="play-arm-base" cx="99" cy="10" r="5.4"/>
                            <circle className="play-arm-pin" cx="99" cy="10" r="1.8"/>
                        </svg>
                    </div>

                    {/* 容器A：左侧歌名 / 歌手·专辑，右侧评论入口（图标 + 评论数）与喜欢 */}
                    <div className="play-meta">
                        <div className="play-meta-text">
                            <span className="play-name ellipsis" title={currentSong?.name}>
                                {currentSong?.name ?? '未播放歌曲'}
                            </span>
                            <span className="play-sub ellipsis" title={subtitle}>
                                {subtitle}
                            </span>
                        </div>

                        <SongCommentButton song={currentSong} active={showComments} onToggle={onToggleComments}/>

                        <button
                            className={`play-button${isLiked ? ' is-active' : ''}`}
                            type="button"
                            title={isLiked ? '取消喜欢' : '喜欢'}
                            aria-label={isLiked ? '取消喜欢' : '喜欢'}
                            disabled={!currentSong}
                            onClick={(e) => {
                                if (!isLiked) burstHeart(e.currentTarget)
                                toggleLike()
                            }}
                        >
                            <LikeHeart liked={isLiked} size={16}/>
                        </button>
                    </div>

                    {/* 进度条 */}
                    <div className="play-timeline">
                        <span className="play-time">{formatPlayTime(displayTime)}</span>

                        <Slider
                            className="play-progress"
                            value={displayTime}
                            min={0}
                            max={duration > 0 ? duration : 1}
                            step={1}
                            disabled={!canSeek}
                            autoHideThumb
                            valueRange={currentTrial ? trialRangeSec(currentTrial) : undefined}
                            ariaLabel="播放进度"
                            onChange={(v) => {
                                if (canSeek) setSeeking(v)
                            }}
                            onCommit={(v) => {
                                if (!canSeek) return
                                player.seekTo(v)
                                setSeeking(null)
                            }}
                        />

                        <span className="play-time">{formatPlayTime(duration)}</span>
                    </div>

                    {/* 容器B：左 = 播放模式，中 = 上一首/播放暂停/下一首，右 = 音量旋钮 */}
                    <div className="play-controls">
                        <button
                            className="play-button"
                            type="button"
                            title={modeTitle}
                            aria-label={`播放模式：${modeTitle}`}
                            onClick={toggleMode}
                        >
                            <Icon name={modeIcon} size={16}/>
                        </button>

                        <div className="play-controls-center">
                            <button
                                className="play-button"
                                type="button"
                                title="上一首"
                                aria-label="上一首"
                                onClick={(e) => {
                                    nudgeSkip(e.currentTarget, -1)
                                    void player.playPrev()
                                }}
                            >
                                <Icon name="prev" size={18}/>
                            </button>

                            <button
                                className="play-button play-button--play"
                                type="button"
                                title={playState === 'loading' ? '加载中…' : isPlaying ? '暂停' : '播放'}
                                aria-label={playState === 'loading' ? '加载中' : isPlaying ? '暂停' : '播放'}
                                disabled={playState === 'loading'}
                                onClick={() => void player.togglePlay()}
                            >
                                <Icon name={isPlaying ? 'pause-fill' : 'play-fill'} size={20}/>
                            </button>

                            <button
                                className="play-button"
                                type="button"
                                title="下一首"
                                aria-label="下一首"
                                onClick={(e) => {
                                    nudgeSkip(e.currentTarget, 1)
                                    void player.playNext()
                                }}
                            >
                                <Icon name="next" size={18}/>
                            </button>
                        </div>

                        <VolumeKnob/>
                    </div>
                </div>

                <div className="play-lyric-col">
                    {showComments ? (
                        <CommentPanel song={currentSong} onClose={onToggleComments}/>
                    ) : (
                        <LyricScrollList songKey={songKey} shownKey={shownTrack.key}/>
                    )}
                </div>
            </div>
        </div>
    )
}
