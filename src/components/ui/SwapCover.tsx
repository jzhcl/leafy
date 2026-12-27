import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Cover } from '@renderer/components/ui/Cover'
import { motionEnabled, takeTrackChangeDirection } from '@renderer/lib/motion'

export interface SwapCoverProps {
    /** 封面地址 */
    pic?: string
    /** 切换键（一般是歌曲 id）：变了才播「旧图退出、新图进入」的过渡 */
    swapKey: string
    /** 默认每层封面的类名（沿用原来 <Cover className> 的尺寸 / 圆角 / object-fit 写法） */
    className?: string
    /** 容器类名（挂到 .swap-cover 上：补尺寸 / 圆角） */
    wrapperClassName?: string
    /** slide：旧图滑走、新图从另一侧叠着滑入（带旋转）；fade：旧图淡出、新图淡入（背景色晕这类大面积） */
    mode?: 'slide' | 'fade'
    /** 自定义每层内容（默认一个 <Cover>）；色晕这类「一张封面配两层采样图」的用它 */
    render?: (pic?: string) => ReactNode
}

type LayerStatus = 'idle' | 'enter' | 'leave'

interface Layer {
    id: number
    pic?: string
    status: LayerStatus
}

/** 过渡时长：与 components.css 的 .swap-cover-layer 动画对齐（旧层留到滑出播完才摘） */
const SWAP_MS = 560

/**
 * 切歌时的封面过渡。
 *
 * 自己留旧层：切换键一变，旧层标成 leave（播完滑出动画后摘掉），新层叠在上面进入；
 * 方向由「上一首 / 下一首」在 player 里登记（lib/motion 的 takeTrackChangeDirection），
 * 自动切歌 / 点选歌曲没登记时默认按「下一首」方向。首次挂载不播；动效关闭时直接换图。
 */
export function SwapCover({ pic, swapKey, className, wrapperClassName, mode = 'slide', render }: SwapCoverProps) {
    const [state, setState] = useState<{ layers: Layer[]; dir: number }>(() => ({
        layers: [{ id: 0, pic, status: 'idle' }],
        dir: 1,
    }))
    const keyRef = useRef(swapKey)
    const nextIdRef = useRef(0)

    // 在绘制前决定「这一帧要不要留旧层」：用户看不到旧图先闪一下
    useLayoutEffect(() => {
        const keyChanged = keyRef.current !== swapKey
        keyRef.current = swapKey
        setState((s) => {
            const last = s.layers[s.layers.length - 1]
            if (keyChanged) {
                const dir = takeTrackChangeDirection(swapKey)
                const id = ++nextIdRef.current
                const leaving = s.layers.map((l) => (l.status === 'leave' ? l : { ...l, status: 'leave' as const }))
                return { dir, layers: [...leaving, { id, pic, status: 'enter' }] }
            }
            // 同一首歌：封面地址后到（占位 → 真图），原地换，不播过渡
            if (last && last.pic !== pic) {
                return { ...s, layers: [...s.layers.slice(0, -1), { ...last, pic }] }
            }
            return s
        })
    }, [swapKey, pic])

    const hasLeaving = state.layers.some((l) => l.status === 'leave')
    useEffect(() => {
        if (!hasLeaving) return
        if (!motionEnabled()) {
            setState((s) => ({ ...s, layers: s.layers.filter((l) => l.status !== 'leave') }))
            return
        }
        // 滑出播完再摘旧层；连续快速切歌时重新计时，把更早的旧层一起收掉
        const timer = window.setTimeout(() => {
            setState((s) => ({ ...s, layers: s.layers.filter((l) => l.status !== 'leave') }))
        }, SWAP_MS)
        return () => window.clearTimeout(timer)
    }, [hasLeaving, state.layers])

    return (
        <span
            className={`swap-cover swap-cover--${mode}${wrapperClassName ? ` ${wrapperClassName}` : ''}`}
            style={{ '--swap-dir': state.dir } as CSSProperties}
        >
            {state.layers.map((layer) => (
                <span key={layer.id} className={`swap-cover-layer is-${layer.status}`}>
                    {render ? render(layer.pic) : <Cover pic={layer.pic} className={className}/>}
                </span>
            ))}
        </span>
    )
}
