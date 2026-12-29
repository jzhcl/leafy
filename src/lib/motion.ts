import gsap from 'gsap'
import MotionPathPlugin from 'gsap/MotionPathPlugin'
import CustomEase from 'gsap/CustomEase'

gsap.registerPlugin(MotionPathPlugin, CustomEase)

/**
 * 微交互：只在「用户操作的那一刻」播一次的动效。
 * 简单反馈用 WAAPI；需要曲线路径与多段编排的用 GSAP 时间轴。
 */

/** 界面动效是否可用：设置里关掉动效（html 带 .motion-reduced）或系统要求减弱动态效果时为 false */
export function motionEnabled(): boolean {
    if (typeof document === 'undefined') return false
    if (document.documentElement.classList.contains('motion-reduced')) return false
    return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

/**
 * 喜欢按钮的「爱心迸发」。
 *
 * 按下瞬间同时发生三件事：按钮本体弹一下（1 → .88 → 1.06 → 1）、一圈光环从中心扩散淡出、
 * 8 颗小点沿圆周向外飞散并缩小。实心心形本身由 CSS 过渡（.like-heart.is-liked）弹出，不在这里。
 * 只在「变成已喜欢」的那一下调用，所以列表里已喜欢的行挂载时不会重播。
 */
export function burstHeart(btn: HTMLElement | null): void {
    if (!btn || !motionEnabled() || typeof btn.animate !== 'function') return

    // 按钮本体的弹性脉冲
    btn.animate(
        [
            { transform: 'scale(1)' },
            { transform: 'scale(0.88)', offset: 0.18 },
            { transform: 'scale(1.06)', offset: 0.5 },
            { transform: 'scale(1)' },
        ],
        { duration: 420, easing: 'cubic-bezier(0.25, 0.8, 0.35, 1)' }
    )

    // 光环：从中心扩散、放大、淡出
    const ring = document.createElement('i')
    ring.className = 'heart-burst-ring'
    btn.appendChild(ring)
    ring.animate(
        [
            { transform: 'scale(0.45)', opacity: 1 },
            { transform: 'scale(1.55)', opacity: 0 },
        ],
        { duration: 560, easing: 'cubic-bezier(0.2, 0.6, 0.3, 1)' }
    ).onfinish = () => ring.remove()

    // 8 颗粒子：沿圆周飞散并缩小。飞行距离随按钮大小走 —— 24px 的行内小按钮不该飞出 40px
    const reach = Math.max(18, btn.offsetWidth * 0.72)
    for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2 - Math.PI / 2
        const dist = i % 2 ? reach * 0.78 : reach
        const dot = document.createElement('i')
        dot.className = 'heart-burst-dot'
        btn.appendChild(dot)
        dot.animate(
            [
                { transform: 'translate(0, 0) scale(1)', opacity: 1 },
                { transform: `translate(${Math.cos(a) * dist}px, ${Math.sin(a) * dist}px) scale(0)`, opacity: 0.3 },
            ],
            { duration: 620, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' }
        ).onfinish = () => dot.remove()
    }
}

/** 上一首 / 下一首图标被按下的「轻推」：图标朝切换方向挪一下再回位 */
export function nudgeSkip(btn: HTMLElement | null, dir: 1 | -1): void {
    const icon = btn?.querySelector('.icon')
    if (!icon || !motionEnabled() || typeof icon.animate !== 'function') return
    icon.animate(
        [
            { transform: 'none' },
            { transform: `translateX(${dir * 5}px)` },
            { transform: 'none' },
        ],
        { duration: 300, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' }
    )
}

/** 飞行动画总时长（秒） */
const FLY_DURATION = 0.92

/**
 * 飞行路径缓动（cubic-bezier）。
 * 整体接近匀速，开头速度抬升更平缓，末端仍保留明显的减速。
 */
const FLY_EASE = CustomEase.create('queue-landing', '0.4, 0.05, 0.5, 0.95')

/**
 * 在途「飞向播放队列」的条目 key。
 *
 * 添加点击后条目立即写进队列，但底栏角标
 * 要等飞行动画落位后才计入 —— QueuePanel 按「队列条目 - 在途 key」算角标数量。
 * 快照按引用替换，供 useSyncExternalStore 订阅。
 */
let pendingArrivals: ReadonlySet<string> = new Set()
const pendingArrivalListeners = new Set<() => void>()

function setPendingArrivals(next: Set<string>): void {
    pendingArrivals = next
    for (const listener of pendingArrivalListeners) listener()
}

export function getPendingArrivals(): ReadonlySet<string> {
    return pendingArrivals
}

export function subscribePendingArrivals(listener: () => void): () => void {
    pendingArrivalListeners.add(listener)
    return () => {
        pendingArrivalListeners.delete(listener)
    }
}

/**
 * 「添加到播放队列」的飞行动画：
 * 克隆一份按钮从原位脱离 → 沿曲线飘到底栏播放队列按钮 → 缩小淡入按钮。
 *
 * 用 GSAP + MotionPathPlugin：
 *  - 路径经过多个偏离直线的锚点，curviness 自动平滑成弧线（起始向上脱离、中段掠弧、从左上滑入）；
 *  - 路径进度用 FLY_EASE：中段快、快到达队列按钮时明显减速；
 *  - 缩放与透明度分轨编排，末段淡出；时间轴走完（落位）时队列按钮轻弹，并结算在途角标；
 *  - 目标按钮由 QueuePanel 的 `data-queue-anchor` 标记。
 *
 * @param entryKey 条目在队列里的唯一键（queueEntryKey）；给出时角标等落位后才变
 */
export function flyToQueueButton(btn: HTMLElement | null, entryKey?: string): void {
    if (!btn || !motionEnabled()) return
    const target = document.querySelector<HTMLElement>('[data-queue-anchor]')
    if (!target) return

    const from = btn.getBoundingClientRect()
    const to = target.getBoundingClientRect()
    const dx = to.left + to.width / 2 - (from.left + from.width / 2)
    const dy = to.top + to.height / 2 - (from.top + from.height / 2)
    const dist = Math.hypot(dx, dy)
    // 上浮高度随距离自适应：先轻轻离开原位即可，弧线交给路径本身
    const lift = Math.min(64, Math.max(24, dist * 0.09))

    const ghost = btn.cloneNode(true) as HTMLElement
    ghost.classList.add('recommend-fly-ghost')
    ghost.setAttribute('aria-hidden', 'true')
    ghost.tabIndex = -1
    ghost.style.left = `${from.left}px`
    ghost.style.top = `${from.top}px`
    ghost.style.width = `${from.width}px`
    ghost.style.height = `${from.height}px`
    // 保持按下时的高亮色（克隆体不在 :hover 里，会被基础规则降回次级色）
    ghost.style.color = getComputedStyle(btn).color
    document.body.appendChild(ghost)

    if (entryKey) {
        const next = new Set(pendingArrivals)
        next.add(entryKey)
        setPendingArrivals(next)
    }

    const pulseTarget = () => {
        target.animate(
            [
                { transform: 'scale(1)' },
                { transform: 'scale(1.18)', offset: 0.45 },
                { transform: 'scale(1)' },
            ],
            { duration: 360, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
    }

    // 落位：移除克隆体 + 队列按钮轻弹 + 结算在途角标（角标数字到这一刻才滚动）
    const land = () => {
        if (entryKey && pendingArrivals.has(entryKey)) {
            const next = new Set(pendingArrivals)
            next.delete(entryKey)
            setPendingArrivals(next)
        }
        pulseTarget()
    }

    // 锚点（相对原位中心）：先上浮脱离，再沿弧线掠向目标，最后从左上滑入队列按钮
    const flightPath = [
        { x: 0, y: 0 },
        { x: dx * 0.08, y: -lift },
        { x: dx * 0.5, y: dy * 0.3 - lift * 0.55 },
        { x: dx * 0.84, y: dy * 0.74 },
        { x: dx, y: dy },
    ]

    gsap.set(ghost, { x: 0, y: 0, scale: 1, opacity: 1, transformOrigin: '50% 50%' })

    const tl = gsap.timeline({
        onComplete: () => {
            tl.kill()
            ghost.remove()
            land()
        },
    })
    tl.to(
        ghost,
        {
            duration: FLY_DURATION,
            ease: FLY_EASE,
            motionPath: { path: flightPath, curviness: 1.6, alignOrigin: [0.5, 0.5] },
        },
        0,
    )
    // 脱离瞬间轻轻鼓一下，随后一路收小
    tl.to(ghost, { scale: 1.1, duration: 0.18, ease: 'power2.out' }, 0)
    tl.to(ghost, { scale: 0.46, duration: 0.74, ease: 'power2.inOut' }, 0.18)
    // 最后 18% 淡出（叠在末端减速滑入上）
    tl.to(ghost, { opacity: 0, duration: 0.18, ease: 'power1.in' }, FLY_DURATION - 0.18)
}

/**
 * 切歌方向：playPrev / playNext 登记（-1 / 1）；播完自动续播、点选歌曲不登记 → 默认按「下一首」方向。
 * 登记 1.5s 内有效，过期回默认。
 */
let pendingTrackDir: 1 | -1 = 1
let pendingTrackDirAt = 0
let takenTrackDir: 1 | -1 = 1
let takenTrackKey = ''

export function setTrackChangeDirection(dir: 1 | -1): void {
    pendingTrackDir = dir
    pendingTrackDirAt = performance.now()
}

/**
 * 取「这次切歌」的封面过渡方向。同一个 swapKey 只消费一次 —— 控制栏封面 / 详情页封面 / 背景 / 色晕
 * 是各自独立的 SwapCover，必须读到同一个方向（否则第一个消费掉登记后，后面的全成默认 +1）。
 */
export function takeTrackChangeDirection(swapKey: string): 1 | -1 {
    if (takenTrackKey === swapKey) return takenTrackDir
    takenTrackKey = swapKey
    takenTrackDir = performance.now() - pendingTrackDirAt < 1500 ? pendingTrackDir : 1
    pendingTrackDir = 1
    pendingTrackDirAt = 0
    return takenTrackDir
}
