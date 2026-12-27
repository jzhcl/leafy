import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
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
function PlaylistItem(props: PlaylistItemProps) {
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
}

// 侧边导航：固定项 + 我的歌单（双击重命名/拖拽排序/删除）+ 底部设置。
// 展开态由 settings['ui.navbarExpanded'] 驱动（折叠钮在标题栏），宽度与文字显隐均通过 data-expanded 交给 CSS。
export const Navbar = React.memo(function Navbar() {
    const router = useRouter()
    const navigateTo = useNavigateTo()
    const expanded = useSettingsStore((s) => s.settings['ui.navbarExpanded'])
    const setSetting = useSettingsStore((s) => s.setSetting)
    const playlists = usePlaylistStore((s) => s.playlists)
    const activeCount = useDownloadStore((s) => s.activeCount)

    const scrollRef = useRef<HTMLDivElement>(null)

    // 行内重命名
    const [editingId, setEditingId] = useState<string | null>(null)
    const [editValue, setEditValue] = useState('')
    const editingIdRef = useRef<string | null>(null)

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

    const enterEdit = (playlist: leafy.Playlist) => {
        editingIdRef.current = playlist.id
        setEditValue(playlist.name)
        setEditingId(playlist.id)
    }

    const cancelEdit = () => {
        editingIdRef.current = null
        setEditingId(null)
    }

    const commitName = async (playlist: leafy.Playlist) => {
        // 防止 Enter 提交后 blur 重复触发
        if (editingIdRef.current !== playlist.id) return
        editingIdRef.current = null
        const trimmed = editValue.trim()
        setEditingId(null)
        // 空文本 / 未变化 → 回退取消，不写库
        if (!trimmed || trimmed === playlist.name) return
        const r = await updatePlaylist(playlist.id, { name: trimmed })
        if (!isOk(r)) {
            message.error(`重命名失败：${r.error}`)
            return
        }
        usePlaylistStore.getState().patchPlaylist(playlist.id, { name: trimmed })
    }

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
        if (!expanded) setSetting('ui.navbarExpanded', true)
        const order = useSettingsStore.getState().settings['playlist.order']
        setSetting('playlist.order', [...order, id])

        enterEdit({ ...({ id } as leafy.Playlist), name } as leafy.Playlist)
        navigateTo(`/playlist/${id}`)
    }

    // 删除确认卡
    const renderDeleteConfirm = (playlist: leafy.Playlist) => (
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
    )

    const doDelete = async (playlist: leafy.Playlist) => {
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
    }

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
    const handleRootClickCapture = (e: React.MouseEvent) => {
        if (dragOngoing.current) {
            e.preventDefault()
            e.stopPropagation()
        }
    }

    const itemClass = ({ isActive }: { isActive: boolean }) =>
        `navbar-item h-center${isActive ? ' navbar-item--active' : ''}`

    return (
        <div className="navbar flex-v" data-expanded={expanded} onClickCapture={handleRootClickCapture}>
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
                    deps={[expanded, playlists.length]}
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
                                        editValue={editValue}
                                        pendingDelete={pendingDeleteId === playlist.id}
                                        onStartEdit={enterEdit}
                                        onCommitName={commitName}
                                        onCancelEdit={cancelEdit}
                                        onEditChange={setEditValue}
                                        onRequestDelete={setPendingDeleteId}
                                        onCancelDelete={() => setPendingDeleteId(null)}
                                        renderDeleteConfirm={renderDeleteConfirm}
                                    />
                                ))}
                            </SortableContext>
                        </DndContext>
                    </div>
                </ScrollArea>

                <div className="navbar-footer h-center">
                    {/* 设置入口常驻：展开态显示文字，收起态只剩图标 */}
                    <AppLink to="/settings" className={itemClass} title="设置" draggable={false}>
                        <span className="navbar-item-icon center" aria-hidden="true">
                            <Icon name="gear"/>
                        </span>
                        <span className="navbar-item-text ellipsis">设置</span>
                    </AppLink>
                </div>
            </div>
        </div>
    )
})
