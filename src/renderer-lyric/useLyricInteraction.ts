import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@renderer/lib/ipc'

const LINE_SEL = '.lyric-line, .lyric-secondary'
const TOOLBAR_SEL = '.lyric-toolbar'

/**
 * 光标离开窗口后延迟多久才真正熄灭背景、开启穿透。
 * 给用户留出调整窗口大小时短暂移出窗口边缘的容错时间，避免鼠标划过边缘即触发隐藏。
 */
const LEAVE_HIDE_DELAY_MS = 260

export interface LyricInteraction {
    /**
     * 激活态：进过「入口」且还没离开窗口。底色 / 边界 / 工具栏都由它驱动。
     */
    active: boolean
    locked: boolean
    toggleLock: () => void
}

interface HotRect {
    x: number
    y: number
    width: number
    height: number
}

/**
 * 把歌词行 / 工具栏的当前几何报给主进程。
 *
 * 穿透期间页面收不到鼠标事件，主进程用全局鼠标钩子比对光标与这些矩形来决定何时
 * 解除穿透。矩形不上报，穿透就再也解不开。
 *
 * 坐标用 CSS 像素、相对窗口客户区左上角，和主进程的 inner_position() + scale_factor 对齐。
 */
function reportHotZone(locked: boolean): void {
    // 未锁定时工具栏不是入口（此时 opacity:0 但仍有尺寸）：报进去会让钩子在
    // 空白处反复唤醒。锁定时它才是唯一解锁入口，这时才纳入热区。
    const selector = locked ? `${LINE_SEL}, ${TOOLBAR_SEL}` : LINE_SEL
    const rects: HotRect[] = []
    for (const el of document.querySelectorAll(selector)) {
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) {
            rects.push({ x: r.x, y: r.y, width: r.width, height: r.height })
        }
    }
    void invoke('desktopLyricWindow:setHotZone', rects)
}

/**
 * 桌面歌词窗的指针交互：穿透联动 + 锁定态。
 *
 * 激活态（决定底色/边界/工具栏的显隐）——
 * - 入口：未锁定时只认歌词热区（`LINE_SEL`：主歌词行 + 辅助行）；锁定后还认工具栏
 *   （此时它是唯一的解锁入口）
 * - 出口：只有离开窗口。中途移到窗口别处一律保持 —— 否则指针从歌词行挪向工具栏时
 *   会被中间那块空白打断，底色和工具栏一闪一灭
 * - 离开窗口后不立即熄灭：先进入宽限期（`LEAVE_HIDE_DELAY_MS`），期间回到窗口或
 *   发生窗口缩放都会取消/重置；宽限期满再复核一次光标仍在窗外才真正隐藏背景、开启穿透
 *
 * 穿透——按锁定态分两套：
 * - 未锁定：跟着激活态走（进过歌词热区就不再穿透，直到离开窗口宽限期结束）
 * - 锁定：只跟着热区走（指针在 `LINE_SEL` / `.lyric-toolbar` 里才不穿透，移开就恢复）
 *   锁定时窗口本就该让位，只有那个解锁按钮值得接收点击
 *
 * 穿透后的唤醒：主进程钩子命中热区 → 解除穿透并广播 hotEnter → 这里立即置 active。
 * 之后 mousemove 恢复，onMove 接管后续交互。
 */
export function useLyricInteraction(): LyricInteraction {
    const [active, setActive] = useState(false)
    const [locked, setLocked] = useState(false)

    /** 真相都放 ref 里同步维护 —— 事件回调里读 state 会读到上一轮的旧值 */
    const s = useRef({ active: false, locked: false, inHot: false })
    const throughRef = useRef(false)
    /** 离开窗口后的隐藏定时器；回窗 / 解锁 / 卸载时清掉，缩放时重置 */
    const leaveTimerRef = useRef(0)

    const syncThrough = useCallback((): void => {
        const cur = s.current
        const through = cur.locked ? !cur.inHot : !cur.active
        if (throughRef.current === through) return
        throughRef.current = through
        void invoke<boolean>('desktopLyricWindow:setMouseThrough', through)
    }, [])

    const cancelLeaveTimer = useCallback((): void => {
        if (!leaveTimerRef.current) return
        window.clearTimeout(leaveTimerRef.current)
        leaveTimerRef.current = 0
    }, [])

    /** 统一的熄背景路径 */
    const deactivate = useCallback((): void => {
        cancelLeaveTimer()
        if (!s.current.active) return
        s.current.active = false
        s.current.inHot = false
        setActive(false)
        syncThrough()
    }, [cancelLeaveTimer, syncThrough])

    /**
     * 进入离开宽限期：已在宽限期则重新计时（缩放期间不断续命，停止缩放后才到期）。
     * 到期再复核一次光标是否仍在窗外 —— 期间光标可能已回到窗口（WebView 未发
     * mousemove 也不至于误熄）。
     */
    const armLeaveHide = useCallback((): void => {
        if (!s.current.active) return
        cancelLeaveTimer()
        leaveTimerRef.current = window.setTimeout(() => {
            leaveTimerRef.current = 0
            void invoke<boolean>('desktopLyricWindow:isCursorInWindow')
                .then((inside) => {
                    if (inside) return
                    deactivate()
                })
                .catch(() => {})
        }, LEAVE_HIDE_DELAY_MS)
    }, [cancelLeaveTimer, deactivate])

    useEffect(() => {
        // 唯一的出口：真正离开窗口。
        // WebView2 在 resize 被系统接管、以及解除穿透重建悬停态时，都会补发一条合成
        // mouseleave（光标其实还在窗内）。直接信它就会在按下缩放区那一刻熄背景、开穿透。
        // 主进程的光标位置才是真相：真出了窗口矩形才放行；且放行后先走宽限期，不立即熄灭。
        const onLeave = (): void => {
            if (!s.current.active) return
            void invoke<boolean>('desktopLyricWindow:isCursorInWindow')
                .then((inside) => {
                    if (inside) return
                    armLeaveHide()
                })
                .catch(() => {})
        }

        const onMove = (e: MouseEvent): void => {
            const el = e.target as HTMLElement | null
            const onLine = !!el?.closest(LINE_SEL)
            const onBar = !!el?.closest(TOOLBAR_SEL)

            s.current.inHot = onLine || onBar
            // 指针回到窗口内：取消待执行的隐藏，保持/恢复激活
            cancelLeaveTimer()

            // 左键按住期间（resize / 拖窗口）不点亮：主进程此时抑制进出判定，
            // 渲染端若单独点亮，背景会与主进程状态失配。松手后下一次移动再判。
            const entered = e.buttons === 0 && (onLine || (s.current.locked && onBar))
            if (entered && !s.current.active) {
                s.current.active = true
                setActive(true)
            }

            syncThrough()
        }

        document.addEventListener('mouseleave', onLeave)
        document.addEventListener('mousemove', onMove)

        return () => {
            document.removeEventListener('mouseleave', onLeave)
            document.removeEventListener('mousemove', onMove)
            cancelLeaveTimer()
        }
    }, [armLeaveHide, cancelLeaveTimer, syncThrough])

    /**
     * 热区几何跟随 DOM：换歌（行数变）、改字号、窗口缩放、锁定态切工具栏按钮，
     * 都会改变矩形。只认 childList 与 style 属性，不认 className —— 逐字高亮每帧都改
     * class，让它触发上报等于每帧一次 IPC。
     *
     * 窗口缩放（resize）期间重置宽限期：用户正在拖拽边缘调整大小，鼠标滑出窗口边缘
     * 不应触发隐藏；停止缩放后宽限期到期再按光标真实位置判定。
     */
    useEffect(() => {
        let scheduled = false
        const schedule = (): void => {
            if (scheduled) return
            scheduled = true
            requestAnimationFrame(() => {
                scheduled = false
                reportHotZone(s.current.locked)
            })
        }
        const onResize = (): void => {
            armLeaveHide()
            schedule()
        }
        const root = document.getElementById('root')
        const mo = new MutationObserver(schedule)
        if (root) {
            mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] })
        }
        window.addEventListener('resize', onResize)
        schedule()
        return () => {
            mo.disconnect()
            window.removeEventListener('resize', onResize)
        }
    }, [armLeaveHide])

    /** 主进程钩子命中热区后广播：穿透已解除，这里直接点亮，不必等下一条 mousemove */
    useEffect(() => window.api.on('desktopLyricWindow:hotEnter', () => {
        cancelLeaveTimer()
        s.current.active = true
        setActive(true)
    }), [cancelLeaveTimer])

    /**
     * WH_MOUSE_LL 钩子判定光标真出了窗口矩形。这条不依赖 WebView 的 mouseleave
     * —— resize 被系统接管、以及刚解除穿透时 WebView 都不发那条事件，是高频
     * 出入漏更新的根因。同样先走宽限期，不立即熄灭。
     */
    useEffect(() => window.api.on('desktopLyricWindow:mouseLeft', () => armLeaveHide()), [armLeaveHide])

    const toggleLock = useCallback((): void => {
        const next = !s.current.locked
        s.current.locked = next
        // 切换那一刻指针必然正停在按钮上（也就是热区里）——直接算作已激活。
        // 少了这句：锁定瞬间工具栏会连同底色一起消失（此时 active 还是上一次的状态），
        // 用户刚点完锁定就看不到那个解锁按钮了；解锁瞬间则会立刻穿透，点不到旁边的按钮。
        s.current.active = s.current.inHot
        cancelLeaveTimer()
        setLocked(next)
        setActive(s.current.active)
        // 穿透算法整个换了（未锁定看 active、锁定看 inHot），立刻按新算法重算
        syncThrough()
    }, [cancelLeaveTimer, syncThrough])

    // 锁定后不允许拖动
    useEffect(() => {
        void invoke<boolean>('desktopLyricWindow:setDraggable', !locked)
    }, [locked])

    return { active, locked, toggleLock }
}
