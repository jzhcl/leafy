import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type CSSProperties,
    type PointerEvent as ReactPointerEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
} from 'react'
import type { IconName } from '@assets/icons'
import { LP_EVENT } from '@shared/event'
import { formatPlayTime, qualityLabel, qualityShortLabel } from '@shared/format'
import { Icon } from '@renderer/components/Icon'
import { SwapCover } from '@renderer/components/ui/SwapCover'
import { RollingNumber } from '@renderer/components/ui/RollingNumber'
import { LikeHeart } from '@renderer/components/LikeHeart'
import { Popover } from '@renderer/components/ui/Popover'
import { invoke } from '@renderer/lib/ipc'
import { useNavigateTo } from '@renderer/hooks/useNavigateTo'
import { useCurrentSongLike } from '@renderer/features/song/useCurrentSongLike'
import { QueuePanel } from '@renderer/features/queue/QueuePanel'
import { useLyricView } from '@renderer/features/lyrics/useLyricView'
import { resolveActiveLineIndex } from '@renderer/features/lyrics/position'
import { useIsPlaying, usePlayOverlayStore, usePlayerStore, useQueueStore, useSettingsStore } from '@renderer/store'
import { NEXT_MODE, player, type QueueEntry } from '@renderer/features/player/player'
import { describeQualityGap, displayQuality } from '@renderer/features/player/resolveQuality'
import { trialRangeSec } from '@renderer/features/player/trial'
import { ALL_QUALITIES } from '@renderer/lib/constants'
import { rlog } from '@renderer/lib/log'
import { message } from '@renderer/lib/message'
import { burstHeart, nudgeSkip } from '@renderer/lib/motion'
import { SearchBox } from './components/SearchBox'

/**
 * 标题栏播放坞（player dock）。
 *
 * 底部播放控制栏整体并入标题栏：一个胶囊形浅白播放坞，坞的底边就是进度条（3px 色带）。
 * 坞内只保留四个按钮：喜欢、播放、播放队列、搜索；
 * 其余不常用的操作收进各自的悬停径向菜单：
 *  - 播放 → 上一首 / 下一首（单击仍是播放 / 暂停）
 *  - 播放队列 → 音质 / 播放模式 / 音量（单击仍是开合队列面板）
 *  - 搜索 → 桌面歌词 / 设置（单击仍是向左展开搜索框，盖住整条坞）
 *
 * 径向菜单在按钮下方扇形展开，子项 0 号最先弹出、收合时最后收回。
 * 点击任意径向项若会打开浮层（音质），径向会钉住直到浮层关闭。
 *
 * 进度交互仍是「拖拽中走本地草稿值、松手才 seek」：坞底是一条罩住底边色带的透明命中带，
 * 悬停 / 拖拽时显示圆点与时间气泡。
 */

/** 选到这些档位时提醒一句：普通音频输出下更高音质的收益有限、更耗流量 */
const HIGH_QUALITY_TIP = new Set<Quality>(['Hi-Res'])

/** 该提醒只弹一次 */
let highQualityTipShown = false

/** 搜索展开时做退场级联的元素个数（编号 0 = 离搜索按钮最近，先退先回） */
const DOCK_ITEM_COUNT = 5

/** 级联序号 → 退场/返场延迟用的 CSS 变量 */
const itemStyle = (i: number): CSSProperties =>
    ({ '--i': i, '--rev': DOCK_ITEM_COUNT - 1 - i } as CSSProperties)

/** 径向展开半径：上一首 / 下一首（2 项）48px；队列（5 项，扇面更宽、子项不重叠）66px */
const RADIAL_R2 = 48
const RADIAL_R5 = 66

/** 径向收起延迟：指针从触发钮滑到子项要穿过一段空隙，慢速移动也别让它提前收掉（原 170ms 偏短） */
const RADIAL_CLOSE_DELAY = 320

/**
 * 径向子项槽位的静态变量：扇形目标位移 + 入场 / 退场延迟。
 * 角度按屏幕坐标（y 轴朝下）：90° 正下方、>90° 偏左、<90° 偏右。
 * i 越小越先弹出（延迟 i*55ms），收合时反向依次收回。
 */
function radialSlot(i: number, angleDeg: number, radius: number, count: number): CSSProperties {
    const rad = (angleDeg * Math.PI) / 180
    return {
        '--tx': `${(Math.cos(rad) * radius).toFixed(2)}px`,
        '--ty': `${(Math.sin(rad) * radius).toFixed(2)}px`,
        '--in-delay': `${i * 55}ms`,
        '--out-delay': `${(count - 1 - i) * 55}ms`,
    } as CSSProperties
}

interface DockRadialProps {
    /** 触发按钮（就是坞里那枚常驻按钮） */
    trigger: ReactNode
    /** 禁用（如搜索框展开时）：立即取消展开并忽略悬停 */
    disabled?: boolean
    /** 钉住：子项打开的浮层还没关时，指针离开也不收径向 */
    pinned?: boolean
    className?: string
    style?: CSSProperties
    /** close：给子项用来在完成动作后立刻收起径向 */
    children: (close: () => void) => ReactNode
}

/**
 * 悬停展开的径向菜单外壳：只管开合与延迟，不管子项内容。
 * 触发按钮与子项层都包在同一个 .dock-radial 里，所以指针从按钮移到子项不算离开。
 */
function DockRadial({ trigger, disabled = false, pinned = false, className, style, children }: DockRadialProps) {
    const [open, setOpen] = useState(false)
    const hoverRef = useRef(false)
    const pinnedRef = useRef(pinned)
    pinnedRef.current = pinned
    const openTimer = useRef<number | null>(null)
    const closeTimer = useRef<number | null>(null)

    const clearTimers = useCallback(() => {
        if (openTimer.current !== null) window.clearTimeout(openTimer.current)
        if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
        openTimer.current = null
        closeTimer.current = null
    }, [])

    useEffect(() => clearTimers, [clearTimers])

    useEffect(() => {
        if (!disabled) return
        clearTimers()
        setOpen(false)
    }, [disabled, clearTimers])

    // 钉住状态解除（子项浮层关闭）且指针已经不在径向区域内 → 收合
    useEffect(() => {
        if (pinned || !open || hoverRef.current || disabled) return
        const t = window.setTimeout(() => setOpen(false), 120)
        return () => window.clearTimeout(t)
    }, [pinned, open, disabled])

    const close = useCallback(() => {
        clearTimers()
        setOpen(false)
    }, [clearTimers])

    const handleEnter = useCallback(() => {
        hoverRef.current = true
        clearTimers()
        if (disabled) return
        openTimer.current = window.setTimeout(() => setOpen(true), 90)
    }, [clearTimers, disabled])

    const handleLeave = useCallback(() => {
        hoverRef.current = false
        clearTimers()
        if (disabled || pinnedRef.current) return
        closeTimer.current = window.setTimeout(() => {
            if (!pinnedRef.current) setOpen(false)
        }, RADIAL_CLOSE_DELAY)
    }, [clearTimers, disabled])

    return (
        <span
            className={`dock-radial${className ? ` ${className}` : ''}`}
            style={style}
            data-open={open ? 'true' : 'false'}
            onMouseEnter={handleEnter}
            onMouseLeave={handleLeave}
        >
            {trigger}
            <span className="dock-radial-layer">{children(close)}</span>
        </span>
    )
}

/**
 * 播放坞的「当前音质」径向项：圆形按钮显示短标签，点开是音质面板。
 * 内容按「事实 → 算出 → 设置」三级取（见 `displayQuality`）；面板改的是全局首选音质。
 */
function QualityPanel({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
    const currentSong = usePlayerStore((s) => s.currentSong)
    const playbackQuality = usePlayerStore((s) => s.currentPlaybackQuality)
    const preferred = useSettingsStore((s) => s.settings['player.preferredQuality'])
    const anchorRef = useRef<HTMLButtonElement>(null)
    const [open, setOpen] = useState(false)
    const [switching, setSwitching] = useState<Quality | null>(null)
    const busyRef = useRef(false)

    // 父级据此钉住队列径向：面板开着时径向不收
    useEffect(() => {
        onOpenChange?.(open)
    }, [open, onOpenChange])

    // 事实（引擎已装载的档）→ 有歌时按首选算出的档 → 无歌时的全局首选
    const shown = displayQuality(currentSong, playbackQuality, preferred)
    const supported = new Set((currentSong?.supportQualities ?? []).map((q) => q.type))
    // 事实区只在引擎真的装载过流时才陈述 —— 未装载时 store 里是 null
    const fact = playbackQuality
    const hint = currentSong ? describeQualityGap(currentSong, preferred) : null

    /**
     * 选档：先写全局偏好（面板才是「设置」的入口），再让播放引擎按新偏好对当前歌重取一次流
     */
    const choose = async (quality: Quality): Promise<void> => {
        if (busyRef.current || quality === preferred) return
        busyRef.current = true
        setSwitching(quality)
        try {
            useSettingsStore.getState().setSetting('player.preferredQuality', quality)
            rlog.info(`[player] 播放坞切换首选音质 ${preferred} → ${quality}`)
            await player.reload()
            if (HIGH_QUALITY_TIP.has(quality) && !highQualityTipShown) {
                highQualityTipShown = true
                message.info('较高音质的听感提升有限，还会更耗流量，建议选择SQ及以下的音质', 5000)
            }
        } finally {
            busyRef.current = false
            setSwitching(null)
        }
    }

    return (
        <Popover
            open={open}
            onOpenChange={setOpen}
            side="bottom"
            sideOffset={12}
            autoFocus={false}
            anchorRef={anchorRef}
            arrow={false}
            className="dock-quality-popover popover--bare"
            anchor={
                <button
                    ref={anchorRef}
                    type="button"
                    className="dock-radial-item"
                    title={`${currentSong ? '当前音质' : '首选音质'} ${qualityLabel(shown)}（点击切换，对所有歌曲生效）`}
                    aria-label={`当前音质 ${qualityLabel(shown)}`}
                    aria-haspopup="true"
                    aria-expanded={open}
                    onClick={() => setOpen((v) => !v)}
                >
                    <span className="dock-radial-text">{qualityShortLabel(shown)}</span>
                </button>
            }
        >
            <div className="dock-quality-panel" role="group" aria-label="播放音质偏好">
                <div className="dock-quality-head">
                    <span className="dock-quality-title">播放音质偏好</span>
                    {/* 事实区：与列表的 ✓（设置值）是两条轴，分开放 */}
                    {fact ? (
                        <p className="dock-quality-now">
                            <span className="dock-quality-now-label">正在播放</span>
                            <span className="dock-quality-now-value">{qualityLabel(fact)}</span>
                        </p>
                    ) : null}
                    {hint ? <p className="dock-quality-hint">{hint}</p> : null}
                </div>
                {ALL_QUALITIES.map((q) => {
                    const isPreferred = q === preferred
                    const isSwitching = switching === q
                    // 没有歌时无从判断「哪一档拿不到」→ 一个都不标不可用
                    const unavailable = currentSong ? !supported.has(q) : false
                    return (
                        <button
                            key={q}
                            type="button"
                            className={
                                'dock-quality-option' +
                                (isPreferred ? ' is-preferred' : '') +
                                (unavailable ? ' is-unavailable' : '')
                            }
                            aria-pressed={isPreferred}
                            disabled={isSwitching}
                            onClick={() => void choose(q)}
                        >
                            <span className="dock-quality-option-name">{qualityLabel(q)}</span>
                            {/* 换档中的转圈只是进度指示，落位即消失。
                                放在 ✓ 左边：✓ 靠行尾锚定，转圈出现/消失不会推着它动。 */}
                            {isSwitching ? (
                                <span className="dock-quality-option-spin">
                                    <Icon name="refresh" size={13}/>
                                </span>
                            ) : null}
                            {/* 行尾槽：全局首选（设置值） */}
                            <span className="dock-quality-option-check">
                                {isPreferred ? <Icon name="check-circle" size={14}/> : null}
                            </span>
                        </button>
                    )
                })}
            </div>
        </Popover>
    )
}

/**
 * 进度下划线 + 底边拖拽命中带。
 *
 * 线：胶囊坞的底边——铺满整个坞、随圆角裁切的 3px 色带，
 * 横向线性映射整曲时长（试听窗内夹取）。三层叠放：底轨（整条）→ 可选段（试听窗，淡）
 * → 已播段（primary）；区间外 / 未播段只剩极淡的底轨。
 *
 * 命中带：贴在坞底、罩住底边色带的透明横带，横向映射与色带完全一致；
 * 圆点与时间气泡都只在这一带附近出现。
 */
function DockProgress() {
    const currentTime = usePlayerStore((s) => s.currentTime)
    const duration = usePlayerStore((s) => s.duration)
    const currentSong = usePlayerStore((s) => s.currentSong)
    const playState = usePlayerStore((s) => s.state)
    const currentTrial = usePlayerStore((s) => s.currentTrial)
    const { seekTo } = player

    const [seeking, setSeeking] = useState<number | null>(null)
    const [hoverTime, setHoverTime] = useState<number | null>(null)
    const stripRef = useRef<HTMLDivElement>(null)

    const displayTime = seeking ?? currentTime
    const canSeek = !!currentSong && duration > 0 && playState !== 'loading'
    const range = currentTrial ? trialRangeSec(currentTrial) : null
    const lo = range ? Math.max(0, Math.min(duration, range.start)) : 0
    const hi = range ? Math.max(lo, Math.min(duration, range.end)) : duration

    const frac = useCallback(
        (t: number) => (duration > 0 ? Math.min(1, Math.max(0, t / duration)) : 0),
        [duration],
    )
    const shownTime = Math.min(hi, Math.max(lo, displayTime))
    const p = frac(shownTime)
    const loF = frac(lo)
    const hiF = frac(hi)

    /** 指针横坐标 → 时间（整曲线性映射，夹到可选区间内） */
    const timeFromPointer = (clientX: number): number => {
        const el = stripRef.current
        if (!el || duration <= 0) return 0
        const r = el.getBoundingClientRect()
        const f = Math.min(1, Math.max(0, (clientX - r.left) / r.width))
        return Math.min(hi, Math.max(lo, f * duration))
    }

    const endSeek = () => {
        setSeeking(null)
        setHoverTime(null)
    }

    const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (!canSeek) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        setSeeking(timeFromPointer(e.clientX))
    }

    const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (!canSeek) return
        const t = timeFromPointer(e.clientX)
        if (seeking !== null) setSeeking(t)
        else setHoverTime(t)
    }

    const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (seeking === null) return
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
        const t = timeFromPointer(e.clientX)
        seekTo(t)
        setSeeking(null)
        setHoverTime(null)
    }

    const onPointerCancel = () => {
        if (seeking !== null) endSeek()
    }

    const onPointerLeave = () => {
        if (seeking === null) setHoverTime(null)
    }

    const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
        if (!canSeek) return
        const cur = displayTime
        let next: number | null = null
        switch (e.key) {
            case 'ArrowLeft':
            case 'ArrowDown':
                next = cur - 5
                break
            case 'ArrowRight':
            case 'ArrowUp':
                next = cur + 5
                break
            case 'Home':
                next = lo
                break
            case 'End':
                next = hi
                break
        }
        if (next === null) return
        e.preventDefault()
        seekTo(Math.min(hi, Math.max(lo, next)))
    }

    const dragging = seeking !== null
    const stripActive = seeking !== null || hoverTime !== null
    const tipTime = seeking ?? hoverTime ?? shownTime
    const tipPct = frac(Math.min(hi, Math.max(lo, tipTime))) * 100

    return (
        <>
            <div className="dock-underline" aria-hidden="true">
                <span className="dock-underline-track"/>
                {hiF > loF ? (
                    <span
                        className="dock-underline-range"
                        style={{ left: `${loF * 100}%`, width: `${(hiF - loF) * 100}%` }}
                    />
                ) : null}
                {p > loF ? (
                    <span
                        className="dock-underline-progress"
                        style={{ left: `${loF * 100}%`, width: `${(p - loF) * 100}%` }}
                    />
                ) : null}
            </div>

            <div
                ref={stripRef}
                className={`dock-seek no-draggable${stripActive ? ' is-active' : ''}`}
                role="slider"
                tabIndex={canSeek ? 0 : -1}
                aria-label="播放进度"
                aria-valuemin={lo}
                aria-valuemax={hi}
                aria-valuenow={Math.round(shownTime)}
                aria-valuetext={`${formatPlayTime(shownTime)} / ${formatPlayTime(duration)}`}
                aria-disabled={!canSeek}
                data-disabled={canSeek ? undefined : ''}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerCancel}
                onPointerLeave={onPointerLeave}
                onKeyDown={onKeyDown}
            >
                {canSeek ? (
                    <span className="dock-seek-thumb" style={{ left: `${frac(shownTime) * 100}%` }} aria-hidden="true"/>
                ) : null}
                {canSeek && (dragging || hoverTime !== null) ? (
                    <span
                        className="dock-seek-tip"
                        style={{ left: `clamp(28px, ${tipPct}%, calc(100% - 28px))` }}
                        aria-hidden="true"
                    >
                        {formatPlayTime(tipTime)} / {formatPlayTime(duration)}
                    </span>
                ) : null}
            </div>
        </>
    )
}

/** 垂直翻转轮播的单程时长（与 dock.css 的动画对齐） */
const LYRIC_ROLL_MS = 240

interface LyricLayer {
    id: number
    text: string
    status: 'idle' | 'enter' | 'leave'
}

/**
 * 歌词预览（appearance.control.showLyricPreview）：不占播放坞宽度，
 * 以一枚小浮签挂在坞正下方（内容区顶部），每换一句垂直翻转轮播
 * （旧句上滑淡出、新句从下方顶上，只在这一行文本变化时播）。
 * 没有当前歌词行时不渲染；径向展开或搜索展开时由 CSS 隐去。
 */
function DockLyricFloat() {
    const showLyricPreview = useSettingsStore((s) => s.settings['appearance.control.showLyricPreview'])
    const { lines: lyricLines, activeIndex } = useLyricView()
    // 间奏（空行）不能空着 —— 解析成「应显示的那一行」
    const lyricLine = lyricLines[resolveActiveLineIndex(lyricLines, activeIndex)]?.text ?? ''

    const prevLineRef = useRef(lyricLine)
    const nextIdRef = useRef(0)
    const [layers, setLayers] = useState<LyricLayer[]>(() => (
        lyricLine ? [{ id: 0, text: lyricLine, status: 'idle' }] : []
    ))

    useLayoutEffect(() => {
        if (prevLineRef.current === lyricLine) return
        prevLineRef.current = lyricLine

        setLayers((prev) => {
            // 已有的退场层留着等定时器统一清；上一层的「入场」若还没走完也转成退场
            const leaving = prev
                .filter((l) => l.status !== 'leave')
                .map((l) => ({ ...l, status: 'leave' as const }))
            const next = [...prev.filter((l) => l.status === 'leave'), ...leaving]
            if (lyricLine) next.push({ id: ++nextIdRef.current, text: lyricLine, status: 'enter' })
            return next
        })
    }, [lyricLine])

    const hasLeaving = layers.some((l) => l.status === 'leave')
    useEffect(() => {
        if (!hasLeaving) return
        const timer = window.setTimeout(() => {
            setLayers((s) => s.filter((l) => l.status !== 'leave'))
        }, LYRIC_ROLL_MS)
        return () => window.clearTimeout(timer)
    }, [hasLeaving, layers])

    if (!showLyricPreview || lyricLine === '') return null

    // 隐形标尺：参与布局撑出浮签的自然宽度（受最大宽度约束），轮播层再绝对定位盖上来
    const sizerText = layers.length ? layers[layers.length - 1].text : lyricLine

    return (
        <span className="dock-lyric-float" title={sizerText}>
            <span className="dock-lyric-float-sizer" aria-hidden="true">
                {sizerText}
            </span>
            {layers.map((layer) => (
                <span
                    key={layer.id}
                    className={`dock-lyric-float-layer is-${layer.status}`}
                >
                    {layer.text}
                </span>
            ))}
        </span>
    )
}

export function PlayerDock() {
    const dockRef = useRef<HTMLDivElement>(null)
    // 坞宽过渡用的隐形量尺与记录
    const measureNameRef = useRef<HTMLSpanElement>(null)
    const measureArtistRef = useRef<HTMLSpanElement>(null)
    const dockFixedWidthRef = useRef<number | null>(null)
    const dockWidthTargetRef = useRef<number | null>(null)
    const dockWidthAnimRef = useRef<Animation | null>(null)
    // 最近一次观测到的坞实际宽度（手势/动画进行中由 ResizeObserver 逐帧刷新）：
    // 换歌时 layout effect 跑在重新布局之前，直接量 getBoundingClientRect 会拿到已跳到新内容的宽度，
    // 所以动画的起点要取这里上一帧的值。
    const dockWidthNowRef = useRef(0)
    const [dockW, setDockW] = useState(0)
    const [searchOpen, setSearchOpen] = useState(false)
    // 展开搜索框吃坞的实时宽度（--dock-w），宽度动画起点也由这里逐帧记录
    useLayoutEffect(() => {
        const el = dockRef.current
        if (!el) return
        const measure = () => {
            const r = el.getBoundingClientRect()
            dockWidthNowRef.current = r.width
            setDockW((prev) => (Math.abs(prev - r.width) < 0.5 ? prev : r.width))
        }
        measure()
        const ro = new ResizeObserver(measure)
        ro.observe(el)
        return () => ro.disconnect()
    }, [])

    const navigateTo = useNavigateTo()
    const isPlaying = useIsPlaying()
    const currentSong = usePlayerStore((s) => s.currentSong)
    const mode = useSettingsStore((s) => s.settings['player.mode'])
    const volume = useSettingsStore((s) => s.settings['player.audio.volume'])
    const queue = useQueueStore((s) => s.queue) as QueueEntry[]
    const { togglePlay, playPrev, playNext, setMode, setVolume } = player
    const playState = usePlayerStore((s) => s.state)
    const openPlayOverlay = usePlayOverlayStore((s) => s.open)

    // 喜欢状态与切换
    const { toggle: toggleLike } = useCurrentSongLike()

    const toggleMode = useCallback(() => {
        setMode(NEXT_MODE[mode])
    }, [mode, setMode])

    // 音量径向项：单击静音 / 恢复，滚轮 ±5%（整数百分比上加减，避免浮点累积）
    const lastVolumeRef = useRef(volume > 0 ? volume : 0.6)
    useEffect(() => {
        if (volume > 0) lastVolumeRef.current = volume
    }, [volume])
    const toggleMute = useCallback(() => {
        setVolume(volume > 0 ? 0 : lastVolumeRef.current)
    }, [volume, setVolume])
    const volumeBtnRef = useRef<HTMLButtonElement | null>(null)
    const handleVolumeWheel = useCallback(
        (e: WheelEvent) => {
            e.preventDefault()
            const step = e.deltaY > 0 ? -5 : 5
            setVolume((Math.round(volume * 100) + step) / 100)
        },
        [volume, setVolume],
    )
    useEffect(() => {
        const el = volumeBtnRef.current
        if (!el) return
        el.addEventListener('wheel', handleVolumeWheel, { passive: false })
        return () => el.removeEventListener('wheel', handleVolumeWheel)
    }, [handleVolumeWheel])

    const volumePct = Math.round(volume * 100)
    const volumeIcon: IconName = volume <= 0 ? 'volume-mute-fill' : volume < 0.5 ? 'volume-down-fill' : 'volume-up-fill'

    // 桌面歌词窗开关
    const [lyricShown, setLyricShown] = useState(false)
    useEffect(
        () => window.api.on(LP_EVENT['DESKTOP_LYRIC.STATE'], (open) => setLyricShown(open === true)),
        [],
    )

    const toggleDesktopLyric = useCallback(() => {
        void invoke('mainWindow:toggleLyric')
    }, [])

    // 队列径向里打开了音质浮层：开着的时候钉住径向，等浮层关掉再收
    const [qualityOpen, setQualityOpen] = useState(false)
    // 队列面板开着时压住径向（避免两条浮层叠在按钮下方）
    const [queueOpen, setQueueOpen] = useState(false)

    const modeIcon: IconName = mode
    const modeTitle = mode === 'single' ? '单曲循环' : mode === 'random' ? '随机播放' : '列表循环'

    const hasQueue = queue.length > 0

    const displayName = currentSong?.name ?? '未播放歌曲'
    const displaySinger = currentSong?.singer || '未知艺术家'

    // ---- 坞宽自然过渡 + 轻微回弹 ----
    // 换歌时歌名/歌手长度会变、坞宽目标跟着变：一次 ease-out 走完，曲线尾部略冲过目标再落回，
    // 不做纵向形变、也不做多次振荡；结束时宽度回到 auto（自然宽度，与目标一致）。
    useLayoutEffect(() => {
        const dock = dockRef.current
        const info = dock?.querySelector<HTMLElement>('.dock-info')
        const mName = measureNameRef.current
        const mArtist = measureArtistRef.current
        if (!dock || !info || !mName || !mArtist) return
        // 固定部分（封面 + 四钮 + 内外间距）只在首帧量一次；信息区宽度取歌名/歌手自然宽的大者（190px 由 max-width 截断）
        if (dockFixedWidthRef.current === null) {
            dockFixedWidthRef.current = dock.getBoundingClientRect().width - info.getBoundingClientRect().width
        }
        const target = dockFixedWidthRef.current + Math.max(mName.offsetWidth, mArtist.offsetWidth)
        const prevTarget = dockWidthTargetRef.current
        dockWidthTargetRef.current = target
        if (prevTarget === null) return // 首帧不播动画
        // 动画起点 = 上一帧观测到的实际宽度（此刻 DOM 已换成新文案，直接量会拿到新宽度）
        const from = dockWidthNowRef.current || dock.getBoundingClientRect().width
        dockWidthAnimRef.current?.cancel()
        dockWidthAnimRef.current = null
        if (Math.abs(target - prevTarget) < 0.5) return
        const delta = target - from
        if (Math.abs(delta) < 0.5) return
        const anim = dock.animate(
            [
                { width: `${from}px` },
                { width: `${target}px` },
            ],
            // 标准 ease-out：自然过渡，宽度单调逼近目标，不越过目标也不回弹
            { duration: 320, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
        dockWidthAnimRef.current = anim
        // 过渡途中坞宽短时小于信息区自然宽，别让 ellipsis 冒出省略号打断文字
        dock.classList.add('is-sizing')
        const settle = () => {
            if (dockWidthAnimRef.current !== anim) return
            dockWidthAnimRef.current = null
            dock.classList.remove('is-sizing')
        }
        anim.onfinish = settle
        anim.oncancel = settle
    }, [displayName, displaySinger])

    return (
        <div
            ref={dockRef}
            className="player-dock no-draggable"
            data-search-open={searchOpen ? 'true' : 'false'}
            style={{ '--dock-w': `${dockW}px` } as CSSProperties}
        >
            <DockProgress/>

            {/* 隐形量尺：只用来量歌名 / 歌手的自然宽度（受 190px 上限约束），算坞宽过渡的目标宽度 */}
            <span className="dock-measure" aria-hidden="true">
                <span ref={measureNameRef} className="dock-name ellipsis">{displayName}</span>
                <span ref={measureArtistRef} className="dock-sub dock-artist ellipsis">{displaySinger}</span>
            </span>

            {/* 封面：内缩圆形（左 8 / 上 3.5，32×32），与按钮同高 */}
            <button
                className="dock-cover dock-item"
                style={itemStyle(4)}
                type="button"
                title="播放详情"
                aria-label="播放详情"
                onClick={openPlayOverlay}
            >
                <SwapCover
                    swapKey={currentSong?.id ?? ''}
                    pic={currentSong?.pic}
                    className="dock-cover-img"
                    wrapperClassName="dock-cover-swap"
                />
            </button>

            <div className="dock-row" inert={searchOpen}>
                <div className="dock-info dock-item" style={itemStyle(4)}>
                    <span className="dock-name ellipsis" title={displayName}>
                        {displayName}
                    </span>
                    <span
                        className="dock-sub dock-artist ellipsis"
                        title={displaySinger}
                    >
                        {displaySinger}
                    </span>
                </div>

                {/* 四个常驻按钮：喜欢 / 播放 / 播放队列 / 搜索 */}
                <button
                    className={`dock-button dock-button--like dock-item${currentSong?.isLiked ? ' is-active' : ''}`}
                    style={itemStyle(3)}
                    type="button"
                    title={currentSong?.isLiked ? '取消喜欢' : '喜欢'}
                    aria-label={currentSong?.isLiked ? '取消喜欢' : '喜欢'}
                    disabled={!currentSong}
                    onClick={(e) => {
                        if (!currentSong?.isLiked) burstHeart(e.currentTarget)
                        toggleLike()
                    }}
                >
                    <LikeHeart liked={!!currentSong?.isLiked} size={16}/>
                </button>

                {/* 播放：单击 = 播放/暂停；悬停径向 = 上一首 / 下一首 */}
                <DockRadial
                    className="dock-item"
                    style={itemStyle(2)}
                    disabled={searchOpen}
                    trigger={
                        <button
                            className="dock-button dock-button--play"
                            type="button"
                            aria-label={playState === 'loading' ? '加载中' : isPlaying ? '暂停' : '播放'}
                            disabled={playState === 'loading'}
                            onClick={() => void togglePlay()}
                        >
                            <Icon name={isPlaying ? 'pause' : 'play'} size={18}/>
                        </button>
                    }
                >
                    {(close) => (
                        <>
                            <span className="dock-radial-slot" style={radialSlot(0, 120, RADIAL_R2, 2)}>
                                <button
                                    className="dock-radial-item"
                                    type="button"
                                    aria-label="上一首"
                                    disabled={!hasQueue}
                                    onClick={(e) => {
                                        nudgeSkip(e.currentTarget, -1)
                                        void playPrev()
                                        close()
                                    }}
                                >
                                    <Icon name="skip-start" size={14}/>
                                </button>
                            </span>
                            <span className="dock-radial-slot" style={radialSlot(1, 60, RADIAL_R2, 2)}>
                                <button
                                    className="dock-radial-item"
                                    type="button"
                                    aria-label="下一首"
                                    disabled={!hasQueue}
                                    onClick={(e) => {
                                        nudgeSkip(e.currentTarget, 1)
                                        void playNext()
                                        close()
                                    }}
                                >
                                    <Icon name="skip-end" size={14}/>
                                </button>
                            </span>
                        </>
                    )}
                </DockRadial>

                {/* 播放队列：单击 = 开合队列面板；悬停径向 = 音质 / 播放模式 / 音量 / 桌面歌词 / 设置 */}
                <DockRadial
                    className="dock-item"
                    style={itemStyle(1)}
                    disabled={searchOpen || queueOpen}
                    pinned={qualityOpen}
                    trigger={<QueuePanel onOpenChange={setQueueOpen}/>}
                >
                    {(close) => (
                        <>
                            <span className="dock-radial-slot" style={radialSlot(0, 142, RADIAL_R5, 5)}>
                                <QualityPanel onOpenChange={setQualityOpen}/>
                            </span>
                            <span className="dock-radial-slot" style={radialSlot(1, 116, RADIAL_R5, 5)}>
                                <button
                                    className="dock-radial-item"
                                    type="button"
                                    title={`播放模式：${modeTitle}`}
                                    aria-label={`播放模式：${modeTitle}（点击切换）`}
                                    onClick={toggleMode}
                                >
                                    <Icon name={modeIcon} size={15}/>
                                </button>
                            </span>
                            <span className="dock-radial-slot" style={radialSlot(2, 90, RADIAL_R5, 5)}>
                                <button
                                    ref={volumeBtnRef}
                                    className="dock-radial-item"
                                    type="button"
                                    title={`${volume > 0 ? '静音' : '恢复音量'}（音量 ${volumePct}%，滚轮调节）`}
                                    aria-label={volume > 0 ? '静音' : '恢复音量'}
                                    onClick={toggleMute}
                                >
                                    <Icon name={volumeIcon} size={14} className="dock-vol-icon"/>
                                    {/* 悬停时换成百分比数字；滚轮调音量时 RollingNumber 滚动变化 */}
                                    <RollingNumber
                                        className="dock-vol-pct"
                                        value={volumePct}
                                        format={(v) => `${v}%`}
                                    />
                                </button>
                            </span>
                            <span className="dock-radial-slot" style={radialSlot(3, 64, RADIAL_R5, 5)}>
                                <button
                                    className={`dock-radial-item${lyricShown ? ' is-active' : ''}`}
                                    type="button"
                                    title={lyricShown ? '关闭桌面歌词' : '桌面歌词'}
                                    aria-label={lyricShown ? '关闭桌面歌词' : '桌面歌词'}
                                    onClick={() => {
                                        toggleDesktopLyric()
                                        close()
                                    }}
                                >
                                    <Icon name="captions" size={14}/>
                                </button>
                            </span>
                            <span className="dock-radial-slot" style={radialSlot(4, 38, RADIAL_R5, 5)}>
                                <button
                                    className="dock-radial-item"
                                    type="button"
                                    title="设置"
                                    aria-label="设置"
                                    onClick={() => {
                                        navigateTo('/settings')
                                        close()
                                    }}
                                >
                                    <Icon name="gear" size={14}/>
                                </button>
                            </span>
                        </>
                    )}
                </DockRadial>

                {/* 搜索：单击 = 向左展开搜索框（不再带径向菜单） */}
                <button
                    className="dock-button dock-item"
                    style={itemStyle(0)}
                    type="button"
                    title="搜索"
                    aria-label="搜索"
                    aria-expanded={searchOpen}
                    onClick={() => setSearchOpen(true)}
                >
                    <Icon name="search" size={15}/>
                </button>
            </div>

            {/* 搜索展开层：贴右端的小圆钮位置向左拉宽到整条坞 */}
            <SearchBox expanded={searchOpen} onExpandedChange={setSearchOpen}/>

            {/* 歌词预览：挂在坞正下方（内容区顶部），不占坞宽 */}
            <DockLyricFloat/>
        </div>
    )
}
