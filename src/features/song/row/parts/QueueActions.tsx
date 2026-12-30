import { memo, type MouseEvent } from 'react'
import { Icon } from '@renderer/components/Icon'
import { flyToQueueButton } from '@renderer/lib/motion'
import { player } from '@renderer/features/player/player'
import { queueEntryKey, type QueueEntry } from '@renderer/features/song/songKey'
import { useQueueStore } from '@renderer/store'

/**
 * 歌曲行内操作：「添加到播放队列」+「更多」。
 *
 * - 添加到播放队列：按钮克隆体脱离原位、沿曲线飘向标题栏播放坞的队列按钮（见 flyToQueueButton），
 *   同时把这首歌插到当前曲之后；歌曲已在队列里时按钮只隐藏（保留占位、不从 DOM 销毁）。
 * - 更多：往行上派发一次 contextmenu，复用列表右键菜单的定位与锚点。
 *
 * 每行自己订阅队列成员资格（选择器只返回一个布尔值）：队列变化时只重渲染
 * 「入队 / 出队」的那几行。判定用模块级集合缓存 —— 队列数组每变一次只构建一次集合，
 * 选择器里就是 O(1) 的 Set.has，不会再按行遍历队列。
 */

export interface QueueActionsProps {
    entry: QueueEntry
}

/** 最近一次构建成员集合时的队列引用 + 集合（队列 store 每次更新都换新数组） */
let cachedQueue: readonly QueueEntry[] | null = null
let cachedKeys = new Set<string>()

function isQueued(queue: readonly QueueEntry[], key: string): boolean {
    if (queue !== cachedQueue) {
        cachedQueue = queue
        cachedKeys = new Set(queue.map(queueEntryKey))
    }
    return cachedKeys.has(key)
}

function QueueActionsImpl({ entry }: QueueActionsProps) {
    const key = queueEntryKey(entry)
    const queued = useQueueStore((s) => isQueued(s.queue, key))

    // 与右键菜单「添加到队列」同语义：插到当前曲之后
    const addToQueue = (e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation()
        if (queued) return
        // 先取按钮原位并放飞克隆体，再加队列（加完按钮原地隐藏、保留占位，见下方 is-queued）
        flyToQueueButton(e.currentTarget, key)
        player.addToQueue([entry])
    }

    // 「更多」按钮：往行上派发一次 contextmenu，复用列表右键菜单的定位与锚点
    const openMore = (e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation()
        const rect = e.currentTarget.getBoundingClientRect()
        e.currentTarget.dispatchEvent(
            new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                view: window,
                clientX: rect.left,
                clientY: rect.bottom,
            }),
        )
    }

    return (
        <>
            {/* 已入队只隐藏、不销毁：按钮仍占着槽位，「更多」与后面的标签不会整体左移 */}
            <button
                className={`song-action${queued ? ' is-queued' : ''}`}
                type="button"
                title="添加到播放队列"
                aria-label="添加到播放队列"
                aria-hidden={queued || undefined}
                tabIndex={queued ? -1 : undefined}
                onClick={addToQueue}
                onDoubleClick={(e) => e.stopPropagation()}
            >
                <Icon name="add" size={16}/>
            </button>
            <button
                className="song-action song-action--more"
                type="button"
                title="更多"
                aria-label="更多"
                onClick={openMore}
                onDoubleClick={(e) => e.stopPropagation()}
            >
                <Icon name="more" size={16}/>
            </button>
        </>
    )
}

export const QueueActions = memo(QueueActionsImpl)
