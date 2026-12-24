import { memo, useEffect, useRef, useState, type Ref } from 'react'
import { toMediaUrl } from '@renderer/lib/utils'

/**
 * 封面地址：一律是可直接渲染的字符串（在线 `http(s)` 地址或本地 `file://` 副本）。
 *
 * 存储格式与渲染格式分离：库里存 `file://`，喂给 `<img>` 之前过一道 `toMediaUrl`
 * 转成 asset 协议 —— Tauri 的 WebView 拒绝从 http 源加载 `file://` 子资源。
 */
export type PicLike = string

// 所有懒加载封面共用一个 IntersectionObserver
const waiting = new WeakMap<Element, () => void>()
let probe: IntersectionObserver | null = null

/** 元素进入（或接近）视口时回调一次；返回取消函数 */
function onApproach(el: Element, notify: () => void): () => void {
    probe ??= new IntersectionObserver(
        (entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue
                const fire = waiting.get(entry.target)
                if (fire === undefined) continue
                waiting.delete(entry.target)
                probe?.unobserve(entry.target) // 命中即停止观察：显示过的封面不会回退
                fire()
            }
        },
        // 提前 300px 加载：滚到跟前时图片多半已就位，看不到占位图被换掉的闪动
        { rootMargin: '300px 0px' },
    )
    waiting.set(el, notify)
    probe.observe(el)
    return () => {
        waiting.delete(el)
        probe?.unobserve(el)
    }
}

/**
 * 封面图
 */
interface CoverProps {
    pic?: PicLike
    /** 图片与占位共用的类名 */
    className?: string
    /**
     * 懒加载。
     * 控制栏 / 导航栏 / 页头这类一眼可见的位置别开 —— 只会多一次「占位 → 图片」的切换。
     */
    lazy?: boolean
    /**
     * 占位形态：
     * - 'icon'（默认）：唱片 SVG 占位；
     * - 'skeleton'：骨架屏色块，图片加载完成前持续显示（推荐页用）。
     */
    placeholder?: 'icon' | 'skeleton'
}

function CoverImpl({ pic, className, lazy = false, placeholder = 'icon' }: CoverProps) {
    const src = pic ? toMediaUrl(pic) : undefined
    const skeleton = placeholder === 'skeleton'

    const hostRef = useRef<HTMLSpanElement | null>(null)
    const [near, setNear] = useState(false)
    // 加载失败的地址：只在「还是同一张图」时生效，换了图（src 变了）自动恢复
    const [failedSrc, setFailedSrc] = useState<string | undefined>(undefined)
    // 已加载完成的地址：骨架占位要一直撑到图片真正 load 完
    const [loadedSrc, setLoadedSrc] = useState<string | undefined>(undefined)

    // 懒加载登记：等占位图进入视口再换成 <img>（near 为 true 后不再观察）
    useEffect(() => {
        if (!lazy || near || !src) return
        const el = hostRef.current
        if (el === null) return
        return onApproach(el, () => setNear(true))
    }, [lazy, near, src])

    if (!src) {
        return skeleton
            ? <CoverSkeleton className={className} hostRef={hostRef} static/>
            : <CoverPlaceholder className={className} hostRef={hostRef}/>
    }

    if (src === failedSrc) {
        return skeleton
            ? <CoverSkeleton className={className} hostRef={hostRef} static/>
            : <CoverPlaceholder className={className} hostRef={hostRef}/>
    }

    if (lazy && !near) {
        return skeleton
            ? <CoverSkeleton className={className} hostRef={hostRef}/>
            : <CoverPlaceholder className={className} hostRef={hostRef}/>
    }

    // 骨架形态：图片未 load 完之前把骨架类挂在 img 自身上（空 img 透明，露出背后的骨架扫光）
    const loadingClass = skeleton && loadedSrc !== src ? ' cover-skeleton' : ''
    return (
        <img
            className={`${className ?? ''}${loadingClass}`}
            src={src}
            alt=""
            draggable={false}
            onLoad={() => setLoadedSrc(src)}
            // 加载失败退回占位，不留破图框
            onError={() => setFailedSrc(src)}
        />
    )
}

/** 内置唱片占位图 */
function CoverPlaceholder({ className, hostRef }: {
    className?: string
    /** 懒加载时由 Cover 传入：用占位元素本身充当视口探针 */
    hostRef?: Ref<HTMLSpanElement>
}) {
    return (
        <span ref={hostRef} className={`cover-placeholder${className ? ` ${className}` : ''}`}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <circle cx="12" cy="12" r="10"/>
                <circle cx="12" cy="12" r="3"/>
            </svg>
        </span>
    )
}

/** 骨架屏占位：几何完全继承传入的封面类名，只补一层扫光底色 */
function CoverSkeleton({ className, hostRef, static: isStatic = false }: {
    className?: string
    hostRef?: Ref<HTMLSpanElement>
    /** 无图 / 加载失败：保留骨架块形状但不再播放扫光 */
    static?: boolean
}) {
    const cls = `cover-skeleton${isStatic ? ' cover-skeleton--static' : ''}${className ? ` ${className}` : ''}`
    return <span ref={hostRef} className={cls} aria-hidden="true"/>
}

export const Cover = memo(CoverImpl)
