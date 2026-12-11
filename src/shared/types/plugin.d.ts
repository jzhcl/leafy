/** 插件运行状态：启用 / 禁用 / 异常（安装后默认启用） */
type PluginState = 'enabled' | 'disabled' | 'error'

/** 可安装的一个插件（__list 的 plugins[]） */
interface PluginCatalogEntry {
    id: string
    name: string
    /** 最新版本（来自插件包 plugin.json；拉取失败时为 null） */
    version: string | null
    description: string
    home_url: string
    /** 图标地址；无图标时为 null */
    icon: string | null
}

/** 已安装的一个插件（__list 的 installed_plugins[]） */
interface PluginInfo {
    id: string
    name: string
    /** 插件标识，界面显示优先用 label || name */
    label?: string
    /** 当前版本 */
    version: string
    description: string
    home_url: string
    /** 图标地址；暂用远端地址，无图标时为 null */
    icon: string | null
    /** 安装目录绝对路径 */
    dirPath: string
    /** 是否随索引刷新自动更新（清单缺省视为开启） */
    autoUpdate: boolean
    /** 插件目录下存在 page.html 时，其绝对路径 */
    pagePath?: string
    state: PluginState
    error?: string
    /** 命令及其开关 */
    commands: { command: string; title: string; enable: boolean }[]
    /** 提供者及其开关 */
    providers: { toPluginId: string; command: string; title: string; enable: boolean }[]
}

/** __list 的返回 */
interface PluginListResult {
    /** 可安装列表（索引缓存，零外网请求） */
    plugins: PluginCatalogEntry[]
    /** 已安装列表 */
    installed_plugins: PluginInfo[]
}
