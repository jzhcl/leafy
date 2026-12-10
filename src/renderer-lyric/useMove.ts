import { useEffect } from 'react'
import { invoke } from '@renderer/lib/ipc'

/** 按下工具栏时不拖窗口：那是按钮区 */
const NO_MOVE_SEL = '.lyric-toolbar'

/**
 * 桌面歌词窗的整窗拖拽：渲染端在歌词区按下时起手，由系统接管位移。
 *
 * 无边框窗拿不到系统标题栏，必须显式起手 start_dragging。工具栏 hover 时
 * useDragGate 关掉主进程的拖拽总闸，起手命令会被拒。
 */
export function useMove(): void {
    useEffect(() => {
        // 只有真的起过拖拽才需要收尾：普通点击（按钮、缩放区）不发无用 IPC
        let dragging = false

        const onDown = (e: PointerEvent): void => {
            if (e.button !== 0) return
            const el = e.target as HTMLElement | null
            if (el?.closest(NO_MOVE_SEL)) return
            dragging = true
            void invoke<boolean>('desktopLyricWindow:startDrag')
        }

        const onUp = (): void => {
            if (!dragging) return
            dragging = false
            // 系统接管拖拽后松手即结束；stopMove 是契约上的终点，保留给平台别名
            void invoke<boolean>('desktopLyricWindow:stopMove')
        }

        document.addEventListener('pointerdown', onDown)
        document.addEventListener('pointerup', onUp)
        document.addEventListener('pointercancel', onUp)
        // 窗口失焦（切到别的应用）时不会有 pointerup 跟过来
        window.addEventListener('blur', onUp)

        return () => {
            document.removeEventListener('pointerdown', onDown)
            document.removeEventListener('pointerup', onUp)
            document.removeEventListener('pointercancel', onUp)
            window.removeEventListener('blur', onUp)
        }
    }, [])
}
