import { create } from 'zustand'

type PlayerState = {
    state: PlayState
    duration: number
    currentTime: number
    currentSong: leafy.Song | null
    currentPlaybackQuality: Quality | null
    /** 当前装载源的试听窗口（原曲时间轴，毫秒）；null = 非试听 */
    currentTrial: TrialWindow | null

    setState: (s: PlayState) => void
    setCurrentTime: (t: number) => void
    setDuration: (d: number) => void
    setCurrentSong: (s: leafy.Song | null) => void
    resetCurrentSong: () => void
}

export const usePlayerStore = create<PlayerState>((set) => ({
    state: 'stopped',
    duration: 0,
    currentTime: 0,
    currentSong: null,
    currentPlaybackQuality: null,
    currentTrial: null,
    setState: (state) => set({ state }),
    setCurrentTime: (currentTime) => set({ currentTime }),
    setDuration: (duration) => set({ duration }),
    setCurrentSong: (currentSong) => set({ currentSong }),
    resetCurrentSong: () => set({ currentSong: null }),
}))

// 派生 selector
export const useIsPlaying = () => usePlayerStore((s) => s.state === 'playing')
