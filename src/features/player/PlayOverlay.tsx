import { useEffect, useState } from 'react'
import { Icon } from '@renderer/components/Icon'
import { useCommentCapability } from '@renderer/features/comments/useCommentCapability'
import { usePlayerStore, usePlayOverlayStore } from '@renderer/store'
import { PlayView } from './PlayView'

/** 退场动画总时长 */
const PLAY_OVERLAY_EXIT_MS = 600

/**
 * 播放页浮层外壳。
 */
export function PlayOverlay() {
    const visible = usePlayOverlayStore((s) => s.visible)
    const close = usePlayOverlayStore((s) => s.close)
    // 右栏评论区是否展开：Esc / 收起浮层都走这里，PlayView 只拿结果渲染
    const [commentsOpen, setCommentsOpen] = useState(false)
    const currentSong = usePlayerStore((s) => s.currentSong)
    // 切歌到不支持评论的插件（本地歌 / 未声明或已禁用的插件）时面板会退回歌词，
    // 但 commentsOpen 仍保留着（切回支持评论的歌时接着展开）。Esc 判断必须用「实际可见」
    // 而不是 commentsOpen，否则那次 Esc 只会悄悄清掉这个隐藏状态、浮层纹丝不动。
    const canComment = useCommentCapability(currentSong?.pluginId).panel
    const showComments = commentsOpen && canComment
    // 退场期间仍保持挂载：visible 变 false 后延迟卸载，让关闭动画播完
    const [shown, setShown] = useState(visible)

    useEffect(() => {
        if (visible) {
            setShown(true)
            return
        }
        if (!shown) return
        const timer = window.setTimeout(() => {
            // 退场动画播完、卸载再复位：退出过程右栏不跳变，下次打开从歌词列开始
            setCommentsOpen(false)
            setShown(false)
        }, PLAY_OVERLAY_EXIT_MS)
        return () => window.clearTimeout(timer)
    }, [visible, shown])

    useEffect(() => {
        if (!visible) return
        const onKeyDown = (e: KeyboardEvent) => {
            // 内层弹窗在 document 捕获阶段已处理并 preventDefault，
            // 这里不能再响应，否则一次 Esc 会把评论面板 / 整个播放详情一起收掉
            if (e.key !== 'Escape' || e.defaultPrevented) return
            // 评论区展开时 Esc 先收起评论面板，再按一次才收起整个播放详情
            if (showComments) setCommentsOpen(false)
            else close()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [visible, showComments, close])

    const closing = shown && !visible
    if (!shown && !visible) return null

    return (
        <div
            className={`play-overlay${closing ? ' is-closing' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label="播放详情"
            aria-hidden={closing || undefined}
        >
            {/* 浮层盖住了标题栏，所以顶部这条自己承担拖动窗口 + 收起 */}
            <div className="play-overlay-bar draggable">
                <button
                    className="icon-button no-draggable center"
                    type="button"
                    title="收起（Esc）"
                    aria-label="收起播放详情"
                    onClick={close}
                >
                    <Icon name="x" size={18}/>
                </button>
            </div>

            <PlayView commentsOpen={showComments} onToggleComments={() => setCommentsOpen((v) => !v)}/>
        </div>
    )
}
