import { create } from 'zustand'
import { pluginClient } from '@renderer/lib/plugin-client'

/**
 * 插件展示信息的共享缓存（内存态，不持久化、不参与业务链路）。
 *
 * 两份数据来源泾渭分明：
 *  - catalog：进入插件设置页时发 __list（config.cache=21600 秒）拉取可安装列表；
 *  - installed / capabilities / rev / runtimeKind / nodeVersion / checked：由插件进程主动推送
 *    host:snapshot（全量）与 host:updateCheck，渲染端不自行刷新。
 *
 * 详情展示字段与命令编排链不在快照里，进入详情 / 设置时经 __pluginDetail 按需读取。
 * 清单变更（安装/更新/卸载/各种开关）后由插件进程推全量，故这里没有任何 refresh-after-mutation。
 */

/** __list 请求携带的内存缓存时长：6 小时 */
const CATALOG_CACHE_SECONDS = 21600

/** 一次全量检查里单个插件的结论 */
export interface CheckRecord {
    /** 检查时的本地版本；插件之后更新过这条结论就作废 */
    local: string
    latest: string | null
    hasUpdate: boolean
    /** 检查失败原因；成功时不带 */
    error?: string
}

/** 某插件当前的更新结论 */
export type CheckState =
    | { kind: 'unknown' }
    | { kind: 'failed'; reason: string }
    | { kind: 'latest' }
    | { kind: 'update'; latest: string }

/** 检查更新快照（含自动更新记录，仅推送时才有） */
export interface CheckSnapshot {
    at: string
    results: Record<string, CheckRecord>
    autoUpdates: leafy.Plugin.AutoUpdateRecord[]
}

interface PluginStoreState {
    /** 可安装列表（__list 返回） */
    catalog: leafy.Plugin.CatalogEntry[]
    /** 已安装插件摘要（host:snapshot 推送） */
    installed: leafy.Plugin.Info[]
    /** 当前可服务能力索引（host:snapshot 推送，供同步能力判定） */
    capabilities: leafy.Plugin.CapabilityInfo[]
    /** 快照版本（host:snapshot 推送）：每次变更递增，作缓存失效与详情重取的票据 */
    rev: number
    /** node 来源：system = 全局 Node，bundled = 内置 Node */
    runtimeKind: leafy.Plugin.HostSnapshot['runtimeKind']
    /** 插件进程实际运行的 Node 版本 */
    nodeVersion: string
    /** 是否已经拉过至少一次 catalog（失败也算，用于区分「加载中」与「索引不可用」） */
    loaded: boolean
    /** 是否已收到过至少一次 host:snapshot（用于区分「已安装列表加载中」与「确实为空」） */
    snapshotLoaded: boolean
    /** 最近一次检查更新结论 */
    checked: CheckSnapshot | null
    /** 打开的插件自定义页 id；null = 关闭 */
    pagePluginId: string | null
    /** 每次进入插件设置页都发一次 __list；插件进程侧按 config.cache 决定要不要访问外网 */
    refresh: () => Promise<void>
    /** 应用 host:snapshot 全量推送 */
    applySnapshot: (snapshot: leafy.Plugin.HostSnapshot) => void
    /** 应用 host:updateCheck 推送 / __checkUpdate 主动返回 */
    applyUpdateCheck: (result: leafy.Plugin.UpdateCheckResult) => void
    openPage: (id: string) => void
    closePage: () => void
    /** 用户主动检查所有已安装插件的远端版本 */
    checkUpdate: () => Promise<leafy.Plugin.UpdateCheckResult>
}

let inflight: Promise<void> | null = null

export const usePluginStore = create<PluginStoreState>((set, get) => ({
    catalog: [],
    installed: [],
    capabilities: [],
    rev: 0,
    runtimeKind: 'unknown',
    nodeVersion: '',
    loaded: false,
    snapshotLoaded: false,
    checked: null,
    pagePluginId: null,

    refresh: async () => {
        if (inflight) return inflight
        inflight = (async () => {
            try {
                const list = await pluginClient.request<leafy.Plugin.CatalogEntry[]>(
                    '__list', undefined, { cache: CATALOG_CACHE_SECONDS },
                )
                set({ catalog: Array.isArray(list) ? list : [], loaded: true })
            } catch {
                // 失败也标记已拉取：页面据此显示「索引不可用」而不是一直转圈
                set({ loaded: true })
            } finally {
                inflight = null
            }
        })()
        return inflight
    },

    applySnapshot: (snapshot) => set({
        installed: snapshot.installed ?? [],
        capabilities: snapshot.capabilities ?? [],
        rev: snapshot.rev ?? 0,
        runtimeKind: snapshot.runtimeKind ?? 'unknown',
        nodeVersion: snapshot.nodeVersion ?? '',
        snapshotLoaded: true,
    }),

    applyUpdateCheck: (result) => {
        const results: Record<string, CheckRecord> = {}
        for (const item of result.results ?? []) {
            results[item.id] = {
                local: item.local,
                latest: item.latest,
                hasUpdate: item.hasUpdate,
                ...(item.error ? { error: item.error } : {}),
            }
        }
        set({ checked: { at: result.checkedAt, results, autoUpdates: result.autoUpdates ?? [] } })
    },

    openPage: (id) => {
        set({ pagePluginId: id })
        // 告知插件进程「我的视图打开了」；通知失败不影响本地开关状态。
        void pluginClient.request('__viewOpened', { pluginId: id }).catch(() => {})
    },
    closePage: () => {
        const closingId = get().pagePluginId
        set({ pagePluginId: null })
        if (closingId) void pluginClient.request('__viewClosed', { pluginId: closingId }).catch(() => {})
    },

    checkUpdate: async () => {
        const r = await pluginClient.request<leafy.Plugin.UpdateCheckResult>('__checkUpdate')
        usePluginStore.getState().applyUpdateCheck(r)
        return r
    },
}))

pluginClient.handle('host:snapshot', (params) => {
    usePluginStore.getState().applySnapshot(params as leafy.Plugin.HostSnapshot)
    return true
})
pluginClient.handle('host:updateCheck', (params) => {
    usePluginStore.getState().applyUpdateCheck(params as leafy.Plugin.UpdateCheckResult)
    return true
})

/** ctx.view.isVisible：实时回答「当前打开的插件视图是不是该插件」 */
pluginClient.handle('ctx:view:isVisible', (params) => {
    const { pluginId } = (params ?? {}) as { pluginId?: string }
    return usePluginStore.getState().pagePluginId === pluginId
})

/** 某插件的更新结论 */
export function checkStateOf(
    checked: PluginStoreState['checked'],
    plugin: leafy.Plugin.Info,
): CheckState {
    const record = checked?.results[plugin.id]
    if (!record || record.local !== plugin.version) return { kind: 'unknown' }
    if (record.error) return { kind: 'failed', reason: record.error }
    if (record.hasUpdate && record.latest) return { kind: 'update', latest: record.latest }
    return { kind: 'latest' }
}
