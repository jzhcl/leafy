/**
 * 歌曲身份：合成键 + 队列项载体
 */
export const songKey = (pluginId: string, pluginSongId: string): string => {
    return `${pluginId ?? ''}:${pluginSongId ?? ''}`
}

/**
 * 队列项：
 * - 已落库歌曲 → 轻量身份载体 `QueueRef`
 * - 尚未落库 → 原始插件歌曲对象，落库时才收敛为上面那种
 */
export type QueueEntry = QueueRef | leafy.Plugin.Song

/** leafy.Song → 队列项（只保留身份三元组，丢掉 meta / quality 等展示数据） */
export const toQueueRef = (song: leafy.Song): QueueRef => ({
    id: song.id,
    pluginId: song.pluginId,
    pluginSongId: song.pluginSongId,
})

/**
 * 判定队列项是否为「已落库」形态。
 *
 * 注意：`Plugin.Song` 与 `leafy.Song` 同构后也有 `pluginSongId`，不能再靠它判别；
 * 库内 `id` 只有已落库形态才有，是唯一可靠的判据。
 */
export const isQueueRef = (entry: QueueEntry): entry is QueueRef => {
    return typeof (entry as QueueRef).id === 'string'
}

/** 队列项唯一键：两种形态归一到同一坐标系 */
export const queueEntryKey = (entry: QueueEntry): string => {
    return isQueueRef(entry)
        ? songKey(entry.pluginId, entry.pluginSongId)
        : songKey(entry.pluginId ?? '', entry.pluginSongId)
}
