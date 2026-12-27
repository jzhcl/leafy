import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { motionEnabled } from '@renderer/lib/motion'
import { usePlayerStore } from '@renderer/store'

const TAU = Math.PI * 2
/** 唱盘稳定转速（rad/s） */
const OMEGA = TAU / 20
/** 起转 / 刹停的一阶速率：起转慢一点（约 0.7s 到 63%），刹停靠「摩擦」更快收（约 0.36s） */
const SPIN_UP = 1.5
const BRAKE = 2.8
/** 换歌时盘面转到正位（最近的 360° 整数倍）的时长；归正后才放行换图（SwapCover 540ms） */
const SETTLE_MS = 420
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
 * 唱盘转动 + 唱臂摆动 + 换歌归正。
 *
 * 每帧推进角速度：播放时扭矩慢慢把转速带上来（约 2s 到 95%），暂停时靠摩擦衰减停住（约 1s），
 * 盘面停在当时的方位。
 * 换歌（songKey 变）分两步：先让盘面在 SETTLE_MS 内按 ease-in-out 转到最近的 360° 整数倍
 * （正位，旧封面跟着转正），归正完成才把 settledKey 推到新歌（随后从零起转）——
 * 播放详情页据此「先归正、再切图」：切图时盘在正位，滑动方向自然水平、新图落定接近 0°。
 * 唱臂挂在 `.play-disc-wrap` 的 SVG 上，枢轴固定；暂停时停在外侧，播放时用弹簧摆到盘面上，
 * 并随进度略微内移。
 *
 * 返回两个 ref（discRef 挂 `.play-disc`，armRef 挂唱臂的 `<g>`）和 settledKey（盘已归正、可以换图的歌曲键）。
 */
export function useVinylSpin(playing: boolean, songKey: string) {
    const discRef = useRef<HTMLDivElement>(null)
    const armRef = useRef<SVGGElement>(null)
    const playingRef = useRef(playing)
    const songKeyRef = useRef(songKey)
    // 盘面已归正（或无需归位）的歌曲键：换图以它为闸门
    const [settledKey, setSettledKey] = useState(songKey)

    useEffect(() => {
        playingRef.current = playing
    }, [playing])

    // layout effect 同步：换歌那一帧的 rAF 就能看到新键并开始归位，不会晚一帧
    useLayoutEffect(() => {
        songKeyRef.current = songKey
    }, [songKey])

    // 动效关闭时不跑 rAF：换歌直接放行
    useEffect(() => {
        if (!motionEnabled()) setSettledKey(songKey)
    }, [songKey])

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
        let lastKey = songKeyRef.current
        let settle: { from: number; delta: number; elapsed: number } | null = null
        let raf = 0
        let last = 0
        const armSpring = new Spring(ARM_REST, 0.5, 0.72)

        const frame = (now: number) => {
            const dt = last ? Math.min((now - last) / 1000, 0.05) : 1 / 60
            last = now

            if (songKeyRef.current !== lastKey) {
                lastKey = songKeyRef.current
                // 换歌：先归正 —— 平滑转到最近的 360° 整数倍，转速清零
                const target = Math.round(angle / TAU) * TAU
                const delta = target - angle
                omega = 0
                if (Math.abs(delta) < 1e-3) {
                    angle = target
                    settle = null
                    setSettledKey(lastKey)
                } else {
                    settle = { from: angle, delta, elapsed: 0 }
                }
            }

            if (settle) {
                settle.elapsed += dt
                const u = Math.min(1, settle.elapsed / (SETTLE_MS / 1000))
                const e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2
                angle = settle.from + settle.delta * e
                if (u >= 1) {
                    angle = settle.from + settle.delta
                    settle = null
                    // 盘已归正：放行换图（新歌从正位起转）
                    setSettledKey(lastKey)
                }
            } else {
                const on = playingRef.current
                // 转速一阶跟随目标：播放时慢慢起转，暂停时按更快的「摩擦」衰减
                omega += (on ? OMEGA - omega : -omega) * (1 - Math.exp(-dt * (on ? SPIN_UP : BRAKE)))
                angle = (angle + omega * dt) % TAU
            }

            const deg = (angle * 180) / Math.PI
            disc.style.transform = `rotate(${deg.toFixed(2)}deg)`

            const on = playingRef.current
            const st = usePlayerStore.getState()
            const frac = st.duration > 0 ? Math.min(1, Math.max(0, st.currentTime / st.duration)) : 0
            armSpring.target = on ? ARM_PLAY + frac * ARM_PROGRESS : ARM_REST
            arm?.setAttribute('transform', `rotate(${armSpring.step(dt).toFixed(2)} ${PIVOT_X} ${PIVOT_Y})`)

            raf = requestAnimationFrame(frame)
        }
        raf = requestAnimationFrame(frame)
        return () => cancelAnimationFrame(raf)
    }, [])

    return { discRef, armRef, settledKey }
}
