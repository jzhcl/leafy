import { usePluginStore } from '@renderer/store/pluginStore'
import { pluginSupportsComment } from './commentService'

export interface CommentCapability {
    /** 声明并启用了 getSongComments：决定入口按钮与面板是否存在 */
    panel: boolean
    /** 声明并启用了 getSongCommentCount：决定是否请求并显示评论数 */
    count: boolean
    /** 声明并启用了 getSongHotComments：决定是否出现「精彩评论」页签并预取首页 */
    hot: boolean
    /** 声明并启用了 getSongRecentHotComments：决定是否出现「近期热评」页签并预取首页 */
    recentHot: boolean
}

/**
 * 当前歌曲所属插件具备哪些评论能力（订阅插件清单，随 host:snapshot 推送变化）。
 *
 * installed 初始为空、由插件进程推送填充，所以必须从 store 订阅而不是加载模块时读一次；
 * 页签可用性直接映射到插件声明的命令（平台没有的分类不声明对应命令即可）。
 */
export function useCommentCapability(pluginId: string | undefined): CommentCapability {
    const panel = usePluginStore((s) => pluginSupportsComment(s.installed, pluginId, 'getSongComments'))
    const count = usePluginStore((s) => pluginSupportsComment(s.installed, pluginId, 'getSongCommentCount'))
    const hot = usePluginStore((s) => pluginSupportsComment(s.installed, pluginId, 'getSongHotComments'))
    const recentHot = usePluginStore((s) =>
        pluginSupportsComment(s.installed, pluginId, 'getSongRecentHotComments'),
    )
    return { panel, count, hot, recentHot }
}
