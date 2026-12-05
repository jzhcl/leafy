/** 插件生命周期状态 */
type PluginState = 'installed' | 'active' | 'inactive' | 'error'

/** 插件激活时机 */
type PluginActivationEvent = '*' | 'onStartup' | `onCommand:${string}` | `onEvent:${string}`

interface PluginCommandContribution {
    command: string
    title: string
}

interface PluginMenuContribution {
    command: string
    location: string
    /**
     * 显示条件表达式（Context Key 机制），如 "menu.selectionCount == 1"。
     */
    when?: string
    /** SVG 图标文件相对路径（相对于插件目录），如 "icons/star.svg" */
    icon?: string
}


interface PluginProviderContribution {
    /** 目标插件 ID */
    targetPlugin: string
    /** 目标命令名 */
    command: string
    /** 人类可读标题（用于设置页显示） */
    title?: string
}

/** 插件命令与 Provider 的启停配置 */
interface PluginConfig {
    /** 被禁用的命令列表 */
    disabledCommands?: string[]
    /** 被禁用的 Provider 列表，格式: "targetPluginId:command" */
    disabledProviders?: string[]
}

/** plugin.json 的完整结构 */
interface PluginManifest {
    id: string
    name: string
    /** 插件标识 */
    label?: string
    /**
     * 插件图标文件相对路径（相对于插件目录），如 "icon.png" / "icons/logo.svg"。
     * 支持 svg / png / jpg 等浏览器可解码的格式；缺省则界面只显示插件名。
     */
    icon?: string
    version: string
    description?: string
    author?: string
    homePage?: string
    updateTime?: string
    main: string
    activationEvents: PluginActivationEvent[]
    contributions?: {
        commands?: PluginCommandContribution[]
        providers?: PluginProviderContribution[]
        menus?: PluginMenuContribution[]
    }
}

/** 运行时插件信息 = manifest + 持久化状态，由插件进程 __list 返回给渲染端 */
interface PluginInfo {
    id: string
    name: string
    label?: string
    /** 图标文件相对路径（manifest 原样透传，渲染端不消费；渲染用 iconUrl） */
    icon?: string
    /** 运行时注入：icon 经插件目录解析后的绝对 file:// URL；无 icon 或解析失败时缺省 */
    iconUrl?: string
    version: string
    description?: string
    author?: string
    homePage?: string
    updateTime?: string
    enabled: boolean
    state: PluginState
    error?: string
    dirPath: string
    installedAt?: string
    updatedAt?: string
    /** 该插件声明的命令列表 */
    commands: PluginCommandContribution[]
    /** 该插件声明的 Provider 列表 */
    providers: PluginProviderContribution[]
    /** 插件目录下存在 page.html 时，其绝对路径；渲染端转 asset:// 加载 */
    pagePath?: string
    /** 命令与 Provider 启停配置 */
    config: PluginConfig
}
