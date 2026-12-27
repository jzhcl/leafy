import { useLayoutEffect, useRef } from 'react'

/**
 * 下划线标签的「拉伸」指示条。
 *
 * 只有一根指示条，跟着选中项走：
 * 移动方向的前缘先到（250ms 快出），后缘晚 70ms 再带一点过冲追上来 —— 视觉上像被拉长再收拢。
 * 首次定位、尺寸变化直接贴上去，不播拉伸。
 *
 * @param activeKey 选中项变化时换一个值即可（tab 名 / 序号）
 * @param activeSelector 选中项在容器内的选择器
 */
export function useStretchUnderline<T extends HTMLElement = HTMLDivElement>(
    activeKey: unknown,
    activeSelector: string,
) {
    const wrapRef = useRef<T>(null)
    const lineRef = useRef<HTMLSpanElement>(null)
    const geoRef = useRef<{ left: number; right: number; center: number } | null>(null)

    useLayoutEffect(() => {
        const wrap = wrapRef.current
        const line = lineRef.current
        if (!wrap || !line) return

        const place = (el: HTMLElement, animate: boolean) => {
            const left = el.offsetLeft
            const right = wrap.clientWidth - left - el.offsetWidth
            const center = left + el.offsetWidth / 2
            const prev = geoRef.current
            geoRef.current = { left, right, center }
            if (!animate || !prev || (prev.left === left && prev.right === right)) {
                line.style.transition = 'none'
                line.style.left = `${left}px`
                line.style.right = `${right}px`
                return
            }
            const dir = center >= prev.center ? 1 : -1
            const lead = dir > 0 ? 'right' : 'left'
            const trail = dir > 0 ? 'left' : 'right'
            line.style.transition =
                `${lead} 250ms cubic-bezier(0.5, 0, 0.2, 1), ` +
                `${trail} 500ms cubic-bezier(0.34, 1.56, 0.64, 1) 70ms`
            line.style.left = `${left}px`
            line.style.right = `${right}px`
        }

        let first = true
        let current = wrap.querySelector<HTMLElement>(activeSelector)
        if (current) place(current, true)

        // 计数异步到位 / 窗口缩放：选中项宽度会变 → 贴上去，不播拉伸
        const ro = new ResizeObserver(() => {
            if (first) {
                first = false
                return
            }
            const el = wrap.querySelector<HTMLElement>(activeSelector)
            if (!el) return
            // 位置真的变了才动（ResizeObserver 可能分批送初始通知）——
            // 没变还去写 left/right，会把刚开始的拉伸过渡打断成瞬间贴位
            const left = el.offsetLeft
            const right = wrap.clientWidth - left - el.offsetWidth
            const prev = geoRef.current
            if (prev && prev.left === left && prev.right === right) return
            current = el
            place(el, false)
        })
        if (current) ro.observe(current)
        ro.observe(wrap)
        return () => ro.disconnect()
    }, [activeKey, activeSelector])

    return { wrapRef, lineRef }
}
