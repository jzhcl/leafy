import {
    pluginList,
    pluginContributions,
    setPluginEnabled,
    uninstallPlugin,
    setPluginCommandEnabled,
    setPluginProviderEnabled,
} from '@renderer/lib/plugin'
import { usePluginStore } from '@renderer/store'
import { ok, fail } from '@shared/result'
import { rlog } from '@renderer/lib/log'


/**
 * 拉取插件列表 / contributions 灌入 store（设置页展示用）。
 * 不再拉 commandMap：宿主不持有「谁能干什么」的插件域信息，由插件进程自行路由。
 */
export async function loadPlugins(): Promise<number> {
    const [list, contributions] = await Promise.all([
        pluginList(),
        pluginContributions(),
    ])
    const store = usePluginStore.getState()
    store.setPlugins(list)
    store.setContributions(contributions)
    return list.length
}

/** 启用 / 禁用插件，成功后刷新列表。 */
export async function togglePlugin(pluginId: string, enabled: boolean): Promise<void> {
    await setPluginEnabled(pluginId, enabled)
    await loadPlugins()
}

/** 卸载插件，成功后刷新列表。 */
export async function removePlugin(pluginId: string): Promise<Result<true>> {
    const r = await uninstallPlugin(pluginId)
    if (!r?.success) {
        rlog.error(`[plugin] 卸载插件失败 ${pluginId}：${r?.error ?? '未知原因'}`)
        return fail(r?.error ?? '卸载失败')
    }
    await loadPlugins()
    rlog.info(`[plugin] 已卸载插件 ${pluginId}`)
    return ok(true)
}

/** 启用 / 禁用插件命令，成功后刷新列表。 */
export async function togglePluginCommand(
    pluginId: string,
    command: string,
    enabled: boolean,
): Promise<void> {
    await setPluginCommandEnabled(pluginId, command, enabled)
    await loadPlugins()
}

/** 启用 / 禁用 Provider，成功后刷新列表。 */
export async function togglePluginProvider(
    providerPluginId: string,
    targetPluginId: string,
    command: string,
    enabled: boolean,
): Promise<void> {
    await setPluginProviderEnabled(providerPluginId, targetPluginId, command, enabled)
    await loadPlugins()
}
