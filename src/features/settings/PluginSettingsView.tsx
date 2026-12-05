import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { pluginClient } from '@renderer/lib/plugin-client'
import { toMediaUrl } from '@renderer/lib/utils'

/**
 * 插件设置页（路由 /settings/plugin-settings/:id）。
 *
 * 一个插件只有一个页面：插件目录下的 page.html。是否提供由插件进程判定，
 * 经 __list 返回 pagePath（绝对路径），渲染端转 asset:// 加载。
 * iframe 用 sandbox="allow-scripts" 保持 opaque origin，插件页面与宿主 DOM 隔离。
 */
export function PluginSettingsView() {
    const { id } = useParams<{ id: string }>()
    const [plugin, setPlugin] = useState<PluginInfo | null | undefined>(undefined)

    // 进入页面按 id 请求清单；id 变化时重新请求。
    useEffect(() => {
        let cancelled = false
        setPlugin(undefined)
        void pluginClient.request<{ plugins: PluginInfo[] }>('__list')
            .then((r) => {
                if (!cancelled) setPlugin(r.plugins?.find((p) => p.id === id) ?? null)
            })
            .catch(() => {
                if (!cancelled) setPlugin(null)
            })
        return () => { cancelled = true }
    }, [id])

    if (plugin === undefined) return <div className="settings-loading">加载中…</div>

    if (!plugin) {
        return (
            <div className="plugin-settings plugin-settings--empty">
                <span className="plugin-empty-text">插件不存在或已被卸载</span>
            </div>
        )
    }

    if (!plugin.pagePath) {
        return (
            <div className="plugin-settings plugin-settings--empty">
                <span className="plugin-empty-text">该插件未提供设置页</span>
            </div>
        )
    }

    return (
        <div className="plugin-settings">
            <iframe
                className="plugin-settings-frame"
                src={toMediaUrl(plugin.pagePath)}
                sandbox="allow-scripts"
                title={plugin.name}
            />
        </div>
    )
}
