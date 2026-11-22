import { listen } from '@tauri-apps/api/event'
import { ask } from '@tauri-apps/plugin-dialog'

import { hostList } from '@renderer/features/download/downloadHost'

import { invoke } from './ipc'

/** 退出会丢掉进度的状态。paused 也算 —— 暂停的 .part 还在，退了就没了。 */
const UNFINISHED: ReadonlySet<string> = new Set(['waiting', 'downloading', 'paused'])

/** 确认框开着时不再叠第二个（连点托盘「退出」会触发多次事件）。 */
let asking = false

/**
 * 退出守卫。
 *
 * Rust 侧的退出请求（托盘菜单「退出」、`closeToTray` 为 false 时点 ✕）不会直接 `exit`，
 * 而是发一条 `app:quitRequested` 交到这里：没有未完成任务就立刻退，有就弹确认。
 *
 * 为什么要绕这一圈：下载队列归渲染端所有，只有它知道有没有在途任务；
 * 而 `app.exit(0)` 会连带取消所有下载，用户会静默丢失进度（基线靠主进程持队列才没这问题）。
 *
 * Rust 在发事件前会确认主窗 webview 还活着（拿不到就直接 exit），
 * 所以这里不必担心「没人接收导致退不出去」。
 */
export function initQuitGuard(): void {
    void listen('app:quitRequested', async () => {
        if (asking) return
        asking = true
        try {
            const pending = hostList().filter((task) => UNFINISHED.has(task.status))

            if (pending.length === 0) {
                void invoke('app:quitNow')
                return
            }

            const quit = await ask(`还有 ${pending.length} 个下载任务未完成，退出将取消这些任务。`, {
                title: '仍有下载任务',
                kind: 'warning',
                okLabel: '仍然退出',
                cancelLabel: '继续下载',
            })

            if (quit) {
                void invoke('app:quitNow')
                return
            }

            // 选「继续下载」：Rust 侧已 prevent_close，窗口还在。
            // 但退出入口通常来自托盘（主窗此时可能是隐藏的），不亮出来用户会以为点什么都没发生。
            void invoke('mainWindow:show')
        } finally {
            asking = false
        }
    })
}
