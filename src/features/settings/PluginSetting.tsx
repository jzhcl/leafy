import { useEffect, useMemo, useState } from 'react'
import { Icon } from '@renderer/components/Icon'
import { pluginClient } from '@renderer/lib/plugin-client'
import { openDirInExplorer } from '@renderer/lib/file'
import { message } from '@renderer/lib/message'
import { useNavigateTo } from '@renderer/hooks/useNavigateTo'
import { usePluginStore, checkStateOf } from '@renderer/store/pluginStore'
import { PluginIcon, PluginEnableButton, PluginCheckTag } from './pluginParts'

/**
 * 插件总览页：上方「已安装」（列表项），下方「发现」（卡片）。
 *
 * 列表项整行可点进详情；右侧操作区 stopPropagation。
 */
export function PluginSetting() {
    const installed = usePluginStore((s) => s.installed)
    const catalog = usePluginStore((s) => s.catalog)
    const loaded = usePluginStore((s) => s.loaded)
    const checked = usePluginStore((s) => s.checked)
    const runtimeKind = usePluginStore((s) => s.runtimeKind)
    const nodeVersion = usePluginStore((s) => s.nodeVersion)
    const refresh = usePluginStore((s) => s.refresh)
    const openPage = usePluginStore((s) => s.openPage)
    const checkUpdate = usePluginStore((s) => s.checkUpdate)
    const navigateTo = useNavigateTo()
    useEffect(() => { void refresh() }, [refresh])

    // 可安装 = 索引里未安装的部分；安装 / 卸载后自动重算
    const available = useMemo(
        () => catalog.filter((entry) => !installed.some((p) => p.id === entry.id)),
        [catalog, installed],
    )

    /** 正在安装 / 正在更新的插件 id 集合：只让对应行显示进行态 */
    const [installing, setInstalling] = useState<Set<string>>(new Set())
    const [updating, setUpdating] = useState<Set<string>>(new Set())
    const [checking, setChecking] = useState(false)

    /** 打开插件目录 */
    const handleOpenDir = async () => {
        const dir = await pluginClient.request<string>('__dir')
        if (!dir) return
        await openDirInExplorer(dir)
    }

    const handleTogglePlugin = async (p: leafy.Plugin.Info, enabled: boolean) => {
        await pluginClient.request('__setEnable', { pluginId: p.id, enable: enabled })
    }

    const handleInstall = async (entry: leafy.Plugin.CatalogEntry) => {
        setInstalling((prev) => new Set(prev).add(entry.id))
        try {
            const result = await pluginClient.request<{ id: string; name: string }>('__install', { name: entry.id })
            message.success(`已安装插件「${result.name}」`)
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            message.error(`安装插件「${entry.name}」失败：${reason}`)
        } finally {
            setInstalling((prev) => {
                const next = new Set(prev)
                next.delete(entry.id)
                return next
            })
        }
    }

    const handleUpdate = async (p: leafy.Plugin.Info) => {
        setUpdating((prev) => new Set(prev).add(p.id))
        try {
            const updated = await pluginClient.request<{ name: string; version: string }>(
                '__update', { pluginId: p.id },
            )
            message.success(`已更新「${updated.name}」到 v${updated.version}`)
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            message.error(`更新插件「${p.name}」失败：${reason}`)
        } finally {
            setUpdating((prev) => {
                const next = new Set(prev)
                next.delete(p.id)
                return next
            })
        }
    }

    const handleCheckAll = async () => {
        setChecking(true)
        try {
            const r = await checkUpdate()
            const updates = r.results.filter((x) => x.hasUpdate).length
            const failed = r.results.filter((x) => x.error).length
            const parts: string[] = []
            if (updates > 0) parts.push(`${updates} 个插件有新版本`)
            if (failed > 0) parts.push(`${failed} 个插件无法检查更新`)
            if (parts.length === 0) message.success('全部插件已是最新')
            else message.info(parts.join('，'))
            // 检查顺带刷新了索引缓存里的版本与图标，同步一次可安装列表
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            message.error(`检查更新失败：${reason}`)
        } finally {
            setChecking(false)
        }
    }

    return (
        <>
            <section className="settings-group">
                <header className="settings-group-header">
                    <h2 className="settings-group-title">已安装的插件</h2>
                    <div className="settings-toolbar">
                        <button
                            type="button"
                            className="icon-button center icon-button--sm"
                            title="在文件管理器中打开插件目录"
                            onClick={() => void handleOpenDir()}
                        >
                            <Icon name="folder"/>
                        </button>
                    </div>
                </header>

                {installed.length === 0 ? (
                    <div className="plugin-empty">
                        <Icon name="info-circle" size={28}/>
                        <span className="plugin-empty-text">暂无已安装的插件</span>
                    </div>
                ) : (
                    <div className="plugin-list">
                        {installed.map((p) => {
                            const state = checkStateOf(checked, p)
                            const busy = updating.has(p.id)
                            return (
                                <div
                                    key={p.id}
                                    className={`plugin-row${p.state === 'error' ? ' is-error' : ''}`}
                                    role="link"
                                    tabIndex={0}
                                    onClick={() => navigateTo(`/settings/plugin/${p.id}`)}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                            e.preventDefault()
                                            navigateTo(`/settings/plugin/${p.id}`)
                                        }
                                    }}
                                >
                                    <span className="plugin-row-icon">
                                        <PluginIcon icon={p.icon} className="plugin-row-icon-img"/>
                                    </span>
                                    <div className="plugin-row-main">
                                        <div className="plugin-row-title">
                                            <span className="plugin-row-name">{p.name}</span>
                                            <span className="plugin-row-version">v{p.version}</span>
                                            <PluginCheckTag state={state}/>
                                            {state.kind === 'update' && (
                                                <button
                                                    type="button"
                                                    className="plugin-row-update"
                                                    title={`更新到 v${state.latest}`}
                                                    aria-label={`更新「${p.name}」到 v${state.latest}`}
                                                    disabled={busy}
                                                    onClick={(e) => {
                                                        e.stopPropagation()
                                                        void handleUpdate(p)
                                                    }}
                                                >
                                                    <Icon name={busy ? 'reload' : 'arrow-bar-up'} size={14}/>
                                                </button>
                                            )}
                                        </div>
                                        <p className="plugin-row-desc">{p.description || '暂无描述'}</p>
                                        {p.state === 'error' && p.error && (
                                            <p className="plugin-row-error">{p.error}</p>
                                        )}
                                    </div>
                                    <div className="plugin-row-actions" onClick={(e) => e.stopPropagation()}>
                                        {p.pagePath && (
                                            <button
                                                type="button"
                                                className="plugin-row-entry"
                                                title={`打开「${p.name}」的插件页面`}
                                                onClick={() => openPage(p.id)}
                                            >
                                                详情
                                            </button>
                                        )}
                                        <PluginEnableButton
                                            enabled={p.state === 'enabled'}
                                            name={p.name}
                                            onToggle={(v) => void handleTogglePlugin(p, v)}
                                        />
                                    </div>
                                </div>
                            )
                        })}
                    </div>
                )}

                <div className="plugin-runtime">
                    <span className="plugin-runtime-text">
                        {nodeVersion
                            ? `插件运行在 Node ${nodeVersion} 上（${runtimeKind === 'bundled' ? '应用自带' : '主机自带'}）`
                            : '插件运行环境未知'}
                    </span>
                    <button
                        type="button"
                        className="settings-btn settings-btn--sm"
                        disabled={checking || installed.length === 0}
                        onClick={() => void handleCheckAll()}
                    >
                        <Icon name="refresh" size={14}/>
                        <span>{checking ? '检查中…' : '检查更新'}</span>
                    </button>
                </div>
            </section>

            <section className="settings-group">
                <header className="settings-group-header">
                    <h2 className="settings-group-title">发现</h2>
                </header>

                {!loaded ? (
                    <div className="plugin-empty">
                        <span className="plugin-empty-text">正在获取插件索引…</span>
                    </div>
                ) : catalog.length === 0 ? (
                    <div className="plugin-empty">
                        <Icon name="info-circle" size={28}/>
                        <span className="plugin-empty-text">插件索引暂不可用</span>
                    </div>
                ) : available.length === 0 ? (
                    <div className="plugin-empty">
                        <Icon name="info-circle" size={28}/>
                        <span className="plugin-empty-text">所有可用插件都已安装</span>
                    </div>
                ) : (
                    <div className="plugin-discover-grid">
                        {available.map((entry) => (
                            <div className="plugin-card" key={entry.id}>
                                <div className="plugin-card-head">
                                    <span className="plugin-card-icon">
                                        {entry.icon
                                            ? <img src={entry.icon} alt="" loading="lazy"/>
                                            : <Icon name="code" size={20}/>}
                                    </span>
                                    <span className="plugin-card-name">{entry.name}</span>
                                    <button
                                        type="button"
                                        className="settings-btn settings-btn--sm plugin-card-install"
                                        disabled={installing.has(entry.id)}
                                        onClick={() => void handleInstall(entry)}
                                    >
                                        <Icon name="download" size={14}/>
                                        {installing.has(entry.id) ? '安装中…' : '安装'}
                                    </button>
                                </div>
                                <p className="plugin-card-desc">
                                    {entry.description || '暂无描述'}
                                </p>
                                <span className="plugin-card-version">
                                    {entry.version ? `v${entry.version}` : '版本未知'}
                                </span>
                            </div>
                        ))}
                    </div>
                )}
            </section>
        </>
    )
}
