import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { closestCenter, DndContext, type DragEndEvent, PointerSensor, useSensor, useSensors, type PointerSensorOptions, } from '@dnd-kit/core'
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy, } from '@dnd-kit/sortable'
import { Icon } from '@renderer/components/Icon'

/** 导航栏拖拽阈值 */
const NAV_POINTER_SENSOR_OPTIONS: PointerSensorOptions = { activationConstraint: { distance: 3 } }
import { Popover } from '@renderer/components/ui/Popover'
import { AppLink } from '@renderer/components/ui/AppLink'
import { Cover } from '@renderer/components/ui/Cover'
import { ScrollArea } from '@renderer/components/ui/ScrollArea'
import { useNavigateTo } from '@renderer/hooks/useNavigateTo'
import { useRouter } from '@renderer/app/useRouter'
import { getPathname, subscribeLocation } from '@renderer/app/locationStore'
import { IS_CLASSIC_UI } from '@renderer/lib/uiMode'
import { useAutoScroll } from '@renderer/hooks/useAutoScroll'
import { isOk } from '@shared/result'
import { message } from '@renderer/lib/message'
import { generateId } from '@shared/utils'
import {
    createPlaylist,
    deletePlaylist,
    getNextPlaylistName,
    updatePlaylist,
} from '@renderer/features/playlist/playlistService'
import { usePlaylistStore, useRouteHistoryStore, useSettingsStore, useDownloadStore } from '@renderer/store'

// 固定导航项
const NAV_ITEMS = [
    { id: 'recommend', name: '推荐', to: '/recommend', icon: 'music-note' as const },
    { id: 'recent', name: '最近', to: '/recent', icon: 'clock-history' as const },
    { id: 'liked', name: '我喜欢', to: '/liked', icon: 'heart' as const },
    { id: 'local-download', name: '本地与下载', to: '/local-download', icon: 'download' as const },
]

// 歌单名最大长度
const PLAYLIST_NAME_MAX = 10

interface PlaylistItemProps {
    playlist: leafy.Playlist
    isEditing: boolean
    editValue: string
    pendingDelete: boolean
    onStartEdit: (playlist: leafy.Playlist) => void
    onCommitName: (playlist: leafy.Playlist) => void
    onCancelEdit: () => void
    onEditChange: (value: string) => void
    onRequestDelete: (id: string) => void
    onCancelDelete: () => void
    renderDeleteConfirm: (playlist: leafy.Playlist) => ReactNode
}

// 单个用户歌单项：可拖拽排序（仅展开态 / 非编辑态 启用）、双击重命名、悬停出现删除按钮
const PlaylistItem = React.memo(function PlaylistItem(props: PlaylistItemProps) {
    const {
        playlist,
        isEditing,
        editValue,
        pendingDelete,
        onStartEdit,
        onCommitName,
        onCancelEdit,
        onEditChange,
        onRequestDelete,
        onCancelDelete,
        renderDeleteConfirm,
    } = props

    const inputRef = useRef<HTMLInputElement>(null)
    const measureRef = useRef<HTMLSpanElement>(null)

    const {
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition,
        isDragging,
    } = useSortable({ id: playlist.id, disabled: isEditing || pendingDelete })

    // 进入编辑态后自动聚焦并全选文本
    useEffect(() => {
        if (isEditing && inputRef.current) {
            inputRef.current.focus()
            inputRef.current.select()
        }
    }, [isEditing])

    // 编辑框宽度跟随文字
    useLayoutEffect(() => {
        if (!isEditing) return
        const input = inputRef.current
        const measure = measureRef.current
        if (!input || !measure) return
        input.style.width = `${measure.offsetWidth + 14}px`
    }, [isEditing, editValue])

    const style: React.CSSProperties = {
        // 仅保留垂直位移
        transform: transform ? `translate3d(0px, ${transform.y}px, 0)` : undefined,
        transition,
        zIndex: isDragging ? 20 : undefined,
    }

    return (
        <AppLink
            to={`/playlist/${playlist.id}`}
            ref={setNodeRef}
            style={style}
            className={({ isActive }) =>
                `navbar-item h-center${isActive ? ' navbar-item--active' : ''}` +
                (isDragging ? ' is-dragging' : '')
            }
            title={playlist.name}
            {...attributes}
            {...(!isEditing && !pendingDelete ? listeners : {})}
        >
            {/* 有封面就用封面，没有才落到图标 */}
            <span className="navbar-item-icon center" aria-hidden="true">
                {playlist.pic ? (
                    <Cover pic={playlist.pic} className="navbar-item-cover"/>
                ) : (
                    <Icon name="music-note-list"/>
                )}
            </span>

            {!isEditing && (
                <span
                    className="navbar-item-text ellipsis"
                    onDoubleClick={(e) => {
                        e.preventDefault()
                        onStartEdit(playlist)
                    }}
                >
                    {playlist.name}
                </span>
            )}

            {isEditing && (
                <>
                    <input
                        ref={inputRef}
                        className="navbar-edit-input"
                        value={editValue}
                        maxLength={PLAYLIST_NAME_MAX}
                        onClick={(e) => {
                            e.preventDefault()
                            e.stopPropagation()
                        }}
                        onChange={(e) => onEditChange(e.target.value)}
                        onBlur={() => onCommitName(playlist)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                                e.preventDefault()
                                onCommitName(playlist)
                            } else if (e.key === 'Escape') {
                                e.preventDefault()
                                onCancelEdit()
                            }
                        }}
                    />
                    {/* 量文字宽度的隐形标尺 */}
                    <span ref={measureRef} className="navbar-edit-measure" aria-hidden="true">
                        {editValue || ' '}
                    </span>
                </>
            )}

            {!isEditing && (
                <Popover
                    open={pendingDelete}
                    onOpenChange={(o) => {
                        if (!o) onCancelDelete()
                    }}
                    side="top"
                    align="end"
                    className="popover--navbar"
                    anchor={
                        <button
                            type="button"
                            className={`navbar-delete-button center${pendingDelete ? ' is-open' : ''}`}
                            title="删除歌单"
                            onClick={(e) => {
                                e.preventDefault()
                                e.stopPropagation()
                                onRequestDelete(playlist.id)
                            }}
                        >
                            <Icon name="x"/>
                        </button>
                    }
                >
                    {renderDeleteConfirm(playlist)}
                </Popover>
            )}
        </AppLink>
    )
})

/** 高亮块滑动：前缘快、后缘慢 */
const PILL_LEAD = '240ms cubic-bezier(0.5, 0, 0.2, 1)'
const PILL_TRAIL = '520ms cubic-bezier(0.34, 1.56, 0.64, 1)'

/**
 * 整条导航共用的选中高亮块（挂在 .navbar 下，绝对定位、在内容层之下）。
 * 在歌单滚动区里时按滚动视口裁切或隐藏；切项时前缘快、后缘慢。
 */
function ActivePill({ watch, scrollRef }: { watch: string; scrollRef: React.RefObject<HTMLDivElement | null> }) {
    const ref = useRef<HTMLSpanElement>(null)
    const prevRef = useRef<{ top: number; bottom: number; visible: boolean; clipPath: string } | null>(null)

    useLayoutEffect(() => {
        const pill = ref.current
        const host = pill?.parentElement
        if (!pill || !host) return

        const place = (animate: boolean) => {
            const active = host.querySelector<HTMLElement>('.navbar-item--active')
            if (!active) {
                // 搜索页等无选中项的页面：RO 每帧回调，已隐藏时不再重复写样式
                if (pill.style.opacity !== '0') pill.style.opacity = '0'
                prevRef.current = null
                return
            }
            const hr = host.getBoundingClientRect()
            const ar = active.getBoundingClientRect()
            const top = ar.top - hr.top
            const bottom = hr.bottom - ar.bottom

            // 选中项若在歌单滚动区里：滚出视口就隐藏，半露时用 clip-path 裁到滚动区边界
            let visible = true
            let clipPath = 'none'
            const clipEl = active.closest<HTMLElement>('.navbar-scroll-wrap')
            if (clipEl) {
                const cr = clipEl.getBoundingClientRect()
                const topCut = Math.max(0, cr.top - ar.top)
                const bottomCut = Math.max(0, ar.bottom - cr.bottom)
                if (topCut + bottomCut >= ar.height - 0.5) visible = false
                else if (topCut > 0 || bottomCut > 0) clipPath = `inset(${topCut}px 0 ${bottomCut}px 0)`
            }

            const prev = prevRef.current
            if (
                !animate &&
                prev &&
                prev.visible === visible &&
                prev.clipPath === clipPath &&
                Math.abs(prev.top - top) <= 0.5 &&
                Math.abs(prev.bottom - bottom) <= 0.5
            ) return

            if (animate && prev && visible && Math.abs(prev.top - top) > 0.5) {
                const down = top > prev.top
                const lead = down ? 'bottom' : 'top'
                const trail = down ? 'top' : 'bottom'
                pill.style.transition = `${lead} ${PILL_LEAD}, ${trail} ${PILL_TRAIL} 70ms, opacity 180ms ease`
            } else {
                pill.style.transition = 'opacity 180ms ease'
            }
            pill.style.clipPath = clipPath
            pill.style.top = `${top}px`
            pill.style.bottom = `${bottom}px`
            pill.style.opacity = visible ? '1' : '0'
            prevRef.current = { top, bottom, visible, clipPath }
        }

        place(true)

        const scrollEl = scrollRef.current
        const onScroll = () => place(false)
        scrollEl?.addEventListener('scroll', onScroll, { passive: true })

        // 展开/收起（宽度 0.2s 过渡）或列表增删改高度：贴住选中项，不播滑动。
        // 跳过 observe 后的首轮回调 —— 它在 place(true) 之后立刻触发，会把刚落下的
        // 滑动 transition 冲成「仅 opacity」，导致高亮块看起来没有过渡。
        let roFirst = true
        const ro = new ResizeObserver(() => {
            if (roFirst) {
                roFirst = false
                return
            }
            place(false)
        })
        ro.observe(host)
        return () => {
            ro.disconnect()
            scrollEl?.removeEventListener('scroll', onScroll)
        }
    }, [watch, scrollRef])

    return <span ref={ref} className="navbar-active-pill" aria-hidden="true"/>
}

const NavbarShell = React.memo(function NavbarShell({
    children,
    onClickCapture,
}: {
    children: ReactNode
    onClickCapture: (e: React.MouseEvent) => void
}) {
    const expanded = useSettingsStore((s) => Boolean(s.settings['ui.navbarExpanded']))
    return (
        <div className="navbar flex-v" data-expanded={expanded} onClickCapture={onClickCapture}>
            {children}
        </div>
    )
})

// 侧边导航：固定项 + 我的歌单（双击重命名/拖拽排序/删除）。设置入口已迁入标题栏播放坞的搜索径向菜单。
// 展开态由 settings['ui.navbarExpanded'] 驱动（折叠钮在标题栏），宽度与文字显隐均通过 data-expanded 交给 CSS。
export const Navbar = React.memo(function Navbar() {
    const router = useRouter()
    const navigateTo = useNavigateTo()
    const setSetting = useSettingsStore((s) => s.setSetting)
    const playlists = usePlaylistStore((s) => s.playlists)
    const activeCount = useDownloadStore((s) => s.activeCount)

    // 路由变化要让高亮块重新量选中项；歌单顺序变化也要重新贴位（展开/收起由 ResizeObserver 贴位）
    const pathname = useSyncExternalStore(subscribeLocation, getPathname)
    const pillWatch = `${pathname}|${playlists.map((p) => p.id).join(',')}`

    const scrollRef = useRef<HTMLDivElement>(null)

    // 行内重命名
    const [editingId, setEditingId] = useState<string | null>(null)
    const [editValue, setEditValue] = useState('')
    const editingIdRef = useRef<string | null>(null)
    const editValueRef = useRef('')

    // 删除二次确认
    const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null)

    // 用于屏蔽拖拽结束后的误触 click
    const dragOngoing = useRef(false)

    const sensors = useSensors(
        useSensor(PointerSensor, NAV_POINTER_SENSOR_OPTIONS),
    )

    // 拖拽平滑自动滚动
    const { start: startAutoScroll, stop: stopAutoScroll, update: updateAutoScroll } =
        useAutoScroll({ scrollRef })

    // 稳定引用：保证 handleDragStart 添加的监听器与 handleDragEnd 移除的是同一实例
    const onDragPointerMove = useCallback(
        (e: PointerEvent) => {
            updateAutoScroll(e.clientY)
        },
        [updateAutoScroll],
    )

    const enterEdit = useCallback((playlist: leafy.Playlist) => {
        editingIdRef.current = playlist.id
        editValueRef.current = playlist.name
        setEditValue(playlist.name)
        setEditingId(playlist.id)
    }, [])

    const cancelEdit = useCallback(() => {
        editingIdRef.current = null
        setEditingId(null)
    }, [])

    const handleEditChange = useCallback((value: string) => {
        editValueRef.current = value
        setEditValue(value)
    }, [])

    const commitName = useCallback(async (playlist: leafy.Playlist) => {
        // 防止 Enter 提交后 blur 重复触发
        if (editingIdRef.current !== playlist.id) return
        editingIdRef.current = null
        const trimmed = editValueRef.current.trim()
        setEditingId(null)
        // 空文本 / 未变化 → 回退取消，不写库
        if (!trimmed || trimmed === playlist.name) return
        const r = await updatePlaylist(playlist.id, { name: trimmed })
        if (!isOk(r)) {
            message.error(`重命名失败：${r.error}`)
            return
        }
        usePlaylistStore.getState().patchPlaylist(playlist.id, { name: trimmed })
    }, [])

    const handleCreatePlaylist = async () => {
        const current = usePlaylistStore.getState().playlists
        const name = getNextPlaylistName(new Set(current.map((p) => p.name)))
        const id = generateId('playlist')
        const r = await createPlaylist({ id, pluginId: 'local', name })
        if (!isOk(r)) {
            message.error(`创建歌单失败：${r.error}`)
            return
        }

        // 编辑框仅在展开态可见，确保新建后立即进入编辑态能看见
        if (!useSettingsStore.getState().settings['ui.navbarExpanded']) setSetting('ui.navbarExpanded', true)
        const order = useSettingsStore.getState().settings['playlist.order']
        setSetting('playlist.order', [...order, id])

        enterEdit({ ...({ id } as leafy.Playlist), name } as leafy.Playlist)
        navigateTo(`/playlist/${id}`)
    }

    const doDelete = useCallback(async (playlist: leafy.Playlist) => {
        const { id } = playlist
        const r = await deletePlaylist(id)
        if (!isOk(r)) {
            message.error(`删除歌单失败：${r.error}`)
            return
        }
        const order = useSettingsStore.getState().settings['playlist.order']
        setSetting('playlist.order', order.filter((x) => x !== id))

        // 清理路由历史
        const rh = useRouteHistoryStore.getState()
        const wasOnDeleted = rh.stack[rh.pointer]?.pathname === `/playlist/${id}`
        useRouteHistoryStore.getState().remove((rec) => rec.pathname === `/playlist/${id}`)

        // 删除「当前正在查看」的歌单：重定向到「上一个有效路由」，没有则回退 /recent
        if (wasOnDeleted) {
            const s = useRouteHistoryStore.getState()
            const rec = s.stack[s.pointer]
            if (rec) void router.navigate(rec.pathname + rec.search, { replace: true })
            else void router.navigate('/recent', { replace: true })
        }
        message.success(`已删除歌单「${playlist.name}」`)
    }, [router, setSetting])

    // 删除确认卡
    const renderDeleteConfirm = useCallback((playlist: leafy.Playlist) => (
        <div className="popover-confirm">
            <div className="popover-confirm-text">确认删除歌单“{playlist.name}”？</div>
            <div className="popover-confirm-actions">
                <button
                    className="popover-confirm-cancel"
                    onClick={() => setPendingDeleteId(null)}
                >
                    取消
                </button>
                <button
                    className="popover-confirm-ok"
                    onClick={() => {
                        void doDelete(playlist)
                        setPendingDeleteId(null)
                    }}
                >
                    删除
                </button>
            </div>
        </div>
    ), [doDelete])

    const cancelDelete = useCallback(() => setPendingDeleteId(null), [])

    const handleDragStart = () => {
        dragOngoing.current = true
        startAutoScroll()
        window.addEventListener('pointermove', onDragPointerMove)
    }

    const handleDragEnd = (e: DragEndEvent) => {
        const { active, over } = e
        if (over && active.id !== over.id) {
            const oldIndex = playlists.findIndex((p) => p.id === active.id)
            const newIndex = playlists.findIndex((p) => p.id === over.id)
            if (oldIndex !== -1 && newIndex !== -1) {
                const newOrder = arrayMove(playlists, oldIndex, newIndex).map((p) => p.id)
                usePlaylistStore.getState().reorderPlaylistsTo(newOrder)
                setSetting('playlist.order', newOrder)
            }
        }
        // 拖拽结束：移除指针监听、停止自动滚动
        window.removeEventListener('pointermove', onDragPointerMove)
        stopAutoScroll()
        // 拖拽结束后拦截浏览器补发的 click ，待事件循环过后再解除
        setTimeout(() => {
            dragOngoing.current = false
        }, 0)
    }

    // 拖拽取消时立即解除拦截并停止自动滚动
    const handleDragCancel = () => {
        dragOngoing.current = false
        window.removeEventListener('pointermove', onDragPointerMove)
        stopAutoScroll()
    }

    // 拖拽结束后的误触 click（含落在固定项上）统一在此拦截
    const handleRootClickCapture = useCallback((e: React.MouseEvent) => {
        if (dragOngoing.current) {
            e.preventDefault()
            e.stopPropagation()
        }
    }, [])

    const itemClass = ({ isActive }: { isActive: boolean }) =>
        `navbar-item h-center${isActive ? ' navbar-item--active' : ''}`

    return (
        <NavbarShell onClickCapture={handleRootClickCapture}>
            <ActivePill watch={pillWatch} scrollRef={scrollRef}/>
            <div className="navbar-inner flex-v">
                {/* 顶部：固定导航 + 分隔 + 歌单标题，置于滚动区之外。
                    目的：展开/收起过渡时「我的歌单」标题的高度变化（max-height 60→0）不再影响
                    滚动内容高度，避免滚动到底部切换时因 scrollHeight 逐帧变化而持续重排卡顿 */}
                <div className="navbar-fixed flex-v">
                    <div className="navbar-group flex-v">
                    {NAV_ITEMS.map((item) => {
                        const isDownload = item.id === 'local-download'
                        const showBar = isDownload && activeCount > 0
                        return (
                        <AppLink key={item.id} to={item.to} className={itemClass} title={item.name}
                                 draggable={false} activePrefix={item.id === 'recommend'}>
                            <span className="navbar-item-icon center" aria-hidden="true">
                                <Icon name={item.icon}/>
                            </span>
                            <span className="navbar-item-text ellipsis">{item.name}</span>
                            {showBar && <span className="navbar-download-bar" role="progressbar" aria-label="下载中" />}
                        </AppLink>
                        )
                    })}
                    </div>

                    <div className="navbar-divider"/>

                    <div className="navbar-section-header">
                        <span className="navbar-section-title">我的歌单</span>
                        <button
                            type="button"
                            className="icon-button navbar-add-playlist center"
                            title="新建歌单"
                            onClick={handleCreatePlaylist}
                        >
                            <Icon name="add"/>
                        </button>
                    </div>
                </div>

                <ScrollArea
                    className="navbar-scroll-wrap"
                    scrollClassName="navbar-scroll flex-v"
                    thumbClassName="navbar-scroll-thumb"
                    trigger="hover"
                    autoHide
                    hideDelay={800}
                    deps={[playlists.length]}
                    scrollRef={scrollRef}
                >
                    <div className="navbar-group flex-v">
                        <DndContext
                            sensors={sensors}
                            collisionDetection={closestCenter}
                            autoScroll={false}
                            onDragStart={handleDragStart}
                            onDragEnd={handleDragEnd}
                            onDragCancel={handleDragCancel}
                        >
                            <SortableContext
                                items={playlists.map((p) => p.id)}
                                strategy={verticalListSortingStrategy}
                            >
                                {playlists.map((playlist) => (
                                    <PlaylistItem
                                        key={playlist.id}
                                        playlist={playlist}
                                        isEditing={editingId === playlist.id}
                                        editValue={editingId === playlist.id ? editValue : ''}
                                        pendingDelete={pendingDeleteId === playlist.id}
                                        onStartEdit={enterEdit}
                                        onCommitName={commitName}
                                        onCancelEdit={cancelEdit}
                                        onEditChange={handleEditChange}
                                        onRequestDelete={setPendingDeleteId}
                                        onCancelDelete={cancelDelete}
                                        renderDeleteConfirm={renderDeleteConfirm}
                                    />
                                ))}
                            </SortableContext>
                        </DndContext>
                    </div>
                </ScrollArea>

                {IS_CLASSIC_UI && (
                    <div className="navbar-footer h-center">
                        {/* 设置入口常驻（经典界面才有；新版在播放坞的径向菜单里） */}
                        <AppLink to="/settings" className={itemClass} title="设置" draggable={false}>
                            <span className="navbar-item-icon center" aria-hidden="true">
                                <Icon name="gear"/>
                            </span>
                            <span className="navbar-item-text ellipsis">设置</span>
                        </AppLink>
                    </div>
                )}
            </div>
        </NavbarShell>
    )
})
