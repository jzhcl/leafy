import { useEffect, useRef } from 'react'
import { motionEnabled } from '@renderer/lib/motion'
import { usePlayerStore } from '@renderer/store'

/** 唱盘稳定转速（rad/s） */
const OMEGA = (Math.PI * 2) / 20
/** 起转 / 刹停的一阶速率：起转慢一点（约 0.7s 到 63%），刹停靠「摩擦」更快收（约 0.36s） */
const SPIN_UP = 1.5
const BRAKE = 2.8
/** 唱臂：暂停时停在外侧，播放时摆上盘面；再随播放进度略微往内走 */
const ARM_REST = 0
const ARM_PLAY = 24
const ARM_PROGRESS = 6
/** 唱臂枢轴在 SVG viewBox（100×100）里的坐标，与 PlayView 的 <g> / play.css 的 .play-disc-arm 对应。
    盘半径 46（舞台的 92%）：0° 时唱针 (101, 49) 距圆心 51.0，在盘外；+24° 后落到约 35.2（76% 半径）。 */
const PIVOT_X = 99
const PIVOT_Y = 10

/** 阻尼弹簧（response 秒、damping 比值）：唱臂摆上去带一点回弹，不是匀速停到位 */
class Spring {
    v: number
    target: number
    private vel = 0
    private k: number
    private c: number

    constructor(v: number, response: number, damping: number) {
        this.v = v
        this.target = v
        this.k = (Math.PI * 2 / response) ** 2
        this.c = (2 * damping * Math.PI * 2) / response
    }

    step(dt: number): number {
        if (this.v === this.target && this.vel === 0) return this.v
        const n = Math.max(1, Math.ceil(dt * 240))
        const h = dt / n
        for (let i = 0; i < n; i++) {
            this.vel += (-this.k * (this.v - this.target) - this.c * this.vel) * h
            this.v += this.vel * h
        }
        return this.v
    }
}

/**
 * 唱盘转动 + 唱臂摆动。
 *
 * 每帧推进角速度：播放时扭矩慢慢把转速带上来（约 2s 到 95%），暂停时靠摩擦衰减停住（约 1s），
 * 盘面停在当时的方位而不是被复位。
 * 唱臂挂在 `.play-disc-wrap` 的 SVG 上，枢轴固定；暂停时停在外侧，播放时用弹簧摆到盘面上，
 * 并随进度略微内移。
 *
 * 返回两个 ref：discRef 挂 `.play-disc`，armRef 挂唱臂的 `<g>`（transform 由这里写 attribute）。
 */
export function useVinylSpin(playing: boolean) {
    const discRef = useRef<HTMLDivElement>(null)
    const armRef = useRef<SVGGElement>(null)
    const playingRef = useRef(playing)

    useEffect(() => {
        playingRef.current = playing
    }, [playing])

    useEffect(() => {
        const disc = discRef.current
        const arm = armRef.current
        if (!disc) return

        // 动效关闭：不转、唱臂直接给到位
        if (!motionEnabled()) {
            disc.style.transform = ''
            arm?.setAttribute('transform', `rotate(${playing ? ARM_PLAY : ARM_REST} ${PIVOT_X} ${PIVOT_Y})`)
            return
        }

        let angle = 0
        let omega = 0
        let raf = 0
        let last = 0
        const armSpring = new Spring(ARM_REST, 0.5, 0.72)

        const frame = (now: number) => {
            const dt = last ? Math.min((now - last) / 1000, 0.05) : 1 / 60
            last = now
            const on = playingRef.current
            // 转速一阶跟随目标：播放时慢慢起转，暂停时按更快的「摩擦」衰减
            omega += (on ? OMEGA - omega : -omega) * (1 - Math.exp(-dt * (on ? SPIN_UP : BRAKE)))
            angle = (angle + omega * dt) % (Math.PI * 2)
            disc.style.transform = `rotate(${((angle * 180) / Math.PI).toFixed(2)}deg)`

            const st = usePlayerStore.getState()
            const frac = st.duration > 0 ? Math.min(1, Math.max(0, st.currentTime / st.duration)) : 0
            armSpring.target = on ? ARM_PLAY + frac * ARM_PROGRESS : ARM_REST
            arm?.setAttribute('transform', `rotate(${armSpring.step(dt).toFixed(2)} ${PIVOT_X} ${PIVOT_Y})`)

            raf = requestAnimationFrame(frame)
        }
        raf = requestAnimationFrame(frame)
        return () => cancelAnimationFrame(raf)
    }, [])

    return { discRef, armRef }
}
