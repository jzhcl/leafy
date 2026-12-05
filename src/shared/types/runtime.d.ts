/** 卡拉 OK 逐字歌词行（krc 格式） */
interface KrcLine {
    /** 行的起始时间，毫秒 */
    start: number
    /** 行的持续时间，毫秒 */
    duration: number
    /** 逐字/词数组 */
    words: {
        /** 字/词的起始时间，毫秒 */
        start: number
        /** 字/词的持续时间，毫秒 */
        duration?: number
        /** 字/词的结束时间，毫秒 */
        end?: number
        /** 字/词文本 */
        word: string
    }[]
}

/**
 * `<userData>/download_lyric/` 下的歌词文件 —— leafy 私有格式。
 *
 * 写入时机：下载完成、且设置项 `download.saveLyricFile` 打开。
 * 文件名 = 音频文件名去掉音质后缀，所以同一首歌的多个音质共用一份；
 * 也因此文件里刻意不写歌曲 id —— 它与歌曲行解耦，谁拿着音频路径谁就能读到。
 */
interface LyricFile {
    /** 歌名（仅供人看，不参与匹配） */
    name?: string
    singer?: string
    album?: string
    /** lrc 格式歌词文本 */
    lyric: string
    /** 翻译歌词文本 */
    tlyric?: string
    /** 卡拉 OK 逐字歌词 */
    klyric?: KrcLine[]
    /** 罗马音歌词：lrc 文本 或 逐字 */
    rlyric?: string | KrcLine[]
}

/** 队列中「已落库歌曲」的最小身份载体 */
type QueueRef = Pick<leafy.Song, 'id' | 'pluginId' | 'pluginSongId'>
