import { useLayoutEffect, useRef } from 'react'
import { usePlayerStore } from '@renderer/store'
import { KaraokeLine } from '@renderer/features/lyrics/KaraokeLine'
import { useLyricView } from '@renderer/features/lyrics/useLyricView'
import { useLyricAutoScroll } from './useLyricAutoScroll'

/**
 * 歌词列表渲染策略。
 *
 * 只做「把内核给的显示行排成一份可滚动的列表」：LRC 整行高亮、KRC 逐字展开、翻译行、
 * 点行跳转、自动居中。与列表无关的东西（数据从哪来、哪种模式、索引怎么算）一律不在这里。
 *
 * 每行带 `data-d` = 与当前行的距离（钳在 3）。样式侧按距离做
 * 「字号 + 亮度」双重递减（取自样例 ref3）。刻意不在这里算字号：列表只给数据。
 * ⚠️ 递减用 `transform: scale()` 而不是 `font-size`：后者会改变行高，
 * 当前行一动整个列表就跟着回流、自动居中的锚点也会抖。
 *
 * 换歌过渡：与唱盘/封面同一条时间线 —— 真实歌 id（songKey）一变旧词立刻淡出下沉；
 * 等唱盘归正、放行新歌 id（shownKey 追上 songKey）时，新词再淡入上浮并复位滚动。
 * 等待期间展示的是上一首的歌词快照（store 此时已被清空并开始加载新歌歌词）。
 */

/** 距离超过这个值就不再细分（更远的行长得一样，省掉无意义的选择器分支） */
const MAX_DISTANCE = 3

interface LyricScrollListProps {
    /** 真实当前歌曲 id：一变（用户切歌）旧歌词就开始退场 */
    songKey: string
    /** 唱盘归正后放行的歌曲 id：追上 songKey 时新歌词入场 */
    shownKey: string
}

type LyricView = ReturnType<typeof useLyricView>

interface ShownSnapshot {
    key: string
    mode: LyricView['mode']
    lines: LyricView['lines']
    activeIndex: number
}

export function LyricScrollList({ songKey, shownKey }: LyricScrollListProps) {
    const { mode, lines, activeIndex, seekToLine } = useLyricView()
    const isPlaying = usePlayerStore((s) => s.state === 'playing')

    const scrollRef = useRef<HTMLDivElement | null>(null)
    const lineRefs = useRef<(HTMLDivElement | null)[]>([])

    // 尚未放行（shownKey 落后于 songKey）时冻结上一首的快照；放行后持续跟随实时歌词
    const waiting = shownKey !== songKey
    const lastShownRef = useRef<ShownSnapshot>({ key: songKey, mode, lines, activeIndex })
    useLayoutEffect(() => {
        if (!waiting) lastShownRef.current = { key: songKey, mode, lines, activeIndex }
    })
    const view = waiting ? lastShownRef.current : { key: songKey, mode, lines, activeIndex }
    // 空态与有词之间也走一次入场（歌词异步加载完成时不会硬切）
    const contentKey = `${view.key}:${view.mode === 'none' ? 'empty' : 'lines'}`

    const { onWheel, onMouseLeave } = useLyricAutoScroll({
        scrollRef,
        lineRefs,
        activeIndex: view.activeIndex,
        total: view.lines.length,
        isPlaying: isPlaying && !waiting,
        resetKey: view.key,
    })

    return (
        <div
            className={`play-lyric${view.mode === 'none' ? ' play-lyric--empty' : ''}${waiting ? ' is-leaving' : ''}`}
            ref={scrollRef}
            onWheel={onWheel}
            onMouseLeave={onMouseLeave}
        >
            {view.mode === 'none' ? (
                <div className="play-lyric-content" key={contentKey}>
                    <span>暂无歌词</span>
                </div>
            ) : (
                <>
                    {/* 上下留白在内容容器之外：百分比高度相对滚动容器（内容容器高度由行数决定，撑不出百分比） */}
                    <div className="play-lyric-spacer play-lyric-spacer--top"/>

                    <div className="play-lyric-content" key={contentKey}>
                        {view.lines.map((line, i) => (
                            <div
                                key={i}
                                ref={(el) => {
                                    lineRefs.current[i] = el
                                }}
                                className={`play-lyric-line${i === view.activeIndex ? ' is-active' : ''}`}
                                data-d={Math.min(Math.abs(i - view.activeIndex), MAX_DISTANCE)}
                                onClick={() => {
                                    if (!waiting) seekToLine(i)
                                }}
                            >
                                {line.words && i === view.activeIndex ? (
                                    <KaraokeLine words={line.words} isPlaying={isPlaying && !waiting}/>
                                ) : (
                                    // 无词行用全角空格占位，保住行高，也让它能被点到（间奏也要能跳）
                                    <span className="play-lyric-text">{line.text || '\u3000'}</span>
                                )}

                                {line.translation ? <p className="play-lyric-translation">{line.translation}</p> : null}
                            </div>
                        ))}
                    </div>

                    <div className="play-lyric-spacer play-lyric-spacer--bottom"/>
                </>
            )}
        </div>
    )
}
