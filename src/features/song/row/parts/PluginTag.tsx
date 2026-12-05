import { memo, useEffect, useState } from 'react'
import { useSettingsStore } from '@renderer/store'
import { pluginClient } from '@renderer/lib/plugin-client'

/**
 * 插件来源标签。
 *
 *   1. `pluginId === 'local'` → 「本地」
 *   2. 能在插件清单查到 → `plugin.label || plugin.name`（label 是插件自报的短标识，优先）
 *   3. 查不到（插件已卸载 / 无记录）→ 原始 `pluginId`
 *
 * 与 `LocalBadge` 的区别：那个表达「离线可播放」（`downloadQualities` 非空，图标），
 * 这个表达「这首歌从哪来」（文字标签），两者判据不同、可同时出现。
 */

/** 清单是只读元数据：模块内缓存一次 __list，避免每行歌曲都发请求。 */
let labelsPromise: Promise<Record<string, string>> | undefined
function getPluginLabels(): Promise<Record<string, string>> {
    labelsPromise ??= pluginClient.request<{ plugins: PluginInfo[] }>('__list')
        .then((r) => Object.fromEntries(
            (r.plugins ?? []).map((p) => [p.id, p.label || p.name || p.id]),
        ))
        .catch(() => ({}))
    return labelsPromise
}

interface PluginTagProps {
    pluginId: string
}

function PluginTagImpl({ pluginId }: PluginTagProps) {
    const enabled = useSettingsStore((s) => s.settings['playlist.showPluginTag'])
    const [labels, setLabels] = useState<Record<string, string>>({})

    useEffect(() => {
        let cancelled = false
        void getPluginLabels().then((m) => { if (!cancelled) setLabels(m) })
        return () => { cancelled = true }
    }, [])

    if (!enabled) return null
    const label = pluginId === 'local' ? '本地' : (labels[pluginId] ?? pluginId)
    return <span className="song-tag song-tag--plugin">{label}</span>
}

export const PluginTag = memo(PluginTagImpl)
