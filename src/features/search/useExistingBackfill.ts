import { useEffect, useRef, useState } from 'react'
import { isOk } from '@shared/result'
import { songKey } from '@renderer/features/song/songKey'
import { getSongsByPluginSongs } from '@renderer/lib/db'

/**
 * 搜索结果里「已入库歌曲」的回填（`id`）。
 *
 *  - 只查本次新增*的 key（`seen` 记「已尝试过的」，未入库的也记 —— 否则每页都会重查一遍）；
 *  - 结果按 key 合并进旧 Map：没命中的老 key 继续持有原来的对象，行对象身份不变；
 *  - 中途取消不写 `seen`：那批 id 还没查完，下次 `songs` 变化要能重新扫到（否则会漏回填）。
 *
 * @param songs    当前可见的搜索结果（翻页会变长）
 * @param resetKey 关键词 + 插件集合；变了就清空（新搜索不继承旧回填）
 */
export interface ExistingBackfill {
    map: ReadonlyMap<string, leafy.Song>
}

interface BackfillStore {
    key: string
    map: Map<string, leafy.Song>
}

interface SeenBucket {
    key: string
    ids: Set<string>
}

/** 空表常量：避免每次渲染新建 Map，让下游按引用比较时稳定 */
const EMPTY: ReadonlyMap<string, leafy.Song> = new Map()

export function useExistingBackfill(
    songs: readonly leafy.Plugin.Song[],
    resetKey: string,
): ExistingBackfill {
    const [store, setStore] = useState<BackfillStore>(() => ({ key: resetKey, map: new Map() }))
    const seenRef = useRef<SeenBucket>({ key: resetKey, ids: new Set() })

    /** 换关键词 / 插件集合后第一次触及 seen 时重建桶 */
    const seenOf = (key: string): Set<string> => {
        if (seenRef.current.key !== key) seenRef.current = { key, ids: new Set() }
        return seenRef.current.ids
    }

    useEffect(() => {
        const seen = seenOf(resetKey)
        const missing: { pid: string; pluginSongId: string; key: string }[] = []
        for (const s of songs) {
            const k = songKey(s.pluginId ?? '', s.pluginSongId)
            if (seen.has(k)) continue
            missing.push({ pid: s.pluginId ?? '', pluginSongId: s.pluginSongId, key: k })
        }
        if (missing.length === 0) return

        let cancelled = false
        void (async () => {
            const byPlugin = new Map<string, string[]>()
            for (const m of missing) {
                const arr = byPlugin.get(m.pid)
                if (arr) arr.push(m.pluginSongId)
                else byPlugin.set(m.pid, [m.pluginSongId])
            }

            const found = new Map<string, leafy.Song>()
            for (const [pid, ids] of byPlugin) {
                const r = await getSongsByPluginSongs(pid, ids)
                if (cancelled) return
                if (!isOk(r)) continue
                for (const song of r.value) found.set(songKey(song.pluginId, song.pluginSongId), song)
            }
            if (cancelled) return

            // 到这里才算「查过了」：中途取消不标记，下次 songs 变化会重新扫到这批 id
            for (const m of missing) seen.add(m.key)
            if (found.size === 0) return

            setStore((prev) => {
                const base = prev.key === resetKey ? prev.map : new Map<string, leafy.Song>()
                const next = new Map(base)
                for (const [k, song] of found) next.set(k, song)
                return { key: resetKey, map: next }
            })
        })()

        return () => {
            cancelled = true
        }
        // seenOf 是纯 ref 读写，不入依赖
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [songs, resetKey])

    const map = store.key === resetKey ? store.map : EMPTY
    return { map }
}
