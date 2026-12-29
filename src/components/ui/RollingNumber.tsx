import { useEffect, useRef, useState } from 'react'
import { motionEnabled } from '@renderer/lib/motion'

/** 数字滚动的单程时长（与 layout/components.css 的 rolling-number-* 动画对齐） */
const ROLL_MS = 320

type Direction = 1 | -1

interface RollLayer {
    id: number
    text: string
    /** idle = 静止；enter = 从滚入侧进场；leave = 向滚出侧离场 */
    phase: 'idle' | 'enter' | 'leave'
    /** 滚动方向：1 = 向上滚（新值在下、旧值向上走）；-1 = 向下滚 */
    dir: Direction
}

export interface RollingNumberProps {
    value: number
    /** 数值 → 显示文案（默认 String）；文案没变时即使数值变了也不滚动 */
    format?: (value: number) => string
    className?: string
}

/**
 * 滚动数字：数值变化时旧值沿滚动方向滑出、新值从另一侧滑入。
 *
 * 盒子宽度由隐形标尺（当前文案）撑开，动画层绝对定位叠在上面，裁剪出「滚筒」的观感。
 * 关掉界面动效 / 系统减弱动态效果时不做滚动，直接切到新值。
 */
export function RollingNumber({ value, format = String, className }: RollingNumberProps) {
    const text = format(value)
    const idRef = useRef(0)
    const prevRef = useRef({ value, text })
    const [layers, setLayers] = useState<RollLayer[]>(() => [
        { id: 0, text, phase: 'idle', dir: 1 },
    ])

    useEffect(() => {
        const prev = prevRef.current
        if (prev.text === text) {
            prevRef.current = { value, text }
            return
        }
        const dir: Direction = value >= prev.value ? 1 : -1
        prevRef.current = { value, text }

        if (!motionEnabled()) {
            setLayers([{ id: ++idRef.current, text, phase: 'idle', dir }])
            return
        }
        setLayers((current) => {
            // 还在台面上的层（静止 / 上一次入场未完成）全部转为离场，最后叠上新的入场层
            const staying = current.filter((l) => l.phase !== 'leave')
            return [
                ...staying.map((l) => ({ ...l, phase: 'leave' as const, dir })),
                { id: ++idRef.current, text, phase: 'enter', dir },
            ]
        })
    }, [value, text])

    const hasLeaving = layers.some((l) => l.phase === 'leave')
    useEffect(() => {
        if (!hasLeaving) return
        const timer = window.setTimeout(() => {
            setLayers((prev) => prev.filter((l) => l.phase !== 'leave'))
        }, ROLL_MS)
        return () => window.clearTimeout(timer)
    }, [hasLeaving, layers])

    return (
        <span className={className ? `rolling-number ${className}` : 'rolling-number'}>
            <span className="rolling-number-layer is-sizer" aria-hidden="true">
                {text}
            </span>
            {layers.map((layer) => (
                <span
                    key={layer.id}
                    className={`rolling-number-layer is-${layer.phase}`}
                    data-dir={layer.dir}
                    aria-hidden="true"
                >
                    {layer.text}
                </span>
            ))}
        </span>
    )
}
