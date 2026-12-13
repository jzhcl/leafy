import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Checkbox } from '@renderer/components/ui/Checkbox'
import { Icon } from '@renderer/components/Icon'
import { Modal } from '@renderer/components/ui/Modal'
import { AppLink } from '@renderer/components/ui/AppLink'
import { pluginClient } from '@renderer/lib/plugin-client'
import { getPluginDataStats, type PluginDataStats } from '@renderer/lib/db'
import { openExternal } from '@renderer/lib/system'
import { message } from '@renderer/lib/message'
import { usePluginStore, checkStateOf } from '@renderer/store/pluginStore'
import { PluginIcon, PluginEnableButton, ChangelogBody, formatDate } from './pluginParts'

/** 命令 / 提供者的开关直接内联在条目里 */
const isCommandEnabled = (p: leafy.Plugin.Info, command: string): boolean =>
    p.commands.find((c) => c.command === command)?.enable !== false

const isProviderEnabled = (p: leafy.Plugin.Info, toPluginId: string, command: string): boolean =>
    p.providers.find((pr) => pr.toPluginId === toPluginId && pr.command === command)?.enable !== false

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

/**
 * 更新日志按「插件@版本」缓存：进详情拉一次全量，之后默认只渲染最新版本，
 * 展开时渲染其余版本（不再发请求）。StrictMode 双挂载与来回切页都只拉一次；
 * 插件版本变了（更新过）就重新拉。
 */
const changelogCache = new Map<string, leafy.Plugin.ChangelogResult>()

/** 一行开关：左标签右勾选，用于自动更新与命令 / 提供者 */
function ToggleLine({
    name,
    hint,
    checked,
    onChange,
}: {
    name: string
    hint?: string
    checked: boolean
    onChange: (enabled: boolean) => void
}) {
    return (
        <label className="plugin-line">
            <div className="plugin-line-label">
                <span className="plugin-line-name">{name}</span>
                {hint && <span className="plugin-line-hint">{hint}</span>}
            </div>
            <Checkbox checked={checked} ariaLabel={name} onChange={onChange}/>
        </label>
    )
}

/**
 * 插件详情页：路由 /settings/plugin/:id。
 *
 * 按内容优先级自上而下：基本信息 → 关联 → 版本 → 更新日志 → 自动更新 → 组件。
 * 检查更新与更新都只在总览页；这里只读总览页留下的检查快照。
 */
export function PluginDetail() {
    const { id } = useParams<{ id: string }>()
    const installed = usePluginStore((s) => s.installed)
    const checked = usePluginStore((s) => s.checked)
    const openPage = usePluginStore((s) => s.openPage)
    // 已安装清单由 host:snapshot 推送并缓存在 store 里，进详情页不需要再请求

    const plugin = installed.find((p) => p.id === id)

    /** 库里属于该插件的数据量：进页面就拉，卸载确认弹窗复用同一份 */
    const [stats, setStats] = useState<PluginDataStats | null>(null)
    useEffect(() => {
        if (!id) return
        let cancelled = false
        setStats(null)
        void getPluginDataStats(id).then((r) => {
            if (!cancelled && r.success) setStats(r.value)
        })
        return () => { cancelled = true }
    }, [id])

    /** 更新日志：拉一次全量，缓存按「插件@版本」 */
    const [changelog, setChangelog] = useState<leafy.Plugin.ChangelogResult | null>(null)
    const [logFailed, setLogFailed] = useState(false)
    const [expanded, setExpanded] = useState(false)
    const cacheKey = plugin ? `${plugin.id}@${plugin.version}` : ''
    useEffect(() => {
        if (!plugin) return
        const cached = changelogCache.get(cacheKey)
        if (cached) {
            setChangelog(cached)
            setLogFailed(false)
            return
        }
        let cancelled = false
        setChangelog(null)
        setLogFailed(false)
        void pluginClient.request<leafy.Plugin.ChangelogResult>('__changelog', { pluginId: plugin.id })
            .then((r) => {
                if (cancelled) return
                // 只缓存「拿到手」的结果；拿不到的留到下次进页面再试
                if (r.status !== 'unavailable') changelogCache.set(cacheKey, r)
                setChangelog(r)
            })
            .catch(() => { if (!cancelled) setLogFailed(true) })
        return () => { cancelled = true }
    }, [cacheKey])

    /** 卸载确认：关闭时只关 open，目标留着，避免退出动画里内容闪成占位 */
    const [confirmOpen, setConfirmOpen] = useState(false)
    const [busy, setBusy] = useState(false)

    if (!plugin) {
        return (
            <div className="plugin-detail-missing">
                <Icon name="info-circle" size={28}/>
                <span className="plugin-empty-text">
                    {usePluginStore.getState().loaded ? '插件不存在或已被卸载' : '加载中…'}
                </span>
                <a className="plugin-back-link" href="#/settings/plugin">返回插件列表</a>
            </div>
        )
    }

    const check = checkStateOf(checked, plugin)
    const latest = check.kind === 'update' ? check.latest : null
    const latestDate = latest
        ? changelog?.entries.find((e) => e.version === latest)?.date ?? null
        : null
    const updatedAt = formatDate(plugin.installedAt)

    const relations = stats
        ? [
            stats.songCount > 0 ? `${stats.songCount} 首歌曲` : null,
            stats.playlistCount > 0 ? `${stats.playlistCount} 个歌单` : null,
        ].filter((x): x is string => x !== null)
        : []
    const summary = stats ? getDataSummary(stats) : ''
    const impacts = stats ? getUninstallImpacts(stats) : []

    const handleTogglePlugin = async (enabled: boolean) => {
        await pluginClient.request('__setEnable', { pluginId: plugin.id, enable: enabled })
    }

    const handleToggleAutoUpdate = async (enabled: boolean) => {
        await pluginClient.request('__setAutoUpdate', { pluginId: plugin.id, enable: enabled })
    }

    const handleToggleCommand = async (command: string, enabled: boolean) => {
        await pluginClient.request('__setCommandEnable', { pluginId: plugin.id, command, enable: enabled })
    }

    const handleToggleProvider = async (targetPlugin: string, command: string, enabled: boolean) => {
        await pluginClient.request('__setProviderEnable', {
            providerPluginId: plugin.id, targetPluginId: targetPlugin, command, enable: enabled,
        })
    }

    const handleUninstall = async () => {
        setBusy(true)
        try {
            await pluginClient.request('__uninstall', { pluginId: plugin.id })
            message.success(`已卸载插件「${plugin.name}」`)
            setConfirmOpen(false)
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            message.error(`卸载插件「${plugin.name}」失败：${reason}`)
        } finally {
            setBusy(false)
        }
    }

    const entries = changelog?.entries ?? []

    return (
        <>
            <nav className="plugin-breadcrumb" aria-label="返回">
                <AppLink to="/settings/plugin" className="plugin-back-link">
                    <Icon name="chevron-left" size={14}/>
                    <span>返回</span>
                </AppLink>
            </nav>

            <section className="settings-group">
                <header className="plugin-hero">
                    <span className="plugin-hero-icon">
                        <PluginIcon icon={plugin.icon} className="plugin-hero-icon-img"/>
                    </span>
                    <div className="plugin-hero-main">
                        <h2 className="plugin-hero-name">{plugin.name}</h2>
                        <p className="plugin-hero-desc">{plugin.description || '暂无描述'}</p>
                        {plugin.home_url && (
                            <button
                                type="button"
                                className="plugin-hero-link"
                                onClick={() => void openExternal(plugin.home_url)}
                            >
                                <span>主页</span>
                                <span aria-hidden="true">↗</span>
                            </button>
                        )}
                    </div>
                    <div className="plugin-hero-actions">
                        {plugin.pagePath && (
                            <button
                                type="button"
                                className="plugin-row-entry"
                                title={`打开「${plugin.name}」的插件页面`}
                                onClick={() => openPage(plugin.id)}
                            >
                                详情
                            </button>
                        )}
                        <PluginEnableButton
                            enabled={plugin.state === 'enabled'}
                            name={plugin.name}
                            onToggle={(v) => void handleTogglePlugin(v)}
                        />
                        <button
                            type="button"
                            className="plugin-remove-btn"
                            disabled={busy}
                            onClick={() => setConfirmOpen(true)}
                        >
                            移除
                        </button>
                    </div>
                </header>

                {plugin.state === 'error' && plugin.error && (
                    <div className="plugin-error plugin-error--detail">
                        <Icon name="exclamation-circle" size={14}/>
                        <span>{plugin.error}</span>
                    </div>
                )}
            </section>

            {relations.length > 0 && (
                <section className="settings-group">
                    <header className="settings-group-header">
                        <h2 className="settings-group-title">关联</h2>
                    </header>
                    <div className="plugin-block-body">
                        <p className="plugin-relations">库中有 {relations.join(' · ')}</p>
                    </div>
                </section>
            )}

            <section className="settings-group">
                <header className="settings-group-header">
                    <h2 className="settings-group-title">版本</h2>
                </header>
                <div className="plugin-block-body">
                    <p className="plugin-version-line">
                        <span>
                            v{plugin.version}
                            {updatedAt ? ` · 更新时间 ${updatedAt}` : ''}
                        </span>
                        {latest && (
                            <span className="plugin-version-latest">
                                （最新版本 v{latest}
                                {latestDate ? `，更新时间 ${latestDate}` : ''}）
                            </span>
                        )}
                    </p>
                </div>
            </section>

            <section className="settings-group">
                <header className="settings-group-header">
                    <h2 className="settings-group-title">更新日志</h2>
                </header>
                <div className="plugin-block-body">
                    {logFailed || changelog?.status === 'unavailable' ? (
                        <p className="plugin-hint" title={changelog?.reason}>无法获取更新日志</p>
                    ) : changelog === null ? (
                        <p className="plugin-hint">正在获取更新日志…</p>
                    ) : entries.length === 0 ? (
                        <p className="plugin-hint">没有更新日志</p>
                    ) : (
                        <>
                            {(expanded ? entries : entries.slice(0, 1)).map((entry) => (
                                <article className="plugin-changelog-entry" key={entry.version}>
                                    <div className="plugin-changelog-head">
                                        <span className="plugin-changelog-version">v{entry.version}</span>
                                        {entry.date && (
                                            <span className="plugin-changelog-date">{entry.date}</span>
                                        )}
                                    </div>
                                    <ChangelogBody body={entry.body}/>
                                </article>
                            ))}
                            {entries.length > 1 && (
                                <button
                                    type="button"
                                    className="plugin-changelog-more"
                                    onClick={() => setExpanded((v) => !v)}
                                >
                                    <Icon name="chevron-down" size={12}/>
                                    <span>{expanded ? '收起' : `展开更多版本（共 ${entries.length} 个）`}</span>
                                </button>
                            )}
                        </>
                    )}
                </div>
            </section>

            <section className="settings-group">
                <header className="settings-group-header">
                    <h2 className="settings-group-title">自动更新</h2>
                </header>
                <div className="plugin-block-body">
                    <ToggleLine
                        name="自动更新"
                        hint="每 6 小时检查，禁用的插件不参与"
                        checked={plugin.autoUpdate !== false}
                        onChange={(v) => void handleToggleAutoUpdate(v)}
                    />
                </div>
            </section>

            {(plugin.commands.length > 0 || plugin.providers.length > 0) && (
                <section className="settings-group">
                    <header className="settings-group-header">
                        <h2 className="settings-group-title">组件</h2>
                    </header>
                    <div className="plugin-block-body">
                        {plugin.commands.map((c) => (
                            <ToggleLine
                                key={c.command}
                                name={c.title ?? c.command}
                                hint={c.command}
                                checked={isCommandEnabled(plugin, c.command)}
                                onChange={(v) => void handleToggleCommand(c.command, v)}
                            />
                        ))}
                        {plugin.providers.map((pr) => (
                            <ToggleLine
                                key={`${pr.toPluginId}:${pr.command}`}
                                name={pr.title ?? pr.command}
                                hint={`${pr.toPluginId}:${pr.command}`}
                                checked={isProviderEnabled(plugin, pr.toPluginId, pr.command)}
                                onChange={(v) => void handleToggleProvider(pr.toPluginId, pr.command, v)}
                            />
                        ))}
                    </div>
                </section>
            )}

            <Modal
                open={confirmOpen}
                onOpenChange={setConfirmOpen}
                title="卸载插件"
                className="modal--plugin-uninstall"
                escClosable={!busy}
            >
                <div className="plugin-confirm">
                    <div className="plugin-confirm-target">
                        <PluginIcon icon={plugin.icon} className="plugin-confirm-icon"/>
                        <div className="plugin-confirm-target-info">
                            <span className="plugin-confirm-name">{plugin.name}</span>
                            <span className="plugin-confirm-version">v{plugin.version}</span>
                            {stats === null ? null : summary && <span className="plugin-confirm-hint">{summary}</span>}
                        </div>
                    </div>
                    <div className="plugin-confirm-section">
                        <div className="plugin-confirm-section-title">影响</div>
                        {stats === null ? (
                            confirmOpen && <div className="plugin-confirm-pending">正在统计插件数据…</div>
                        ) : (
                            <ul className="plugin-confirm-list">
                                {impacts.map((it) => (
                                    <li key={it.text} className={`plugin-confirm-item plugin-confirm-item--${it.tone}`}>
                                        <Icon name={IMPACT_ICON[it.tone]} size={14}/>
                                        <span>{it.text}</span>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                    <div className="plugin-confirm-actions">
                        <button type="button" className="plugin-confirm-cancel" onClick={() => setConfirmOpen(false)}>
                            取消
                        </button>
                        <button type="button" className="plugin-confirm-ok" disabled={busy} onClick={() => void handleUninstall()}>
                            {busy ? '卸载中…' : '确认卸载'}
                        </button>
                    </div>
                </div>
            </Modal>
        </>
    )
}
