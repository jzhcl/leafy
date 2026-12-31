import { invoke } from '@renderer/lib/ipc'
import { usePlayerStore } from '@renderer/store'

/**
 * 窗口标题跟随当前曲：切歌时把「歌名 - 歌手」写进原生窗口标题，无歌回落默认值。
 */

const DEFAULT_TITLE = 'leafy'

function titleFor(song: leafy.Song | null | undefined): string {
    if (!song?.name) return DEFAULT_TITLE
    return song.singer ? `${song.name} - ${song.singer}` : song.name
}

function pushTitle(song: leafy.Song | null | undefined): void {
    void invoke('mainWindow:setTitle', titleFor(song))
}

/**
 * 启动标题同步。
 * @returns 停止函数，供卸载时调用
 */
export function initWindowTitle(): () => void {
    // 启动恢复的那次切歌发生在本模块订阅之前，先补放一次当前状态
    pushTitle(usePlayerStore.getState().currentSong)
    return usePlayerStore.subscribe((state, prev) => {
        if (state.currentSong !== prev.currentSong) pushTitle(state.currentSong)
    })
}
