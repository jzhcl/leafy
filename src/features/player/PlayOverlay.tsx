import { useEffect, useState } from 'react'
import { Icon } from '@renderer/components/Icon'
import { usePlayOverlayStore } from '@renderer/store'
import { PlayView } from './PlayView'

/** 退场动画总时长 */
const PLAY_OVERLAY_EXIT_MS = 600

/**
 * 播放页浮层外壳。
 */
export function PlayOverlay() {
    const visible = usePlayOverlayStore((s) => s.visible)
    const close = usePlayOverlayStore((s) => s.close)
    // 退场期间仍保持挂载：visible 变 false 后延迟卸载，让关闭动画播完
    const [shown, setShown] = useState(visible)

    useEffect(() => {
        if (visible) {
            setShown(true)
            return
        }
        if (!shown) return
        const timer = window.setTimeout(() => setShown(false), PLAY_OVERLAY_EXIT_MS)
        return () => window.clearTimeout(timer)
    }, [visible, shown])

    useEffect(() => {
        if (!visible) return
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') close()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [visible, close])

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

            <PlayView/>
        </div>
    )
}
