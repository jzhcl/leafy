/**
 * 微交互：只在「用户操作的那一刻」播一次的动效，用 WAAPI 直接驱动元素。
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
