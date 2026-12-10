import { memo, useMemo } from 'react'
import { useSettingsStore } from '@renderer/store'
import { usePluginStore } from '@renderer/store/pluginStore'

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

interface PluginTagProps {
    pluginId: string
}

function PluginTagImpl({ pluginId }: PluginTagProps) {
    const enabled = useSettingsStore((s) => s.settings['playlist.showPluginTag'])
    // 读共享 store，不主动请求：清单在进入插件页 / 搜索页时拉过一次，这里只消费
    const plugins = usePluginStore((s) => s.installed)
    const labels = useMemo(
        () => Object.fromEntries(plugins.map((p) => [p.id, p.label || p.name])),
        [plugins],
    )

    if (!enabled) return null
    const label = pluginId === 'local' ? '本地' : (labels[pluginId] ?? pluginId)
    return <span className="song-tag song-tag--plugin">{label}</span>
}

export const PluginTag = memo(PluginTagImpl)
