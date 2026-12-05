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

/** 音乐源协议类型（`LP.Plugin` 命名空间：插件 ↔ 渲染端之间的数据形状，与宿主存储无关） */
declare namespace LP {
    namespace Plugin {
        interface Song {
            /** 歌曲在插件中的原始 ID */
            id: string
            /** 歌曲名称 */
            name: string
            album: {
                id?: string
                name: string
                [property: string]: unknown
            }
            singer: {
                id?: string
                name: string
                [property: string]: unknown
            }[]
            /** 歌曲时长，单位秒 */
            duration: number
            /** 歌曲图片 URL */
            pic?: string
            /** 歌曲可用的音质信息 */
            supportQualities: {
                type: Quality
                size?: string | number
                [property: string]: unknown
            }[]
            /** 来源插件标识 */
            pluginId: string
            [property: string]: unknown
        }

        interface SongLyric {
            /** lrc 格式歌词文本 */
            lyric: string
            /** 翻译歌词文本 */
            tlyric?: string
            /** 卡拉ok逐字歌词 */
            klyric?: {
                start: number
                duration: number
                words: {
                    start: number
                    duration: number
                    word: string
                }[]
            }[]
            /** 罗马拼音歌词文本 */
            rlyric?: string | {
                start: number
                duration: number
                words: {
                    start: number
                    duration: number
                    word: string
                }[]
            }[]
        }

        interface Playlist {
            /** 歌单名称 */
            name: string
            /** 歌单描述 */
            description?: string
            /** 歌单图片 URL */
            pic?: string
            /** 来源插件标识 */
            pluginId: string
            [property: string]: unknown
        }

        /**
         * 宿主歌单（`lp.playlist.getAll()` 的返回项），内置「我喜欢」。
         * `pic` 收敛成可直接渲染的 URL。
         */
        interface PlaylistInfo {
            /** 歌单 ID，可直接用于 addSong / removeSong；内置「我喜欢」固定为 `liked` */
            id: string
            /** 来源插件标识；内置「我喜欢」为 `local` */
            pluginId: string
            /** 歌单名称 */
            name: string
            /** 歌单描述 */
            description?: string
            /** 封面 URL，可直接用作 img src；无封面时缺省 */
            pic?: string
            /** 其他元数据（宿主或插件自定义） */
            meta?: Record<string, unknown>
            /** 创建时间，YYYY-MM-DD HH:mm:ss；内置「我喜欢」由宿主写死，无此字段 */
            createdAt?: string
            /** 最后更新时间，YYYY-MM-DD HH:mm:ss；内置「我喜欢」由宿主写死，无此字段 */
            updatedAt?: string
        }
    }
}
