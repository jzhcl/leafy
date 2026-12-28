import { useCallback, useEffect, useRef, useState } from 'react'
import type { IconName } from '@assets/icons'
import { Icon } from '@renderer/components/Icon'
import { Cover } from '@renderer/components/ui/Cover'
import { ScrollArea } from '@renderer/components/ui/ScrollArea'
import { Select } from '@renderer/components/ui/Select'
import { useNavigateTo } from '@renderer/hooks/useNavigateTo'
import { useSettingsStore } from '@renderer/store'
import { usePluginStore } from '@renderer/store/pluginStore'
import {
    RECOMMEND_SECTIONS,
    fetchRecommendPage,
    peekRecommendPage,
    type RecommendSectionDef,
    type RecommendSectionKey,
    type RecommendSource,
} from './recommendService'
import {
    recommendPlaylistPath,
    recommendTopListPath,
    rememberPlaylistSummary,
    rememberTopListSummary,
} from './recommendNavigation'
import { RecommendSongGrid } from './RecommendSongGrid'
import { RecommendSectionSkeleton } from './RecommendSkeleton'
import { formatCount } from '@shared/format'

/**
 * 推荐页（路由 /recommend，默认首页）。
 *
 * 页面没有页头，直接从内容区开始；四个内容区固定顺序（推荐歌单 → 每日推荐 → 排行榜 → 新歌推荐），
 * 每个内容区独立对应一条聚合契约命令、独立加载与失败重试：
 *  - 首屏请求 scope='all' 一次拿齐可服务插件结果：默认展示第一个插件的结果，>1 个插件时标题行右侧出 Select；
 *  - 选中来源记进 settings['recommend.sources']，下次优先使用（不可用则回落第一个）；
 *  - 左右箭头翻页：请求中禁用防连点，且保留旧内容直到新页到达再整页滑动切换
 *    （旧页滑出 + 新页滑入）；已加载页命中缓存不再请求；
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

const INITIAL_VIEW: ViewState = { phase: 'loading', items: [], isEnd: true, page: 1 }
const PAGE_ANIM_MS = 420

/** 从宿主结果缓存同步还原首屏状态 */
interface HydratedView {
    sources: SourceOption[]
    selected: string
    view: ViewState
}

function readCachedInitial(def: RecommendSectionDef): HydratedView | null {
    const { command, pageSize, kind } = def
    const res = peekRecommendPage<SectionItem>(command, {
        page: 1,
        pageSize,
        scope: 'all',
        appendOwner: kind === 'songs',
    })
    if (!res || res.unsupported || res.requestError) return null
    const sources = res.sources.map((s) => ({ pluginId: s.pluginId, pluginName: s.pluginName }))
    if (sources.length === 0) return null
    const remembered = useSettingsStore.getState().settings['recommend.sources'][command]
    const selected = sources.find((s) => s.pluginId === remembered)?.pluginId ?? sources[0]?.pluginId ?? ''
    const picked = res.sources.find((s) => s.pluginId === selected)
    if (!picked?.success) return null
    return {
        sources,
        selected,
        view: { phase: 'ready', items: picked.items, isEnd: picked.isEnd, page: 1 },
    }
}

export function RecommendPage() {
    const [layoutRev, setLayoutRev] = useState(0)
    const bumpLayout = useCallback(() => setLayoutRev((v) => v + 1), [])
    // 各内容区回报「无法服务」：四个区全隐藏时整页换成引导空态，不能交出一片空白
    const [hiddenSections, setHiddenSections] = useState<ReadonlySet<RecommendSectionKey>>(() => new Set())
    const handleHiddenChange = useCallback((key: RecommendSectionKey, hidden: boolean) => {
        setHiddenSections((prev) => {
            if (prev.has(key) === hidden) return prev
            const next = new Set(prev)
            if (hidden) next.add(key)
            else next.delete(key)
            return next
        })
    }, [])
    const allHidden = hiddenSections.size === RECOMMEND_SECTIONS.length

    return (
        <div className="content-page recommend-page">
            <ScrollArea
                className="recommend-scroll"
                scrollClassName="recommend-scroll-view"
                trigger="hover"
                autoHide
                deps={[layoutRev, allHidden]}
            >
                {allHidden ? (
                    <RecommendEmpty/>
                ) : (
                    <div className="recommend-sections">
                        {RECOMMEND_SECTIONS.map((def) => (
                            <RecommendSection
                                key={def.key}
                                def={def}
                                onLayoutChange={bumpLayout}
                                onHiddenChange={handleHiddenChange}
                            />
                        ))}
                    </div>
                )}
            </ScrollArea>
        </div>
    )
}

function RecommendSection({
    def,
    onLayoutChange,
    onHiddenChange,
}: {
    def: RecommendSectionDef
    onLayoutChange: () => void
    onHiddenChange: (key: RecommendSectionKey, hidden: boolean) => void
}) {
    const { key, command, pageSize, kind } = def
    const navigateTo = useNavigateTo()

    // 首帧尝试从宿主缓存还原
    const initRef = useRef<HydratedView | null | undefined>(undefined)
    if (initRef.current === undefined) initRef.current = readCachedInitial(def)
    const init = initRef.current
    const hydratedRef = useRef(init !== null)

    const [sources, setSources] = useState<SourceOption[]>(init?.sources ?? [])
    const [selected, setSelected] = useState(init?.selected ?? '')
    const [view, setView] = useState<ViewState>(init?.view ?? INITIAL_VIEW)
    const [pending, setPending] = useState(false)
    const [outgoing, setOutgoing] = useState<OutgoingView | null>(null)

    // 最新 view 快照：异步回调里拿「翻页前正在展示的那一页」
    const viewRef = useRef(view)
    viewRef.current = view
    // 请求代际：切源 / 翻页 / 重试 / 卸载时旧请求的响应作废
    const seqRef = useRef(0)

    // 翻页动画结束后清掉滑出的旧层（动画时长 + 余量）
    useEffect(() => {
        if (!outgoing) return
        const timer = window.setTimeout(() => setOutgoing(null), PAGE_ANIM_MS + 40)
        return () => window.clearTimeout(timer)
    }, [outgoing])

    // 本区无法服务（宿主说没有可用插件）时向页面报名，四个区全隐藏才显示整页空态
    useEffect(() => {
        onHiddenChange(key, view.phase === 'hidden')
    }, [key, view.phase, onHiddenChange])

    const loadInitial = useCallback(async () => {
        const seq = ++seqRef.current
        setPending(false)
        setOutgoing(null)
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
        applySource(picked, 1)
    }, [command, pageSize, kind])

    const loadPage = useCallback(
        async (targetPage: number, pluginId: string, direction: PageDirection | null = null) => {
            const seq = ++seqRef.current
            // 命中宿主缓存（含首屏 scope='all' 顺手缓存的单来源页）→ 直接切页，不置 pending
            const cached = peekRecommendPage<SectionItem>(command, {
                page: targetPage,
                pageSize,
                scope: pluginId,
                appendOwner: kind === 'songs',
            })
            const cachedPicked = cached && !cached.unsupported && !cached.requestError
                ? (cached.sources.find((s) => s.pluginId === pluginId) ?? cached.sources[0])
                : undefined
            if (cachedPicked?.success) {
                setPending(false)
                applySource(cachedPicked, targetPage, direction)
                return
            }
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
                setView({ phase: 'hidden', items: [], isEnd: true, page: targetPage })
                return
            }
            if (res.requestError) {
                setOutgoing(null)
                setView({ phase: 'error', items: [], isEnd: true, page: targetPage, error: res.requestError })
                return
            }
            const picked = res.sources.find((s) => s.pluginId === pluginId) ?? res.sources[0]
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
            setView({ phase: 'error', items: [], isEnd: true, page, error: '没有插件返回推荐内容' })
            return
        }
        if (!source.success) {
            setOutgoing(null)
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
        }
        setView({ phase: 'ready', items: source.items, isEnd: source.isEnd, page })
    }

    useEffect(() => {
        // 首屏已从宿主缓存还原：无需再请求，等到缓存过期后的下一次进入再刷新
        if (hydratedRef.current) return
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
        const res = peekRecommendPage<SectionItem>(command, {
            page: targetPage,
            pageSize,
            scope: selected,
            appendOwner: kind === 'songs',
        })
        if (!res || res.unsupported || res.requestError) return false
        const cached = res.sources.find((s) => s.pluginId === selected) ?? res.sources[0]
        if (!cached?.success) return false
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

                <div className="recommend-section-body">
                    {view.phase === 'loading' ? (
                        <RecommendSectionSkeleton kind={kind}/>
                    ) : view.phase === 'error' ? (
                        <div className={`recommend-state recommend-state--${kind}`}>
                            <span className="recommend-state-text">{view.error || '加载失败'}</span>
                            <button className="content-retry" type="button" onClick={retry}>
                                重试
                            </button>
                        </div>
                    ) : (
                        <div className="recommend-pager-viewport">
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
                <Cover pic={item.pic} className="recommend-card-img" lazy placeholder="skeleton"/>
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
                            placeholder="skeleton"
                        />
                    ))
                ) : (
                    <Cover pic={previewPics[0] ?? item.pic} className="recommend-card-img" lazy placeholder="skeleton"/>
                )}
            </span>
            <span className="recommend-card-name">{item.name}</span>
            {meta ? <span className="recommend-card-meta ellipsis">{meta}</span> : null}
        </button>
    )
}

/**
 * 推荐页整页空态：四个内容区都无法服务（首次安装还没有插件时默认如此）时显示，
 * 说明推荐内容的来源并直接把人送到插件设置页，而不是留下空白页。
 * 文案按已安装插件的实际状态分三种：未安装 / 有安装但全未启用 / 已启用但没有推荐能力。
 */
function RecommendEmpty() {
    const navigateTo = useNavigateTo()
    const installed = usePluginStore((s) => s.installed)
    const enabled = installed.filter((p) => p.state === 'enabled')

    let title = '还没有安装插件'
    let desc = '安装音乐插件后，这里会显示每日推荐、精选歌单和排行榜。'
    let action = '去安装插件'
    let icon: IconName = 'download'
    if (installed.length > 0) {
        icon = 'gear'
        if (enabled.length === 0) {
            title = '没有启用的插件'
            desc = '在插件设置中启用插件后，推荐内容会出现在这里。'
        } else {
            title = '暂无可用的推荐内容'
            desc = '当前启用的插件没有提供推荐内容，可以到插件设置里查看或安装其他插件。'
        }
        action = '打开插件设置'
    }

    return (
        <div className="recommend-empty">
            <span className="recommend-empty-icon" aria-hidden="true">
                <Icon name="music-note" size={30}/>
            </span>
            <h2 className="recommend-empty-title">{title}</h2>
            <p className="recommend-empty-desc">{desc}</p>
            <button
                type="button"
                className="content-play-btn recommend-empty-action"
                onClick={() => navigateTo('/settings/plugin')}
            >
                <Icon name={icon} size={16}/>
                <span>{action}</span>
            </button>
        </div>
    )
}
