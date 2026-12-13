import { memo, useMemo } from 'react'
import { useSettingsStore } from '@renderer/store'
import { usePluginStore } from '@renderer/store/pluginStore'

/**
 * 插件来源标签。
 *
 *   1. `pluginId === 'local'` → 「本地」
 *   2. 能在插件清单查到 → `plugin.alias || plugin.name`（alias 是歌曲来源标签，
 *      缺省回落到 name；过长在渲染端截断，避免撑破行内布局）
 *   3. 查不到（插件已卸载 / 无记录）→ 原始 `pluginId`
 *
 * 与 `LocalBadge` 的区别：那个表达「离线可播放」（`downloadQualities` 非空，图标），
 * 这个表达「这首歌从哪来」（文字标签），两者判据不同、可同时出现。
 */

/** 来源标签最长显示字符数；超长用省略号收尾 */
const MAX_LABEL = 8
const shortLabel = (text: string) =>
    [...text].length > MAX_LABEL ? `${[...text].slice(0, MAX_LABEL - 1).join('')}…` : text

interface PluginTagProps {
    pluginId: string
}

function PluginTagImpl({ pluginId }: PluginTagProps) {
    const enabled = useSettingsStore((s) => s.settings['playlist.showPluginTag'])
    const plugins = usePluginStore((s) => s.installed)
    const labels = useMemo(
        () => Object.fromEntries(plugins.map((p) => [p.id, shortLabel(p.alias || p.name)])),
        [plugins],
    )

    if (!enabled) return null
    const label = pluginId === 'local' ? '本地' : (labels[pluginId] ?? pluginId)
    return <span className="song-tag song-tag--plugin">{label}</span>
}

export const PluginTag = memo(PluginTagImpl)
