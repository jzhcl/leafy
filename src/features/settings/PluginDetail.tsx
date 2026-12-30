import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Icon } from '@renderer/components/Icon'
import { Modal } from '@renderer/components/ui/Modal'
import { ScrollArea } from '@renderer/components/ui/ScrollArea'
import { Switch } from '@renderer/components/ui/Switch'
import { pluginClient } from '@renderer/lib/plugin-client'
import { getPluginDataStats, type PluginDataStats } from '@renderer/lib/db'
import { openExternal } from '@renderer/lib/system'
import { message } from '@renderer/lib/message'
import { usePluginStore, checkStateOf } from '@renderer/store/pluginStore'
import { useStretchUnderline } from '@renderer/hooks/useStretchUnderline'
import { ChangelogSkeleton, DocSkeleton, Markdown, PluginCheckTag, PluginIcon, stripLeadingTitle } from './pluginParts'
import { usePluginChangelog, usePluginReadme, type DocState } from './pluginDocs'
import { PluginChainSettings, type ChainFocus } from './PluginChainSettings'

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** 主页链接文案：作者/插件ID；没有作者时只显示插件 ID */
const homeLabelOf = (author: string | null | undefined, id: string): string => {
    const name = author?.trim()
    return name ? `${name}/${id}` : id
}

/** 更新日期取插件 CHANGELOG.md 最新版本块的日期 */
const updateDateOf = (doc: DocState<leafy.Plugin.ChangelogResult>): string | null =>
    doc.status === 'ready' && doc.data.status === 'ok' ? doc.data.entries[0]?.date ?? null : null

// ---------------------------------------------------------------- 文档正文

/** Readme 原文：去掉开头 `# 标题`（头部已展示插件名），再按禁用原始 HTML 的 Markdown 渲染 */
function ReadmeBody({ doc }: { doc: DocState<leafy.Plugin.ReadmeResult> }) {
    if (doc.status === 'loading') return <DocSkeleton/>
    if (doc.status === 'failed') return <p className="plugin-doc-hint is-error">获取说明失败：{doc.reason}</p>
    if (doc.data.status === 'unavailable') {
        return (
            <p className="plugin-doc-hint" title={doc.data.reason}>
                无法获取说明{doc.data.reason ? `：${doc.data.reason}` : ''}
            </p>
        )
    }
    if (doc.data.status === 'empty') return <p className="plugin-doc-hint">此插件没有说明</p>
    return <Markdown content={stripLeadingTitle(doc.data.content)}/>
}

function ChangelogBody({ doc }: { doc: DocState<leafy.Plugin.ChangelogResult> }) {
    if (doc.status === 'loading') return <ChangelogSkeleton/>
    if (doc.status === 'failed') return <p className="plugin-doc-hint is-error">获取更新日志失败：{doc.reason}</p>
    const data = doc.data
    if (data.status === 'unavailable') {
        return <p className="plugin-doc-hint" title={data.reason}>无法获取更新日志</p>
    }
    if (data.status === 'empty' || data.entries.length === 0) {
        return <p className="plugin-doc-hint">该插件没有提供更新日志</p>
    }
    return (
        <div className="plugin-log-list">
            {data.entries.map((entry, i) => (
                <article className="plugin-log-entry" key={`${entry.version}:${i}`}>
                    <div className="plugin-log-head">
                        <span className="plugin-log-version">{entry.version}</span>
                        {entry.date && <span className="plugin-log-date">{entry.date}</span>}
                    </div>
                    {entry.body.trim()
                        ? <Markdown content={entry.body}/>
                        : <p className="plugin-doc-hint">（该版本没有写内容）</p>}
                </article>
            ))}
        </div>
    )
}

// ---------------------------------------------------------------- 发现页详情

/**
 * 发现页详情，固定头部 + 独立滚动的 Readme：
 * 第 1 行名称；第 2 行 主页（作者/插件ID）· 版本 · 更新日期；第 3 行 描述 + 安装按钮。
 * 有图标时图标显示在第 1、2 行左侧。
 */
export function DiscoverDetail({
    entry,
    installed,
    installing,
    onInstall,
}: {
    entry: leafy.Plugin.CatalogEntry
    installed: boolean
    installing: boolean
    onInstall: () => void
}) {
    const changelog = usePluginChangelog(entry.id, entry.home_url, entry.version)
    const readme = usePluginReadme(entry.id, entry.home_url, entry.version)

    const updateDate = updateDateOf(changelog)
    const versionText = entry.version ?? '版本未知'
    const homeLabel = homeLabelOf(entry.author, entry.id)
    const readmeSig = readme.status === 'ready'
        ? `${readme.data.status}:${readme.data.content.length}`
        : readme.status

    return (
        <div className="plugin-detail plugin-detail--fixed">
            <header className="plugin-detail-head">
                <div className="plugin-detail-top">
                    {entry.icon && (
                        <span className="plugin-detail-icon">
                            <PluginIcon icon={entry.icon} className="plugin-detail-icon-img"/>
                        </span>
                    )}
                    <div className="plugin-detail-main">
                        <h2 className="plugin-detail-name">{entry.name}</h2>
                        <div className="plugin-detail-meta">
                            <button
                                type="button"
                                className="plugin-detail-home"
                                title="打开插件主页"
                                onClick={() => void openExternal(entry.home_url)}
                            >
                                {homeLabel}
                            </button>
                            <span className="plugin-meta-sep" aria-hidden="true">·</span>
                            <span className="plugin-detail-version">{versionText}</span>
                            <span className="plugin-meta-sep" aria-hidden="true">·</span>
                            {changelog.status === 'loading' ? (
                                <span className="plugin-skel plugin-skel--inline" aria-hidden="true"/>
                            ) : (
                                <span className="plugin-detail-date">{updateDate ?? '日期未知'}</span>
                            )}
                        </div>
                    </div>
                </div>
                <div className="plugin-detail-row3">
                    <p className="plugin-detail-desc">{entry.description || '暂无描述'}</p>
                    <div className="plugin-detail-actions">
                        <button
                            type="button"
                            className="settings-btn settings-btn--primary settings-btn--lg plugin-install-btn"
                            disabled={installed || installing}
                            onClick={onInstall}
                        >
                            <Icon
                                name={installing ? 'reload' : installed ? 'check-lg' : 'download'}
                                size={15}
                                className={installing ? 'spin' : undefined}
                            />
                            <span>{installing ? '安装中…' : installed ? '已安装' : '安装'}</span>
                        </button>
                    </div>
                </div>
            </header>

            <div className="plugin-detail-divider" role="separator"/>

            <ScrollArea
                className="plugin-doc-scroll"
                scrollClassName="plugin-doc-scroll-view"
                deps={[entry.id, readmeSig, changelog.status]}
            >
                <ReadmeBody doc={readme}/>
            </ScrollArea>
        </div>
    )
}

// ---------------------------------------------------------------- 已安装详情

type DetailTab = 'overview' | 'changelog' | 'settings'

const DETAIL_TABS: { value: DetailTab; label: string }[] = [
    { value: 'overview', label: '概览' },
    { value: 'changelog', label: '更新日志' },
    { value: 'settings', label: '设置' },
]

/** 单个开关行：名称 + 说明在左，开关在右 */
function ToggleRow({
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
        <div className="plugin-toggle-row">
            <div className="plugin-toggle-text">
                <span className="plugin-toggle-name">{name}</span>
                {hint && <span className="plugin-toggle-hint">{hint}</span>}
            </div>
            <Switch checked={checked} onChange={onChange} ariaLabel={name}/>
        </div>
    )
}

/** 设置子页：自动更新 + 命令编排 / 提供者（编排组件见 PluginChainSettings） */
function SettingsTab({
    plugin,
    installed,
    chains,
    autoUpdate,
    onOpenChain,
    focus,
}: {
    plugin: leafy.Plugin.Info
    installed: readonly leafy.Plugin.Info[]
    chains: readonly leafy.Plugin.ChainInfo[]
    autoUpdate: boolean
    onOpenChain?: (receiverId: string, command: string) => void
    focus?: ChainFocus | null
}) {
    const toggleAutoUpdate = async (enabled: boolean) => {
        try {
            await pluginClient.request('__setAutoUpdate', { pluginId: plugin.id, enable: enabled })
        } catch (err) {
            message.error(`切换自动更新失败：${errorText(err)}`)
        }
    }

    return (
        <div className="plugin-prefs">
            <section className="plugin-prefs-section">
                <h3 className="plugin-prefs-title">更新</h3>
                <ToggleRow
                    name="自动更新"
                    hint="每 6 小时检查，禁用的插件不参与"
                    checked={autoUpdate}
                    onChange={(v) => void toggleAutoUpdate(v)}
                />
            </section>

            <PluginChainSettings
                plugin={plugin}
                installed={installed}
                chains={chains}
                onOpenChain={onOpenChain}
                focus={focus}
            />
        </div>
    )
}

// ---------------------------------------------------------------- 卸载确认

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
 * 已安装插件详情：固定头部 + 三个子 Tab（概览 / 更新日志 / 设置）。
 * 由父级按插件 id 挂 key，切换插件时子 Tab 自动回到「概览」。
 */
export function InstalledDetail({
    plugin,
    catalogAuthor = null,
    focus = null,
    onOpenChain,
}: {
    plugin: leafy.Plugin.Info
    /** 已安装清单可能缺少 author，从索引条目兜底 */
    catalogAuthor?: string | null
    /** 从提供者 / 路由跳到指定命令编排：直接打开设置子页并滚到该命令 */
    focus?: ChainFocus | null
    onOpenChain?: (receiverId: string, command: string) => void
}) {
    const checked = usePluginStore((s) => s.checked)
    const openPage = usePluginStore((s) => s.openPage)
    const installed = usePluginStore((s) => s.installed)
    const rev = usePluginStore((s) => s.rev)
    const check = checkStateOf(checked, plugin)

    const [tab, setTab] = useState<DetailTab>(() => (focus ? 'settings' : 'overview'))
    useEffect(() => {
        if (focus) setTab('settings')
    }, [focus])
    const { wrapRef: tabsRef, lineRef: tabsLineRef } = useStretchUnderline<HTMLDivElement>(
        tab,
        '.ld-tabs__item--active',
    )
    /** 子 Tab 正文滚动区：切换 Tab 回到顶部 */
    const bodyScrollRef = useRef<HTMLDivElement | null>(null)
    useEffect(() => {
        if (bodyScrollRef.current) bodyScrollRef.current.scrollTop = 0
    }, [tab])

    /** 详情字段与命令链按需读取；rev 变化（安装/更新/编排修改）后重取 */
    const [detail, setDetail] = useState<leafy.Plugin.PluginDetailResult | null>(null)
    const [detailError, setDetailError] = useState<string | null>(null)
    useEffect(() => {
        let cancelled = false
        setDetailError(null)
        void pluginClient.request<leafy.Plugin.PluginDetailResult>('__pluginDetail', { pluginId: plugin.id })
            .then((result) => { if (!cancelled) setDetail(result) })
            .catch((err) => { if (!cancelled) setDetailError(errorText(err)) })
        return () => { cancelled = true }
    }, [plugin.id, rev])

    // README 与更新日志由宿主按 pluginId 解析主页；更新日志只在打开对应页签时拉取
    const readme = usePluginReadme(plugin.id, '', plugin.version)
    const changelog = usePluginChangelog(plugin.id, '', plugin.version, tab === 'changelog')
    const info = detail?.info
    const author = info?.author?.trim() || catalogAuthor?.trim() || null
    const homeLabel = homeLabelOf(author, plugin.id)

    /** 更新：只让当前详情的更新按钮显示进行态 */
    const [updating, setUpdating] = useState(false)
    const handleUpdate = async () => {
        setUpdating(true)
        try {
            const updated = await pluginClient.request<{ name: string; version: string }>(
                '__update',
                { pluginId: plugin.id },
            )
            message.success(`已更新「${updated.name}」到 ${updated.version}`)
        } catch (err) {
            message.error(`更新插件「${plugin.name}」失败：${errorText(err)}`)
        } finally {
            setUpdating(false)
        }
    }

    /** 卸载确认：打开时才统计库内数据 */
    const [confirmOpen, setConfirmOpen] = useState(false)
    const [stats, setStats] = useState<PluginDataStats | null>(null)
    const [statsFailed, setStatsFailed] = useState(false)
    const [uninstalling, setUninstalling] = useState(false)
    useEffect(() => {
        if (!confirmOpen) return
        let cancelled = false
        setStats(null)
        setStatsFailed(false)
        void getPluginDataStats(plugin.id).then((r) => {
            if (cancelled) return
            if (r.success) setStats(r.value)
            else setStatsFailed(true)
        })
        return () => { cancelled = true }
    }, [confirmOpen, plugin.id])

    const handleUninstall = async () => {
        setUninstalling(true)
        try {
            await pluginClient.request('__uninstall', { pluginId: plugin.id })
            message.success(`已卸载插件「${plugin.name}」`)
            setConfirmOpen(false)
        } catch (err) {
            message.error(`卸载插件「${plugin.name}」失败：${errorText(err)}`)
        } finally {
            setUninstalling(false)
        }
    }

    const summary = stats ? getDataSummary(stats) : ''
    const impacts = stats ? getUninstallImpacts(stats) : []

    const readmeSig = readme.status === 'ready'
        ? `${readme.data.status}:${readme.data.content.length}`
        : readme.status
    const logSig = changelog.status === 'ready'
        ? `${changelog.data.status}:${changelog.data.entries.length}`
        : changelog.status
    const scrollDeps = [
        plugin.id,
        plugin.version,
        tab,
        readmeSig,
        logSig,
        plugin.state,
        plugin.pagePath ?? '',
        detail?.chains.length ?? 0,
        detail?.info.autoUpdate ?? true,
        detail?.info.versionPublishedAt ?? '',
        detailError ?? '',
        focus?.nonce ?? 0,
    ]

    let tabBody: ReactNode
    if (tab === 'overview') tabBody = <ReadmeBody doc={readme}/>
    else if (tab === 'changelog') tabBody = <ChangelogBody doc={changelog}/>
    else if (!detail) {
        tabBody = detailError
            ? <p className="plugin-doc-hint is-error">读取插件详情失败：{detailError}</p>
            : <DocSkeleton/>
    } else {
        tabBody = (
            <SettingsTab
                plugin={plugin}
                installed={installed}
                chains={detail.chains}
                autoUpdate={detail.info.autoUpdate}
                onOpenChain={onOpenChain}
                focus={focus}
            />
        )
    }

    return (
        <div className="plugin-detail plugin-detail--fixed">
            <header className="plugin-detail-head">
                <div className="plugin-detail-top">
                    {info?.icon && (
                        <span className="plugin-detail-icon">
                            <PluginIcon icon={info.icon} className="plugin-detail-icon-img"/>
                        </span>
                    )}
                    <div className="plugin-detail-main">
                        <div className="plugin-detail-title-row">
                            <h2 className="plugin-detail-name">{plugin.name}</h2>
                            <PluginCheckTag state={check}/>
                        </div>
                        <div className="plugin-detail-meta">
                            {info?.home_url ? (
                                <button
                                    type="button"
                                    className="plugin-detail-home"
                                    title="打开插件主页"
                                    onClick={() => void openExternal(info.home_url)}
                                >
                                    {homeLabel}
                                </button>
                            ) : (
                                <span className="plugin-detail-home plugin-detail-home--plain">{homeLabel}</span>
                            )}
                            <span className="plugin-meta-sep" aria-hidden="true">·</span>
                            <span className="plugin-detail-version">{plugin.version}</span>
                            <span className="plugin-meta-sep" aria-hidden="true">·</span>
                            {!detail && !detailError ? (
                                <span className="plugin-skel plugin-skel--inline" aria-hidden="true"/>
                            ) : (
                                <span className="plugin-detail-date">{info?.versionPublishedAt ?? '日期未知'}</span>
                            )}
                        </div>
                        {plugin.state === 'error' && plugin.error && (
                            <div className="plugin-error">
                                <Icon name="exclamation-circle" size={14}/>
                                <span>{plugin.error}</span>
                            </div>
                        )}
                    </div>
                </div>
                <div className="plugin-detail-row3">
                    <p className="plugin-detail-desc">
                        {info
                            ? (info.description || '暂无描述')
                            : (!detailError && <span className="plugin-skel plugin-skel--desc-long" aria-hidden="true"/>)}
                    </p>
                    <div className="plugin-detail-actions">
                        {plugin.pagePath && (
                            <button
                                type="button"
                                className="settings-btn settings-btn--sm"
                                title={`打开「${plugin.name}」的插件页面`}
                                onClick={() => openPage(plugin.id)}
                            >
                                打开页面
                            </button>
                        )}
                        {check.kind === 'update' && (
                            <button
                                type="button"
                                className="settings-btn settings-btn--sm plugin-update-btn"
                                title={`更新到 ${check.latest}`}
                                disabled={updating}
                                onClick={() => void handleUpdate()}
                            >
                                <Icon
                                    name={updating ? 'reload' : 'arrow-bar-up'}
                                    size={14}
                                    className={updating ? 'spin' : undefined}
                                />
                                <span>{updating ? '更新中…' : '更新'}</span>
                            </button>
                        )}
                        <button
                            type="button"
                            className="plugin-remove-btn"
                            onClick={() => setConfirmOpen(true)}
                        >
                            卸载
                        </button>
                    </div>
                </div>
            </header>

            <div className="ld-tabs plugin-subtabs" ref={tabsRef}>
                {DETAIL_TABS.map((t) => (
                    <button
                        key={t.value}
                        type="button"
                        className={`ld-tabs__item${tab === t.value ? ' ld-tabs__item--active' : ''}`}
                        onClick={() => setTab(t.value)}
                    >
                        {t.label}
                    </button>
                ))}
                <span className="ld-tabs__line" ref={tabsLineRef} aria-hidden="true"/>
            </div>

            <ScrollArea
                className="plugin-subtab-scroll"
                scrollClassName="plugin-subtab-scroll-view"
                scrollRef={bodyScrollRef}
                deps={scrollDeps}
            >
                {tabBody}
            </ScrollArea>

            <Modal
                open={confirmOpen}
                onOpenChange={(open) => { if (!uninstalling) setConfirmOpen(open) }}
                title="卸载插件"
                className="modal--plugin-uninstall"
                escClosable={!uninstalling}
            >
                <div className="plugin-confirm">
                    <div className="plugin-confirm-target">
                        <PluginIcon icon={info?.icon} className="plugin-confirm-icon"/>
                        <div className="plugin-confirm-target-info">
                            <span className="plugin-confirm-name">{plugin.name}</span>
                            <span className="plugin-confirm-version">{plugin.version}</span>
                            {stats && summary && <span className="plugin-confirm-hint">{summary}</span>}
                        </div>
                    </div>
                    <div className="plugin-confirm-section">
                        <div className="plugin-confirm-section-title">影响</div>
                        {stats ? (
                            <ul className="plugin-confirm-list">
                                {impacts.map((it) => (
                                    <li key={it.text} className={`plugin-confirm-item plugin-confirm-item--${it.tone}`}>
                                        <Icon name={IMPACT_ICON[it.tone]} size={14}/>
                                        <span>{it.text}</span>
                                    </li>
                                ))}
                            </ul>
                        ) : statsFailed ? (
                            <div className="plugin-confirm-pending">无法读取插件数据，卸载影响未知</div>
                        ) : (
                            confirmOpen && <div className="plugin-confirm-pending">正在统计插件数据…</div>
                        )}
                    </div>
                    <div className="plugin-confirm-actions">
                        <button
                            type="button"
                            className="plugin-confirm-cancel"
                            disabled={uninstalling}
                            onClick={() => setConfirmOpen(false)}
                        >
                            取消
                        </button>
                        <button
                            type="button"
                            className="plugin-confirm-ok"
                            disabled={uninstalling}
                            onClick={() => void handleUninstall()}
                        >
                            {uninstalling ? '卸载中…' : '确认卸载'}
                        </button>
                    </div>
                </div>
            </Modal>
        </div>
    )
}
