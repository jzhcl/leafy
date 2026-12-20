import { useCallback, useEffect, useRef, useState } from 'react'
import type {
    CSSProperties,
    MouseEvent as ReactMouseEvent,
    PointerEvent as ReactPointerEvent,
} from 'react'
import { Icon } from '@renderer/components/Icon'
import { Cover } from '@renderer/components/ui/Cover'
import { ScrollArea } from '@renderer/components/ui/ScrollArea'
import { Select } from '@renderer/components/ui/Select'
import { useNavigateTo } from '@renderer/hooks/useNavigateTo'
import { useSettingsStore } from '@renderer/store'
import {
    RECOMMEND_SECTIONS,
    fetchRecommendPage,
    type RecommendSectionDef,
    type RecommendSource,
} from './recommendService'
import {
    recommendPlaylistPath,
    recommendTopListPath,
    rememberPlaylistSummary,
    rememberTopListSummary,
} from './recommendNavigation'
import { RecommendSongGrid } from './RecommendSongGrid'
import { formatCount } from './recommendFormat'

/**
 * 推荐页（路由 /recommend，默认首页）。
 *
 * 页面没有页头，直接从内容区开始；四个内容区固定顺序（推荐歌单 → 每日推荐 → 排行榜 → 新歌推荐），
 * 每个内容区独立对应一条聚合契约命令、独立加载与失败重试：
 *  - 首屏请求 scope='all' 一次拿齐可服务插件结果：默认展示第一个插件的结果，>1 个插件时标题行右侧出 Select；
 *  - 选中来源记进 settings['recommend.sources']，下次优先使用（不可用则回落第一个）；
 *  - 左右箭头 / 容器内左右拖拽翻页：拖拽时内容跟手，松手过阈值触发翻页；请求中禁用防连点，
 *    且保留旧内容直到新页到达再整页滑动切换（旧页滑出 + 新页滑入，动画起点承接拖拽位移）；
 *  - 翻页 / 切源 / 加载 / 失败互不影响其它内容区，没有插件支持的内容区整块隐藏。
 */

type SectionItem =
    | leafy.Plugin.RecommendSongItem
    | leafy.Plugin.RecommendPlaylistSummary
    | leafy.Plugin.TopListSummary

type PageDirection = 'next' | 'prev'

interface SourceOption {
    pluginId: string
    pluginName: string
}

interface ViewState {
    phase: 'loading' | 'ready' | 'error' | 'hidden'
    items: SectionItem[]
    isEnd: boolean
    /** 当前展示（或正在加载）的页码，重试按它重发 */
    page: number
    error?: string
}

/** 正在滑出的上一页快照（仅在翻页动画期间存在） */
interface OutgoingView {
    items: SectionItem[]
    page: number
    dir: PageDirection
}

/** 已加载页缓存：拖动时用来预览相邻页，翻回已看过的页也不再请求 */
interface CachedPage {
    items: SectionItem[]
    isEnd: boolean
}

const INITIAL_VIEW: ViewState = { phase: 'loading', items: [], isEnd: true, page: 1 }
const PAGE_ANIM_MS = 420
const DRAG_THRESHOLD = 60
const SNAP_BACK_MS = 190
const pageCacheKey = (pluginId: string, page: number): string => `${pluginId}:${page}`

export function RecommendPage() {
    const [layoutRev, setLayoutRev] = useState(0)
    const bumpLayout = useCallback(() => setLayoutRev((v) => v + 1), [])

    return (
        <div className="content-page recommend-page">
            <ScrollArea
                className="recommend-scroll"
                scrollClassName="recommend-scroll-view"
                trigger="hover"
                autoHide
                deps={[layoutRev]}
            >
                <div className="recommend-sections">
                    {RECOMMEND_SECTIONS.map((def) => (
                        <RecommendSection key={def.key} def={def} onLayoutChange={bumpLayout}/>
                    ))}
                </div>
            </ScrollArea>
        </div>
    )
}

function RecommendSection({
    def,
    onLayoutChange,
}: {
    def: RecommendSectionDef
    onLayoutChange: () => void
}) {
    const { command, pageSize, kind } = def
    const navigateTo = useNavigateTo()

    const [sources, setSources] = useState<SourceOption[]>([])
    const [selected, setSelected] = useState('')
    const [view, setView] = useState<ViewState>(INITIAL_VIEW)
    const [pending, setPending] = useState(false)
    const [outgoing, setOutgoing] = useState<OutgoingView | null>(null)
    /** 拖拽期间当前页的水平位移（px，负数=向左拖/下一页方向） */
    const [dragX, setDragX] = useState(0)
    const [dragging, setDragging] = useState(false)
    /** 拖拽方向（决定展示左侧还是右侧的相邻页） */
    const [dragDir, setDragDir] = useState<PageDirection | null>(null)
    /** 松手未过阈值后的回弹窗口：期间相邻页仍保留，跟着滑回边缘 */
    const [snapBacking, setSnapBacking] = useState(false)
    /** 拖拽松手时的位移（px 绝对值），作为翻页动画的起始偏移 */
    const [dragShift, setDragShift] = useState(0)

    // 最新 view 快照：异步回调里拿「翻页前正在展示的那一页」
    const viewRef = useRef(view)
    viewRef.current = view
    // 请求代际：切源 / 翻页 / 重试 / 卸载时旧请求的响应作废
    const seqRef = useRef(0)
    // 已加载页缓存：key = `${pluginId}:${page}`
    const pageCacheRef = useRef<Map<string, CachedPage>>(new Map())
    // 拖拽翻页：pointerdown 时在 window 上挂 pointermove/up/cancel
    const dragCleanupRef = useRef<(() => void) | null>(null)
    const snapTimerRef = useRef(0)
    const suppressClickRef = useRef(false)

    useEffect(
        () => () => {
            dragCleanupRef.current?.()
            if (snapTimerRef.current) window.clearTimeout(snapTimerRef.current)
        },
        [],
    )

    // 翻页动画结束后清掉滑出的旧层（动画时长 + 余量）
    useEffect(() => {
        if (!outgoing) return
        const timer = window.setTimeout(() => {
            setOutgoing(null)
            setDragX(0)
            setDragShift(0)
            setDragging(false)
            setDragDir(null)
            setSnapBacking(false)
        }, PAGE_ANIM_MS + 40)
        return () => window.clearTimeout(timer)
    }, [outgoing])

    const resetDrag = () => {
        if (snapTimerRef.current) {
            window.clearTimeout(snapTimerRef.current)
            snapTimerRef.current = 0
        }
        setDragX(0)
        setDragShift(0)
        setDragging(false)
        setDragDir(null)
        setSnapBacking(false)
    }

    const loadInitial = useCallback(async () => {
        const seq = ++seqRef.current
        setPending(false)
        setOutgoing(null)
        pageCacheRef.current.clear()
        resetDrag()
        setView({ phase: 'loading', items: [], isEnd: true, page: 1 })
        const res = await fetchRecommendPage<SectionItem>(command, {
            page: 1,
            pageSize,
            scope: 'all',
            appendOwner: kind === 'songs',
        })
        if (seq !== seqRef.current) return

        if (res.unsupported) {
            setSources([])
            setSelected('')
            setView({ phase: 'hidden', items: [], isEnd: true, page: 1 })
            return
        }
        if (res.requestError) {
            setSources([])
            setSelected('')
            setView({ phase: 'error', items: [], isEnd: true, page: 1, error: res.requestError })
            return
        }

        const opts = res.sources.map((s) => ({ pluginId: s.pluginId, pluginName: s.pluginName }))
        setSources(opts)
        const remembered = useSettingsStore.getState().settings['recommend.sources'][command]
        const pickId = opts.find((o) => o.pluginId === remembered)?.pluginId ?? opts[0]?.pluginId ?? ''
        setSelected(pickId)

        const picked = res.sources.find((s) => s.pluginId === pickId)
        if (picked?.success) {
            pageCacheRef.current.set(pageCacheKey(pickId, 1), {
                items: picked.items,
                isEnd: picked.isEnd,
            })
        }
        applySource(picked, 1)
    }, [command, pageSize, kind])

    const loadPage = useCallback(
        async (targetPage: number, pluginId: string, direction: PageDirection | null = null) => {
            const seq = ++seqRef.current
            // 已有内容时保留旧页继续显示（不塌高度），等新页回来再做整页滑动
            if (viewRef.current.phase === 'ready') {
                setPending(true)
            } else {
                setView({ phase: 'loading', items: [], isEnd: true, page: targetPage })
            }
            const res = await fetchRecommendPage<SectionItem>(command, {
                page: targetPage,
                pageSize,
                scope: pluginId,
                appendOwner: kind === 'songs',
            })
            if (seq !== seqRef.current) return
            setPending(false)

            if (res.unsupported) {
                setOutgoing(null)
                resetDrag()
                setView({ phase: 'hidden', items: [], isEnd: true, page: targetPage })
                return
            }
            if (res.requestError) {
                setOutgoing(null)
                resetDrag()
                setView({ phase: 'error', items: [], isEnd: true, page: targetPage, error: res.requestError })
                return
            }
            const picked = res.sources.find((s) => s.pluginId === pluginId) ?? res.sources[0]
            if (picked?.success) {
                pageCacheRef.current.set(pageCacheKey(picked.pluginId || pluginId, targetPage), {
                    items: picked.items,
                    isEnd: picked.isEnd,
                })
            }
            applySource(picked, targetPage, direction)
        },
        [command, pageSize, kind],
    )

    function applySource(
        source: RecommendSource<SectionItem> | undefined,
        page: number,
        direction: PageDirection | null = null,
    ) {
        if (!source) {
            setOutgoing(null)
            resetDrag()
            setView({ phase: 'error', items: [], isEnd: true, page, error: '没有插件返回推荐内容' })
            return
        }
        if (!source.success) {
            setOutgoing(null)
            resetDrag()
            setView({
                phase: 'error',
                items: [],
                isEnd: true,
                page,
                error: source.error ?? '获取推荐内容失败',
            })
            return
        }
        const prev = viewRef.current
        if (direction && prev.phase === 'ready' && prev.items.length > 0) {
            setOutgoing({ items: prev.items, page: prev.page, dir: direction })
        } else {
            setOutgoing(null)
            resetDrag()
        }
        setView({ phase: 'ready', items: source.items, isEnd: source.isEnd, page })
    }

    useEffect(() => {
        void loadInitial()
        return () => {
            // 卸载作废在途请求，避免 setState on unmounted
            seqRef.current++
        }
    }, [loadInitial])

    // 内容高度变化 → 通知页面重算 ScrollArea 滑块
    useEffect(() => {
        onLayoutChange()
    }, [view, pending, outgoing, sources.length, selected, onLayoutChange])

    const handleSourceChange = (pluginId: string) => {
        if (pluginId === selected || view.phase === 'loading' || pending) return
        setSelected(pluginId)
        const next = {
            ...useSettingsStore.getState().settings['recommend.sources'],
            [command]: pluginId,
        }
        useSettingsStore.getState().setSetting('recommend.sources', next)
        void loadPage(1, pluginId)
    }

    const retry = () => {
        if (sources.length === 0 || !selected) void loadInitial()
        else void loadPage(view.page, selected)
    }

    function switchToCachedPage(targetPage: number, direction: PageDirection): boolean {
        const cached = pageCacheRef.current.get(pageCacheKey(selected, targetPage))
        if (!cached) return false
        const prev = viewRef.current
        if (prev.phase === 'ready' && prev.items.length > 0) {
            setOutgoing({ items: prev.items, page: prev.page, dir: direction })
        }
        setView({ phase: 'ready', items: cached.items, isEnd: cached.isEnd, page: targetPage })
        return true
    }

    const goPrev = () => {
        if (view.phase !== 'ready' || pending || view.page <= 1) return
        if (switchToCachedPage(view.page - 1, 'prev')) return
        void loadPage(view.page - 1, selected, 'prev')
    }

    const goNext = () => {
        if (view.phase !== 'ready' || pending || view.isEnd) return
        if (switchToCachedPage(view.page + 1, 'next')) return
        void loadPage(view.page + 1, selected, 'next')
    }

    // 容器内左右拖拽翻页：拖拽中当前页跟手位移，相邻页若已加载则贴着另一侧一起移动；
    // 方向不可用时该方向滑不动（保持归零）；松手过阈值触发翻页，否则回弹。
    const onBodyPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (e.button !== 0 || view.phase !== 'ready' || pending) return
        dragCleanupRef.current?.()
        if (snapTimerRef.current) {
            window.clearTimeout(snapTimerRef.current)
            snapTimerRef.current = 0
        }
        setSnapBacking(false)
        const startX = e.clientX
        const startY = e.clientY
        const pointerId = e.pointerId
        const canNext = !view.isEnd
        const canPrev = view.page > 1

        let axis: 'x' | 'y' | null = null
        let lastDir: PageDirection | null = null
        let latest = 0
        let raf = 0

        const cleanup = () => {
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('pointerup', onUp)
            window.removeEventListener('pointercancel', onCancel)
            if (raf) cancelAnimationFrame(raf)
            dragCleanupRef.current = null
        }
        const applyDrag = () => {
            raf = 0
            setDragX(latest)
        }
        const onMove = (ev: globalThis.PointerEvent) => {
            if (ev.pointerId !== pointerId) return
            const dx = ev.clientX - startX
            const dy = ev.clientY - startY
            if (!axis) {
                if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return
                axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'
                if (axis === 'y') {
                    // 垂直手势交还给滚动
                    cleanup()
                    return
                }
                setDragging(true)
            }
            if (axis !== 'x') return
            const dir: PageDirection = dx < 0 ? 'next' : 'prev'
            if (dir !== lastDir) {
                lastDir = dir
                setDragDir(dir)
            }
            const wrongDir = dir === 'next' ? !canNext : !canPrev
            // 无相邻页的方向不跟手（滑不动）
            latest = wrongDir ? 0 : dx
            if (!raf) raf = requestAnimationFrame(applyDrag)
        }
        const finish = (clientX: number, cancelled: boolean) => {
            cleanup()
            if (axis !== 'x') {
                setDragging(false)
                return
            }
            const rawDx = clientX - startX
            const dir: PageDirection = rawDx < 0 ? 'next' : 'prev'
            const can = dir === 'next' ? canNext : canPrev
            if (cancelled || !can || Math.abs(rawDx) < DRAG_THRESHOLD) {
                if (Math.abs(rawDx) >= 10) {
                    // 拖了一下但没翻页：也抑制 click，避免误触卡片 / 按钮
                    suppressClickRef.current = true
                    window.setTimeout(() => {
                        suppressClickRef.current = false
                    }, 80)
                }
                setDragging(false)
                setDragX(0)
                setSnapBacking(true)
                snapTimerRef.current = window.setTimeout(() => {
                    snapTimerRef.current = 0
                    setSnapBacking(false)
                    setDragDir(null)
                }, SNAP_BACK_MS)
                return
            }
            // 拖拽结束后抑制紧随其后的 click，避免误触卡片 / 按钮
            suppressClickRef.current = true
            window.setTimeout(() => {
                suppressClickRef.current = false
            }, 80)
            setDragging(false)
            setDragX(latest)
            setDragShift(Math.abs(rawDx))
            if (dir === 'next') goNext()
            else goPrev()
        }
        const onUp = (ev: globalThis.PointerEvent) => {
            if (ev.pointerId !== pointerId) return
            finish(ev.clientX, false)
        }
        const onCancel = (ev: globalThis.PointerEvent) => {
            if (ev.pointerId !== pointerId) return
            finish(0, true)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onCancel)
        dragCleanupRef.current = cleanup
    }

    const onBodyClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
        if (!suppressClickRef.current) return
        suppressClickRef.current = false
        e.preventDefault()
        e.stopPropagation()
    }

    if (view.phase === 'hidden') return null

    const openPlaylist = (item: leafy.Plugin.RecommendPlaylistSummary) => {
        rememberPlaylistSummary(selected, item)
        navigateTo(recommendPlaylistPath(selected, item.pluginPlaylistId))
    }
    const openTopList = (item: leafy.Plugin.TopListSummary) => {
        rememberTopListSummary(selected, item)
        navigateTo(recommendTopListPath(selected, item.pluginTopListId))
    }

    const renderItems = (items: SectionItem[]) => {
        if (items.length === 0) {
            return (
                <div className={`recommend-state recommend-state--${kind}`}>
                    <span>暂无内容</span>
                </div>
            )
        }
        if (kind === 'songs') {
            return (
                <RecommendSongGrid
                    songs={items as leafy.Plugin.RecommendSongItem[]}
                    resetKey={`${command}:${selected}`}
                    showReason={def.key === 'daily'}
                />
            )
        }
        if (kind === 'playlists') {
            return (
                <div className="recommend-card-grid">
                    {(items as leafy.Plugin.RecommendPlaylistSummary[]).map((item) => (
                        <RecommendPlaylistCard
                            key={item.pluginPlaylistId}
                            item={item}
                            onOpen={openPlaylist}
                        />
                    ))}
                </div>
            )
        }
        return (
            <div className="recommend-card-grid">
                {(items as leafy.Plugin.TopListSummary[]).map((item) => (
                    <RecommendTopListCard
                        key={item.pluginTopListId}
                        item={item}
                        onOpen={openTopList}
                    />
                ))}
            </div>
        )
    }

    const options = sources.map((s) => ({ value: s.pluginId, label: s.pluginName }))
    const prevDisabled = view.phase !== 'ready' || pending || view.page <= 1
    const nextDisabled = view.phase !== 'ready' || pending || view.isEnd
    const slideDir = outgoing?.dir ?? null
    const viewportStyle =
        dragShift > 0 ? ({ '--drag-shift': `${dragShift}px` } as CSSProperties) : undefined
    const currentLayerStyle: CSSProperties | undefined = outgoing
        ? undefined
        : {
            transform: `translateX(${dragX}px)`,
            transition: dragging ? 'none' : 'transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1)',
        }
    // 拖拽/回弹期间显示相邻已加载页（未加载则留白）
    const neighborPage = dragDir
        ? dragDir === 'next'
            ? view.page + 1
            : view.page - 1
        : 0
    const neighborCanShow =
        dragDir !== null &&
        (dragDir === 'next' ? !view.isEnd : view.page > 1) &&
        (dragging || snapBacking)
    const neighbor =
        neighborCanShow && neighborPage > 0
            ? pageCacheRef.current.get(pageCacheKey(selected, neighborPage))
            : undefined
    const neighborStyle: CSSProperties | undefined = dragDir
        ? {
            transform:
                dragDir === 'next'
                    ? `translateX(calc(100% + ${dragX}px))`
                    : `translateX(calc(-100% + ${dragX}px))`,
            transition: dragging ? 'none' : 'transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1)',
        }
        : undefined

    return (
        <section className="recommend-section" aria-label={def.title}>
            <div className="recommend-section-head">
                <h2 className="recommend-section-title">{def.title}</h2>
                {sources.length > 1 && (
                    <Select
                        className="recommend-source-select"
                        contentClassName="recommend-source-content"
                        value={selected}
                        options={options}
                        onChange={handleSourceChange}
                        title="切换来源插件"
                        disabled={view.phase === 'loading' || pending}
                    />
                )}
            </div>

            <div className="recommend-pager">
                <button
                    type="button"
                    className="recommend-arrow recommend-arrow--prev center"
                    title="上一页"
                    aria-label="上一页"
                    disabled={prevDisabled}
                    onClick={goPrev}
                >
                    <Icon name="chevron-left" size={18}/>
                </button>

                <div
                    className="recommend-section-body"
                    onPointerDown={onBodyPointerDown}
                    onClickCapture={onBodyClickCapture}
                    onDragStart={(e) => e.preventDefault()}
                >
                    {view.phase === 'loading' ? (
                        <div className={`recommend-state recommend-state--${kind}`}>
                            <span>加载中…</span>
                        </div>
                    ) : view.phase === 'error' ? (
                        <div className={`recommend-state recommend-state--${kind}`}>
                            <span className="recommend-state-text">{view.error || '加载失败'}</span>
                            <button className="content-retry" type="button" onClick={retry}>
                                重试
                            </button>
                        </div>
                    ) : (
                        <div className="recommend-pager-viewport" style={viewportStyle}>
                            {neighbor && dragDir ? (
                                <div
                                    key={`neighbor:${dragDir}:${neighborPage}`}
                                    className="recommend-page-layer recommend-page-layer--neighbor"
                                    style={neighborStyle}
                                    aria-hidden="true"
                                >
                                    {renderItems(neighbor.items)}
                                </div>
                            ) : null}
                            {outgoing && slideDir ? (
                                <div
                                    key={`out:${outgoing.page}:${selected}`}
                                    className={`recommend-page-layer recommend-page-layer--out recommend-page-layer--out-${slideDir}`}
                                    aria-hidden="true"
                                >
                                    {renderItems(outgoing.items)}
                                </div>
                            ) : null}
                            <div
                                key={`in:${selected}:${view.page}`}
                                className={
                                    slideDir
                                        ? `recommend-page-layer recommend-page-layer--in recommend-page-layer--in-${slideDir}`
                                        : 'recommend-page-layer'
                                }
                                style={currentLayerStyle}
                            >
                                {renderItems(view.items)}
                            </div>
                        </div>
                    )}
                </div>

                <button
                    type="button"
                    className="recommend-arrow recommend-arrow--next center"
                    title="下一页"
                    aria-label="下一页"
                    disabled={nextDisabled}
                    onClick={goNext}
                >
                    <Icon name="chevron-right" size={18}/>
                </button>
            </div>
        </section>
    )
}

function RecommendPlaylistCard({
    item,
    onOpen,
}: {
    item: leafy.Plugin.RecommendPlaylistSummary
    onOpen: (item: leafy.Plugin.RecommendPlaylistSummary) => void
}) {
    const meta = [
        item.trackCount && item.trackCount > 0 ? `${item.trackCount}首` : '',
        item.playCount && item.playCount > 0 ? `${formatCount(item.playCount)}播放` : '',
    ]
        .filter(Boolean)
        .join(' · ')

    return (
        <button
            type="button"
            className="recommend-card"
            title={item.name}
            onClick={() => onOpen(item)}
        >
            <span className="recommend-card-cover">
                <Cover pic={item.pic} className="recommend-card-img" lazy/>
            </span>
            <span className="recommend-card-name">{item.name}</span>
            {meta ? <span className="recommend-card-meta ellipsis">{meta}</span> : null}
        </button>
    )
}

function RecommendTopListCard({
    item,
    onOpen,
}: {
    item: leafy.Plugin.TopListSummary
    onOpen: (item: leafy.Plugin.TopListSummary) => void
}) {
    const meta =
        (item.updateFrequency || '').trim() ||
        (item.trackCount && item.trackCount > 0 ? `${item.trackCount}首` : '')
    const previewPics = (item.topSongs ?? [])
        .map((s) => s.pic)
        .filter((pic): pic is string => typeof pic === 'string' && pic.length > 0)
        .slice(0, 3)
    const collage = previewPics.length >= 2

    return (
        <button
            type="button"
            className="recommend-card"
            title={item.name}
            onClick={() => onOpen(item)}
        >
            <span
                className={
                    collage ? 'recommend-card-cover recommend-card-cover--collage' : 'recommend-card-cover'
                }
            >
                {collage ? (
                    previewPics.map((pic, i) => (
                        <Cover
                            key={`${pic}-${i}`}
                            pic={pic}
                            className={`recommend-card-img recommend-card-collage recommend-card-collage--${i}`}
                            lazy
                        />
                    ))
                ) : (
                    <Cover pic={previewPics[0] ?? item.pic} className="recommend-card-img" lazy/>
                )}
            </span>
            <span className="recommend-card-name">{item.name}</span>
            {meta ? <span className="recommend-card-meta ellipsis">{meta}</span> : null}
        </button>
    )
}
