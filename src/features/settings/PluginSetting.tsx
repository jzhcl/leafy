import { useEffect, useMemo, useState } from 'react'
import { Checkbox } from '@renderer/components/ui/Checkbox'
import { Icon } from '@renderer/components/Icon'
import { Modal } from '@renderer/components/ui/Modal'
import { pluginClient } from '@renderer/lib/plugin-client'
import { openDirInExplorer } from '@renderer/lib/file'
import { getPluginDataStats, type PluginDataStats } from '@renderer/lib/db'
import { openExternal } from '@renderer/lib/system'
import { message } from '@renderer/lib/message'
import { usePluginStore, computeUpdates } from '@renderer/store/pluginStore'

const STATE_META: Record<leafy.Plugin.State, { label: string; tone: string }> = {
    enabled: { label: '已启用', tone: 'active' },
    disabled: { label: '已禁用', tone: 'inactive' },
    error: { label: '异常', tone: 'error' },
}

/** 命令 / 提供者的开关直接内联在条目里 */
const isCommandEnabled = (p: leafy.Plugin.Info, command: string): boolean =>
    p.commands.find((c) => c.command === command)?.enable !== false

const isProviderEnabled = (p: leafy.Plugin.Info, toPluginId: string, command: string): boolean =>
    p.providers.find((pr) => pr.toPluginId === toPluginId && pr.command === command)?.enable !== false

/** 插件图标：图标是图片文件或 svg 文件，直接用 img 渲染；加载失败静默隐藏 */
function PluginIcon({ icon, className }: { icon?: string | null; className?: string }) {
    if (!icon) return null
    return (
        <img
            src={icon}
            className={className}
            alt=""
            loading="lazy"
            onError={(e) => { e.currentTarget.style.display = 'none' }}
        />
    )
}

/** 从绝对路径取文件夹名 */
function folderName(dirPath: string): string {
    const parts = dirPath.split(/[\\/]/)
    return parts[parts.length - 1] ?? ''
}

/**
 * 卸载影响清单的一条。
 * tone 只表达语义（代价 / 安心 / 中性说明），具体配色归主题层。
 */
interface UninstallImpact {
    tone: 'loss' | 'safe' | 'note'
    text: string
}

const IMPACT_ICON: Record<UninstallImpact['tone'], 'exclamation-circle' | 'check-circle' | 'info-circle'> = {
    loss: 'exclamation-circle',
    safe: 'check-circle',
    note: 'info-circle',
}

/** 把统计数据译成「卸载会发生什么」 */
function getUninstallImpacts(stats: PluginDataStats): UninstallImpact[] {
    const impacts: UninstallImpact[] = [
        { tone: 'loss', text: '插件目录、配置与缓存将一并删除，不可恢复' },
    ]
    const online = stats.songCount - stats.downloadedCount
    if (online > 0) {
        impacts.push({ tone: 'loss', text: `${online} 首歌曲未下载到本地，卸载后无法播放` })
    }
    if (stats.playlistCount > 0) {
        impacts.push({ tone: 'loss', text: `${stats.playlistCount} 个歌单的在线服务将不可用` })
    }
    if (stats.downloadedCount > 0) {
        impacts.push({
            tone: 'safe',
            text: `已下载到本地的 ${stats.downloadedCount} 首歌曲不受影响`,
        })
    }
    if (stats.songCount === 0 && stats.playlistCount === 0) {
        impacts.push({ tone: 'note', text: '该插件未在程序中产生歌曲或歌单数据' })
    }
    return impacts
}

/** 目标行副行的数据摘要；无数据时返回空串 */
function getDataSummary(stats: PluginDataStats): string {
    const parts: string[] = []
    if (stats.songCount > 0) parts.push(`${stats.songCount} 首歌曲`)
    if (stats.playlistCount > 0) parts.push(`${stats.playlistCount} 个歌单`)
    if (stats.likedCount > 0) parts.push(`${stats.likedCount} 首已喜欢`)
    return parts.join(' · ')
}

export function PluginSetting() {
    // 一份 __list 同时给两份列表：进本页时首次拉取，其它页面复用同一份
    const installed = usePluginStore((s) => s.installed)
    const catalog = usePluginStore((s) => s.catalog)
    const loaded = usePluginStore((s) => s.loaded)
    const refresh = usePluginStore((s) => s.refresh)
    useEffect(() => { void usePluginStore.getState().ensure() }, [])

    // 可安装 = 索引里未安装的部分；开关插件后自动重算
    const available = useMemo(
        () => catalog.filter((entry) => !installed.some((p) => p.id === entry.id)),
        [catalog, installed],
    )

    // 是否有更新由宿主自己比对版本，不依赖插件进程标记
    const updates = useMemo(() => computeUpdates(catalog, installed), [catalog, installed])

    const [expanded, setExpanded] = useState<Set<string>>(new Set())
    /** 更新 / 卸载进行中的通用忙状态 */
    const [busy, setBusy] = useState(false)
    /** 正在安装的插件 id 集合：只有对应卡片显示「安装中…」并可并发安装 */
    const [installing, setInstalling] = useState<Set<string>>(new Set())

    /**
     * 卸载确认。
     * 关闭时只关 open、目标留着 —— Radix 的关闭动画期间面板仍在渲染，
     * 这时若把目标/统计清空，内容会在退出动画里闪成占位文案。
     */
    const [confirmTarget, setConfirmTarget] = useState<leafy.Plugin.Info | null>(null)
    const [confirmOpen, setConfirmOpen] = useState(false)
    const [stats, setStats] = useState<PluginDataStats | null>(null)
    const targetId = confirmTarget?.id ?? null

    // 统计该插件在程序中产生的数据量。只在打开 / 换目标时重置为 null（= 统计中）；
    // 关闭时不清，退出动画期间继续显示已就绪的结果。
    useEffect(() => {
        if (!confirmOpen || !targetId) return
        let cancelled = false
        setStats(null)
        void getPluginDataStats(targetId).then((r) => {
            if (!cancelled && r.success) setStats(r.value)
        })
        return () => {
            cancelled = true
        }
    }, [confirmOpen, targetId])

    const toggleExpand = (id: string) => {
        setExpanded((prev) => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })
    }

    /** 打开插件目录 */
    const handleOpenDir = async () => {
        const dir = await pluginClient.request<string>('__dir')
        if (!dir) {
            return
        }
        await openDirInExplorer(dir)
    }

    const handleTogglePlugin = async (p: leafy.Plugin.Info, enabled: boolean) => {
        await pluginClient.request('__setEnable', { pluginId: p.id, enable: enabled })
        await refresh()
    }

    const handleToggleAutoUpdate = async (p: leafy.Plugin.Info, enabled: boolean) => {
        await pluginClient.request('__setAutoUpdate', { pluginId: p.id, enable: enabled })
        await refresh()
    }

    /** 正在检查更新的插件 id 集合：只有对应卡片按钮转「检查中…」 */
    const [checking, setChecking] = useState<Set<string>>(new Set())
    /**
     * 主动检查发现的新版本：id → latest。
     * __checkUpdate 的缓存写回只在索引缓存已存在时发生（冷启动且索引从未拉成功时没有），
     * 所以更新按钮不能只依赖 updates（索引缓存比对），检查结果在这里兜底。
     */
    const [checked, setChecked] = useState<Record<string, string>>({})

    /**
     * 主动检查单个插件的远端版本（不等 6 小时索引刷新）。
     * 发现新版本就记进 checked —— 更新按钮以 checked ?? updates 为准，两条来源都通。
     */
    const handleCheckUpdate = async (p: leafy.Plugin.Info) => {
        setChecking((prev) => new Set(prev).add(p.id))
        try {
            const r = await pluginClient.request<{ local: string; latest: string | null; hasUpdate: boolean }>(
                '__checkUpdate',
                { pluginId: p.id },
            )
            if (r.hasUpdate && r.latest) {
                setChecked((prev) => ({ ...prev, [p.id]: r.latest as string }))
                message.info(`「${p.name}」发现新版本 v${r.latest}，可手动更新`)
            } else {
                setChecked((prev) => {
                    const next = { ...prev }
                    delete next[p.id]
                    return next
                })
                message.success(`「${p.name}」已是最新版本 v${r.local}`)
            }
            await refresh()
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            message.error(`检查插件「${p.name}」更新失败：${reason}`)
        } finally {
            setChecking((prev) => {
                const next = new Set(prev)
                next.delete(p.id)
                return next
            })
        }
    }

    const handleToggleCommand = async (p: leafy.Plugin.Info, command: string, enabled: boolean) => {
        await pluginClient.request('__setCommandEnable', { pluginId: p.id, command, enable: enabled })
        await refresh()
    }

    const handleToggleProvider = async (
        p: leafy.Plugin.Info,
        targetPlugin: string,
        command: string,
        enabled: boolean,
    ) => {
        await pluginClient.request('__setProviderEnable', {
            providerPluginId: p.id, targetPluginId: targetPlugin, command, enable: enabled,
        })
        await refresh()
    }

    const openConfirm = (p: leafy.Plugin.Info) => {
        setConfirmTarget(p)
        setConfirmOpen(true)
    }

    const handleUninstall = async (p: leafy.Plugin.Info) => {
        setBusy(true)
        try {
            await pluginClient.request('__uninstall', { pluginId: p.id })
            await refresh()
            message.success(`已卸载插件「${p.name}」`)
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            message.error(`卸载插件「${p.name}」失败：${reason}`)
        } finally {
            setBusy(false)
            setConfirmOpen(false)
        }
    }

    const handleOpenHome = async (url?: string) => {
        if (url) await openExternal(url)
    }

    const handleInstall = async (entry: leafy.Plugin.CatalogEntry) => {
        setInstalling((prev) => new Set(prev).add(entry.id))
        try {
            const installed = await pluginClient.request<{ id: string; name: string }>('__install', { name: entry.id })
            message.success(`已安装插件「${installed.name}」`)
            await refresh()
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
        setBusy(true)
        try {
            const updated = await pluginClient.request<{ name: string; version: string }>('__update', { pluginId: p.id })
            setChecked((prev) => {
                const next = { ...prev }
                delete next[p.id]
                return next
            })
            message.success(`已更新插件「${updated.name}」到 v${updated.version}`)
            await refresh()
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            message.error(`更新插件「${p.name}」失败：${reason}`)
        } finally {
            setBusy(false)
        }
    }

    const summary = stats ? getDataSummary(stats) : ''
    const impacts = stats ? getUninstallImpacts(stats) : []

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

                <div className="settings-group-body">
                    {installed.length === 0 ? (
                        <div className="plugin-empty">
                            <Icon name="info-circle" size={28}/>
                            <span className="plugin-empty-text">暂无已安装的插件</span>
                        </div>
                    ) : (
                        <div className="plugin-list">
                            {installed.map((p) => {
                                const isOpen = expanded.has(p.id)
                                const meta = STATE_META[p.state] ?? STATE_META.disabled
                                const folder = folderName(p.dirPath)
                                // 待更新版本：主动检查的结果优先（更新鲜），索引缓存比对兜底
                                const pendingUpdate = checked[p.id] ?? updates[p.id]
                                return (
                                    <div
                                        key={p.id}
                                        className={`plugin-item${isOpen ? ' is-open' : ''}${
                                            p.state === 'error' ? ' is-error' : ''
                                        }`}
                                    >
                                        <div
                                            className="plugin-item-main"
                                            onClick={() => toggleExpand(p.id)}
                                        >
                                            <button
                                                type="button"
                                                className="icon-button center plugin-expand"
                                                title={isOpen ? '收起' : '展开'}
                                                onClick={(e) => {
                                                    e.stopPropagation()
                                                    toggleExpand(p.id)
                                                }}
                                            >
                                                <Icon name="chevron-right"/>
                                            </button>
                                            <PluginIcon
                                                icon={p.icon}
                                                className="plugin-item-icon"
                                            />
                                            <div className="plugin-item-info">
                                                <div className="plugin-item-name-row">
                                                    <span className="plugin-item-name">
                                                        {p.name}
                                                    </span>
                                                    <span className="plugin-item-version">
                                                        v{p.version}
                                                    </span>
                                                    <span
                                                        className={`plugin-badge plugin-badge--${meta.tone}`}
                                                    >
                                                        {meta.label}
                                                    </span>
                                                    {pendingUpdate && (
                                                        <span className="plugin-badge plugin-badge--update">
                                                            可更新 v{pendingUpdate}
                                                        </span>
                                                    )}
                                                </div>
                                                {p.description && (
                                                    <span className="plugin-item-desc">
                                                        {p.description}
                                                    </span>
                                                )}
                                            </div>
                                            <div
                                                className="plugin-item-enable"
                                                onClick={(e) => e.stopPropagation()}
                                            >
                                                <Checkbox
                                                    checked={p.state === 'enabled'}
                                                    ariaLabel={`启用 ${p.name}`}
                                                    onChange={(v) => void handleTogglePlugin(p, v)}
                                                />
                                            </div>
                                        </div>

                                        {p.state === 'error' && p.error && (
                                            <div
                                                className="plugin-error"
                                                onClick={(e) => e.stopPropagation()}
                                            >
                                                <Icon name="exclamation-circle" size={14}/>
                                                <span>{p.error}</span>
                                            </div>
                                        )}

                                        <div className="plugin-detail-wrap">
                                            <div
                                                className="plugin-detail"
                                                onClick={(e) => e.stopPropagation()}
                                            >
                                                <div className="plugin-detail-inner">
                                                    <div className="plugin-meta">
                                                        <span className="plugin-meta-item">
                                                            <span className="plugin-meta-key">
                                                                插件 ID
                                                            </span>
                                                            <span className="plugin-meta-mono">
                                                                {p.id}
                                                            </span>
                                                        </span>
                                                        {folder && (
                                                            <span className="plugin-meta-item">
                                                                <span className="plugin-meta-key">
                                                                    文件夹
                                                                </span>
                                                                <span className="plugin-meta-mono">
                                                                    {folder}
                                                                </span>
                                                            </span>
                                                        )}
                                                        {p.home_url && (
                                                            <button
                                                                type="button"
                                                                className="plugin-meta-item plugin-meta-link"
                                                                onClick={() =>
                                                                    void handleOpenHome(p.home_url)
                                                                }
                                                            >
                                                                <span className="plugin-meta-key">
                                                                    主页
                                                                </span>
                                                                <span className="plugin-meta-arrow">
                                                                    ↗
                                                                </span>
                                                            </button>
                                                        )}
                                                    </div>

                                                    {p.commands.length > 0 && (
                                                        <div className="plugin-subsection">
                                                            <div className="plugin-subsection-title">
                                                                命令
                                                            </div>
                                                            {p.commands.map((c) => {
                                                                const cmdEnabled = isCommandEnabled(p, c.command)
                                                                return (
                                                                    <div
                                                                        className="plugin-row"
                                                                        key={c.command}
                                                                        onClick={() =>
                                                                            void handleToggleCommand(
                                                                                p,
                                                                                c.command,
                                                                                !cmdEnabled,
                                                                            )
                                                                        }
                                                                    >
                                                                        <div className="plugin-row-label">
                                                                            <span className="plugin-row-name">
                                                                                {c.title ?? c.command}
                                                                            </span>
                                                                            <span className="plugin-row-cmd">
                                                                                {c.command}
                                                                            </span>
                                                                        </div>
                                                                        <span
                                                                            className="plugin-row-toggle"
                                                                            onClick={(e) =>
                                                                                e.stopPropagation()
                                                                            }
                                                                        >
                                                                            <Checkbox
                                                                                checked={cmdEnabled}
                                                                                ariaLabel={`启用 ${c.title ?? c.command}`}
                                                                                onChange={(v) =>
                                                                                    void handleToggleCommand(
                                                                                        p,
                                                                                        c.command,
                                                                                        v,
                                                                                    )
                                                                                }
                                                                            />
                                                                        </span>
                                                                    </div>
                                                                )
                                                            })}
                                                        </div>
                                                    )}

                                                    {p.providers.length > 0 && (
                                                        <div className="plugin-subsection">
                                                            <div className="plugin-subsection-title">
                                                                提供者
                                                            </div>
                                                            {p.providers.map((pr) => {
                                                                const prEnabled = isProviderEnabled(
                                                                    p,
                                                                    pr.toPluginId,
                                                                    pr.command,
                                                                )
                                                                return (
                                                                    <div
                                                                        className="plugin-row"
                                                                        key={`${pr.toPluginId}:${pr.command}`}
                                                                        onClick={() =>
                                                                            void handleToggleProvider(
                                                                                p,
                                                                                pr.toPluginId,
                                                                                pr.command,
                                                                                !prEnabled,
                                                                            )
                                                                        }
                                                                    >
                                                                        <div className="plugin-row-label">
                                                                            <span className="plugin-row-name">
                                                                                {pr.title ??
                                                                                    pr.command}
                                                                            </span>
                                                                            <span className="plugin-row-cmd">
                                                                                {pr.toPluginId}:
                                                                                {pr.command}
                                                                            </span>
                                                                        </div>
                                                                        <span
                                                                            className="plugin-row-toggle"
                                                                            onClick={(e) =>
                                                                                e.stopPropagation()
                                                                            }
                                                                        >
                                                                            <Checkbox
                                                                                checked={prEnabled}
                                                                                ariaLabel={`启用 ${pr.toPluginId}:${pr.command}`}
                                                                                onChange={(v) =>
                                                                                    void handleToggleProvider(
                                                                                        p,
                                                                                        pr.toPluginId,
                                                                                        pr.command,
                                                                                        v,
                                                                                    )
                                                                                }
                                                                            />
                                                                        </span>
                                                                    </div>
                                                                )
                                                            })}
                                                        </div>
                                                    )}

                                                    {p.commands.length === 0 &&
                                                        p.providers.length === 0 && (
                                                            <div className="plugin-detail-empty">
                                                                该插件未声明命令或提供者
                                                            </div>
                                                        )}

                                                    <div className="plugin-detail-actions">
                                                        <label className="plugin-auto-update">
                                                            <span>自动更新</span>
                                                            <Checkbox
                                                                checked={p.autoUpdate !== false}
                                                                ariaLabel={`自动更新 ${p.name}`}
                                                                onChange={(v) =>
                                                                    void handleToggleAutoUpdate(p, v)
                                                                }
                                                            />
                                                        </label>
                                                        <button
                                                            type="button"
                                                            className="settings-btn settings-btn--sm"
                                                            disabled={busy || checking.has(p.id)}
                                                            onClick={() => void handleCheckUpdate(p)}
                                                        >
                                                            <Icon name="refresh" size={14}/>
                                                            <span>
                                                                {checking.has(p.id) ? '检查中…' : '检查更新'}
                                                            </span>
                                                        </button>
                                                        {pendingUpdate && (
                                                            <button
                                                                type="button"
                                                                className="settings-btn settings-btn--sm"
                                                                disabled={busy}
                                                                onClick={() => void handleUpdate(p)}
                                                            >
                                                                <Icon name="reload" size={14}/>
                                                                <span>更新到 v{pendingUpdate}</span>
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            className="plugin-del-btn"
                                                            disabled={busy}
                                                            onClick={() => openConfirm(p)}
                                                        >
                                                            <Icon name="trash"/>
                                                            <span>卸载插件</span>
                                                        </button>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                )
                            })}
                        </div>
                    )}

                    <p className="plugin-note">
                        插件的安装、启用与卸载都在这里完成；已安装插件由插件进程记录，
                        手动往插件目录里放文件夹不会被识别。
                    </p>
                </div>
            </section>

            <section className="settings-group">
                <header className="settings-group-header">
                    <h2 className="settings-group-title">可用插件</h2>
                </header>
                <div className="settings-group-body">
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
                        <div className="plugin-card-grid">
                            {available.map((entry) => (
                                <div className="plugin-item plugin-card" key={entry.id}>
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
                                    {entry.version && (
                                        <div className="plugin-card-meta">
                                            <span>v{entry.version}</span>
                                        </div>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </section>

            <Modal
                open={confirmOpen}
                onOpenChange={setConfirmOpen}
                title="卸载插件"
                className="modal--plugin-uninstall"
                escClosable={!busy}
            >
                <div className="plugin-confirm">
                    <div className="plugin-confirm-target">
                        <PluginIcon
                            icon={confirmTarget?.icon}
                            className="plugin-confirm-icon"
                        />
                        <div className="plugin-confirm-target-info">
                            <span className="plugin-confirm-name">{confirmTarget?.name}</span>
                            <span className="plugin-confirm-version">v{confirmTarget?.version}</span>
                            {stats === null ? null : (
                                summary && <span className="plugin-confirm-hint">{summary}</span>
                            )}
                        </div>
                    </div>

                    <div className="plugin-confirm-section">
                        <div className="plugin-confirm-section-title">影响</div>
                        {stats === null ? (
                            confirmOpen && (
                                <div className="plugin-confirm-pending">正在统计插件数据…</div>
                            )
                        ) : (
                            <ul className="plugin-confirm-list">
                                {impacts.map((it) => (
                                    <li
                                        key={it.text}
                                        className={`plugin-confirm-item plugin-confirm-item--${it.tone}`}
                                    >
                                        <Icon name={IMPACT_ICON[it.tone]} size={14}/>
                                        <span>{it.text}</span>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>

                    <div className="plugin-confirm-actions">
                        <button
                            type="button"
                            className="plugin-confirm-cancel"
                            onClick={() => setConfirmOpen(false)}
                        >
                            取消
                        </button>
                        <button
                            type="button"
                            className="plugin-confirm-ok"
                            disabled={busy}
                            onClick={() => confirmTarget && void handleUninstall(confirmTarget)}
                        >
                            {busy ? '卸载中…' : '确认卸载'}
                        </button>
                    </div>
                </div>
            </Modal>
        </>
    )
}
