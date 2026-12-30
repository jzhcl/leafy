import { useEffect, useState } from 'react'
import { Icon } from '@renderer/components/Icon'
import { ScrollArea } from '@renderer/components/ui/ScrollArea'
import { Switch } from '@renderer/components/ui/Switch'
import { pluginClient } from '@renderer/lib/plugin-client'
import { openDirInExplorer } from '@renderer/lib/file'
import { message } from '@renderer/lib/message'
import { usePluginStore, checkStateOf } from '@renderer/store/pluginStore'
import { useStretchUnderline } from '@renderer/hooks/useStretchUnderline'
import { PluginDetailSkeleton, PluginListSkeleton } from './pluginParts'
import { DiscoverDetail, InstalledDetail } from './PluginDetail'
import { RoutesTab } from './RoutesTab'

type PluginTab = 'discover' | 'installed' | 'route'

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** ISO 时间 → 本地 YYYY-MM-DD；缺失或非法返回 null */
function installDateText(iso?: string): string | null {
    if (!iso) return null
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return null
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * 插件设置页：顶层「发现 / 已安装（n）/ 路由」三个 Tab，
 * 每个 Tab 内左右布局：左侧插件列表（路由 Tab 为路由记录列表），右侧当前选中详情。
 */
export function PluginSetting() {
    const installed = usePluginStore((s) => s.installed)
    const catalog = usePluginStore((s) => s.catalog)
    const loaded = usePluginStore((s) => s.loaded)
    const snapshotLoaded = usePluginStore((s) => s.snapshotLoaded)
    const checked = usePluginStore((s) => s.checked)
    const runtimeKind = usePluginStore((s) => s.runtimeKind)
    const nodeVersion = usePluginStore((s) => s.nodeVersion)
    const refresh = usePluginStore((s) => s.refresh)
    const checkUpdate = usePluginStore((s) => s.checkUpdate)
    useEffect(() => { void refresh() }, [refresh])

    const [tab, setTab] = useState<PluginTab>('discover')
    const { wrapRef: tabsRef, lineRef: tabsLineRef } = useStretchUnderline<HTMLDivElement>(
        tab,
        '.ld-tabs__item--active',
    )

    /** 发现 / 已安装两个 Tab 各自记住选中的插件；列表变化（安装 / 卸载）后自动回落到第一项 */
    const [discoverId, setDiscoverId] = useState<string | null>(null)
    const [installedId, setInstalledId] = useState<string | null>(null)
    const selectedEntry = catalog.find((e) => e.id === discoverId) ?? catalog[0] ?? null
    const selectedPlugin = installed.find((p) => p.id === installedId) ?? installed[0] ?? null
    const selectedCatalogAuthor = selectedPlugin
        ? catalog.find((e) => e.id === selectedPlugin.id)?.author ?? null
        : null

    /** 从「提供者」或「路由」跳到某插件的某条命令编排：切到已安装 + 定位命令 */
    const [chainFocus, setChainFocus] = useState<{ pluginId: string; command: string; nonce: number } | null>(null)
    const openPluginChain = (receiverId: string, command: string) => {
        if (!installed.some((p) => p.id === receiverId)) {
            message.error(`插件「${receiverId}」未安装，无法打开命令编排`)
            return
        }
        setInstalledId(receiverId)
        setChainFocus({ pluginId: receiverId, command, nonce: Date.now() })
        setTab('installed')
    }

    /** 正在安装的插件 id 集合：只让对应列表项和详情按钮显示进行态 */
    const [installing, setInstalling] = useState<Set<string>>(new Set())
    const [toggling, setToggling] = useState<Set<string>>(new Set())
    const [checking, setChecking] = useState(false)

    /** 打开插件目录 */
    const handleOpenDir = async () => {
        const dir = await pluginClient.request<string>('__dir')
        if (!dir) return
        await openDirInExplorer(dir)
    }

    const handleTogglePlugin = async (p: leafy.Plugin.Info, enabled: boolean) => {
        setToggling((prev) => new Set(prev).add(p.id))
        try {
            await pluginClient.request('__setEnable', { pluginId: p.id, enable: enabled })
        } catch (err) {
            message.error(`切换插件「${p.name}」状态失败：${errorText(err)}`)
        } finally {
            setToggling((prev) => {
                const next = new Set(prev)
                next.delete(p.id)
                return next
            })
        }
    }

    const handleInstall = async (entry: leafy.Plugin.CatalogEntry) => {
        setInstalling((prev) => new Set(prev).add(entry.id))
        try {
            const result = await pluginClient.request<{ id: string; name: string }>('__install', { name: entry.id })
            setInstalledId(result.id)
            message.success(`已安装插件「${result.name}」`)
        } catch (err) {
            message.error(`安装插件「${entry.name}」失败：${errorText(err)}`)
        } finally {
            setInstalling((prev) => {
                const next = new Set(prev)
                next.delete(entry.id)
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
        } catch (err) {
            message.error(`检查更新失败：${errorText(err)}`)
        } finally {
            setChecking(false)
        }
    }

    const runtimeSource = runtimeKind === 'bundled' ? '内置' : runtimeKind === 'system' ? '全局' : '未知'
    const runtimeText = nodeVersion ? `Node ${nodeVersion} · ${runtimeSource}` : '插件运行环境未知'
    const runtimeTitle = nodeVersion
        ? `插件运行在 Node ${nodeVersion} 上（${runtimeSource}）`
        : '插件运行环境未知'

    /** 手动切 Tab 时清掉上一次的定位请求，避免回到「已安装」又自动跳到某条命令 */
    const selectTab = (next: PluginTab) => {
        setTab(next)
        setChainFocus(null)
    }

    return (
        <div className="plugin-page">
            <div className="ld-tabs plugin-tabs" ref={tabsRef}>
                <button
                    type="button"
                    className={`ld-tabs__item${tab === 'discover' ? ' ld-tabs__item--active' : ''}`}
                    onClick={() => selectTab('discover')}
                >
                    发现
                </button>
                <button
                    type="button"
                    className={`ld-tabs__item${tab === 'installed' ? ' ld-tabs__item--active' : ''}`}
                    onClick={() => selectTab('installed')}
                >
                    已安装（{installed.length}）
                </button>
                <button
                    type="button"
                    className={`ld-tabs__item${tab === 'route' ? ' ld-tabs__item--active' : ''}`}
                    onClick={() => selectTab('route')}
                >
                    路由
                </button>
                <span className="ld-tabs__line" ref={tabsLineRef} aria-hidden="true"/>
            </div>

            <div className="plugin-board">
                {tab === 'discover' ? (
                    <>
                        <aside className="plugin-pane plugin-pane--list">
                            {!loaded ? (
                                <PluginListSkeleton rows={4}/>
                            ) : catalog.length === 0 ? (
                                <div className="plugin-empty plugin-empty--fill">
                                    <Icon name="info-circle" size={28}/>
                                    <span className="plugin-empty-text">插件索引暂不可用</span>
                                    <p className="plugin-empty-hint">请检查网络后重新进入本页</p>
                                </div>
                            ) : (
                                <ScrollArea
                                    className="plugin-pane-scroll"
                                    scrollClassName="plugin-pane-scroll-view plugin-list-scroll-view"
                                    deps={[catalog.length, selectedEntry?.id ?? '']}
                                >
                                    <div className="plugin-list">
                                        {catalog.map((entry) => {
                                            const isInstalled = installed.some((p) => p.id === entry.id)
                                            const active = selectedEntry?.id === entry.id
                                            return (
                                                <div
                                                    key={entry.id}
                                                    className={`plugin-item${active ? ' is-active' : ''}`}
                                                >
                                                    <button
                                                        type="button"
                                                        className="plugin-item-main-btn"
                                                        onClick={() => setDiscoverId(entry.id)}
                                                    >
                                                        <span className="plugin-item-main">
                                                            <span className="plugin-item-title">
                                                                <span className="plugin-item-name">{entry.name}</span>
                                                                {isInstalled && (
                                                                    <span className="plugin-installed-tag" title="已安装" aria-label="已安装">
                                                                        <Icon name="check-circle" size={13}/>
                                                                    </span>
                                                                )}
                                                                <span className="plugin-item-version">
                                                                    {entry.version ?? '版本未知'}
                                                                </span>
                                                            </span>
                                                            <span className="plugin-item-desc">
                                                                {entry.description || '暂无描述'}
                                                            </span>
                                                        </span>
                                                    </button>
                                                </div>
                                            )
                                        })}
                                    </div>
                                </ScrollArea>
                            )}
                        </aside>

                        <section className="plugin-pane plugin-pane--detail">
                            {!loaded ? (
                                <PluginDetailSkeleton/>
                            ) : selectedEntry ? (
                                <DiscoverDetail
                                    key={selectedEntry.id}
                                    entry={selectedEntry}
                                    installed={installed.some((p) => p.id === selectedEntry.id)}
                                    installing={installing.has(selectedEntry.id)}
                                    onInstall={() => void handleInstall(selectedEntry)}
                                />
                            ) : (
                                <div className="plugin-empty plugin-empty--fill">
                                    <Icon name="info-circle" size={28}/>
                                    <span className="plugin-empty-text">暂无可发现的插件</span>
                                </div>
                            )}
                        </section>
                    </>
                ) : tab === 'route' ? (
                    <RoutesTab onOpenChain={openPluginChain}/>
                ) : (
                    <>
                        <aside className="plugin-pane plugin-pane--list">
                            {!snapshotLoaded ? (
                                <PluginListSkeleton rows={3} withSwitch/>
                            ) : installed.length === 0 ? (
                                <div className="plugin-empty plugin-empty--fill">
                                    <Icon name="info-circle" size={28}/>
                                    <span className="plugin-empty-text">暂无已安装的插件</span>
                                    <p className="plugin-empty-hint">在「发现」中挑选并安装插件</p>
                                </div>
                            ) : (
                                <ScrollArea
                                    className="plugin-pane-scroll"
                                    scrollClassName="plugin-pane-scroll-view plugin-list-scroll-view"
                                    deps={[installed.length, selectedPlugin?.id ?? '', checked, toggling.size]}
                                >
                                    <div className="plugin-list">
                                        {installed.map((p) => {
                                            const state = checkStateOf(checked, p)
                                            const enabled = p.state !== 'disabled'
                                            const active = selectedPlugin?.id === p.id
                                            const hasUpdate = state.kind === 'update'
                                            const installDate = installDateText(p.installedAt)
                                            const dateSuffix = installDate ? ` · 安装于 ${installDate}` : ''
                                            const versionLine = hasUpdate
                                                ? `${p.version} → ${state.latest}${dateSuffix}`
                                                : `${p.version}${dateSuffix}`
                                            return (
                                                <div
                                                    key={p.id}
                                                    className={`plugin-item plugin-item--switch${active ? ' is-active' : ''}${p.state === 'error' ? ' is-error' : ''}`}
                                                >
                                                    <button
                                                        type="button"
                                                        className="plugin-item-main-btn"
                                                        onClick={() => { setInstalledId(p.id); setChainFocus(null) }}
                                                    >
                                                        <span className="plugin-item-main">
                                                            <span className="plugin-item-title">
                                                                <span className="plugin-item-name">{p.name}</span>
                                                            </span>
                                                            <span
                                                                className={`plugin-item-sub${hasUpdate ? ' is-update' : ''}`}
                                                                title={hasUpdate ? `有新版本 ${state.latest}` : undefined}
                                                            >
                                                                {versionLine}
                                                            </span>
                                                            {p.state === 'error' && p.error && (
                                                                <span className="plugin-item-error">{p.error}</span>
                                                            )}
                                                        </span>
                                                    </button>
                                                    <Switch
                                                        checked={enabled}
                                                        disabled={toggling.has(p.id)}
                                                        ariaLabel={`${enabled ? '禁用' : '启用'}插件「${p.name}」`}
                                                        className="plugin-item-switch"
                                                        onChange={(v) => void handleTogglePlugin(p, v)}
                                                    />
                                                </div>
                                            )
                                        })}
                                    </div>
                                </ScrollArea>
                            )}

                            <div className="plugin-list-footer">
                                <span className="plugin-runtime-text" title={runtimeTitle}>{runtimeText}</span>
                                <button
                                    type="button"
                                    className="icon-button center icon-button--sm"
                                    title="在文件管理器中打开插件目录"
                                    onClick={() => void handleOpenDir()}
                                >
                                    <Icon name="folder"/>
                                </button>
                                <button
                                    type="button"
                                    className="settings-btn settings-btn--sm plugin-check-btn"
                                    disabled={checking || !snapshotLoaded || installed.length === 0}
                                    onClick={() => void handleCheckAll()}
                                >
                                    <Icon
                                        name={checking ? 'reload' : 'refresh'}
                                        size={14}
                                        className={checking ? 'spin' : undefined}
                                    />
                                    <span>{checking ? '检查中…' : '检查更新'}</span>
                                </button>
                            </div>
                        </aside>

                        <section className="plugin-pane plugin-pane--detail">
                            {!snapshotLoaded ? (
                                <PluginDetailSkeleton withTabs/>
                            ) : selectedPlugin ? (
                                <InstalledDetail
                                    key={selectedPlugin.id}
                                    plugin={selectedPlugin}
                                    catalogAuthor={selectedCatalogAuthor}
                                    focus={chainFocus?.pluginId === selectedPlugin.id ? chainFocus : null}
                                    onOpenChain={openPluginChain}
                                />
                            ) : (
                                <div className="plugin-empty plugin-empty--fill">
                                    <Icon name="info-circle" size={28}/>
                                    <span className="plugin-empty-text">还没有安装插件</span>
                                    <p className="plugin-empty-hint">
                                        切换到「发现」挑选并安装插件，安装后可在这里启用、查看说明与调整设置
                                    </p>
                                </div>
                            )}
                        </section>
                    </>
                )}
            </div>
        </div>
    )
}
