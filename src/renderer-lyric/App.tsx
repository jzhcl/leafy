import { useMemo, type CSSProperties } from 'react'
import { buildDisplayLines } from '@renderer/features/lyrics/displayLines'
import { findLrcLineIndex } from '@renderer/features/lyrics/position'
import { useLyricChannel } from './useLyricChannel'
import { useLyricWindowStore } from './store'
import { useLyricInteraction } from './useLyricInteraction'
import { useMove } from './useMove'
import { Toolbar } from './components/Toolbar'
import { LyricView } from './components/LyricView'

/**
 * 桌面歌词窗。
 *
 * 歌词数据全部来自主窗推送，外观（字体 / 字号 / 颜色 / 行数 / 对齐 / 翻译）
 * 来自「桌面歌词设置」—— 以 CSS 变量挂在窗口根上，行渲染见 components/LyricView。
 *
 * 整窗可拖：主进程把「按住左键移动」翻译成窗口位移（见 `lyric_window.rs` 的 `desktopLyricWindow_startDrag`）。
 * 这条路上用不了 `-webkit-app-region: drag` —— 它把区域划成非客户区，
 * hover 和内部按钮会一起失效。代价是工具栏得自己把拖拽让开，见 useDragGate。
 *
 * 鼠标穿透：指针离开窗口就整窗穿透、指针回到歌词行上再取消，见 useMouseThrough。
 * 缩放：交给 Tauri 无边框窗的系统边缘热区（建窗时 resizable(true)）。
 * 窗口内容铺满整窗，边缘即缩放热区，无需自绘缩放区。
 */
export function App() {
    useLyricChannel()
    useMove()

    const song = useLyricWindowStore((s) => s.song)
    const parsed = useLyricWindowStore((s) => s.parsed)
    const timeMs = useLyricWindowStore((s) => s.timeMs)
    const playState = useLyricWindowStore((s) => s.playState)
    const settings = useLyricWindowStore((s) => s.settings)
    const { active, locked, toggleLock } = useLyricInteraction()

    // 显示行由产物压成；两个窗口用的是同一个纯函数，行结构必然同源
    const lines = useMemo(() => (parsed ? buildDisplayLines(parsed) : []), [parsed])
    const lineIndex = useMemo(() => findLrcLineIndex(lines, timeMs), [lines, timeMs])

    // 设置没到之前不注水
    const style = settings
        ? ({
              '--lyric-text': settings.colorPalette.played,
              '--lyric-text-dim': settings.colorPalette.unplayed,
              '--lyric-font-size': `${settings.font.size}px`,
              '--lyric-font-family': settings.font.family || undefined,
          } as CSSProperties)
        : undefined

    // 状态类由 useLyricInteraction 驱动：is-active 管底色/边界/工具栏一起亮，
    // is-locked 时底色恒不显（窗口只留一个解锁按钮浮着）
    const rootClass = ['lyric-window', active && 'is-active', locked && 'is-locked']
        .filter(Boolean)
        .join(' ')

    return (
        <div className={rootClass} style={style}>
            {/* 底色与边框画在内容层，边界与可交互区天然重合；画在外层时边框会落在
                content box 之外，和底色对不齐。 */}
            <div className="lyric-panel">
                <LyricView
                    lines={lines}
                    lineIndex={lineIndex}
                    isPlaying={playState === 'playing'}
                    songName={song?.name ?? ''}
                />
            </div>

            <Toolbar playState={playState} locked={locked} onToggleLock={toggleLock} visible={active}/>
        </div>
    )
}
