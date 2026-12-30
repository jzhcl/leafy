import { usePluginStore } from '@renderer/store/pluginStore'
import { pluginSupportsComment } from './commentService'

export interface CommentCapability {
    /** 当前可用 getSongComments（自身或增强）：决定入口按钮与面板是否存在 */
    panel: boolean
    /** 当前可用 getSongCommentCount：决定是否请求并显示评论数 */
    count: boolean
    /** 当前可用 getSongHotComments：决定是否出现「精彩评论」页签并预取首页 */
    hot: boolean
    /** 当前可用 getSongRecentHotComments：决定是否出现「近期热评」页签并预取首页 */
    recentHot: boolean
}

/**
 * 当前歌曲所属插件具备哪些评论能力（订阅插件清单与有效链，随 host:snapshot 推送变化）。
 *
 * installed / chains 初始为空、由插件进程推送填充，所以必须从 store 订阅而不是加载模块时读一次；
 * 有效能力以宿主算好的链快照为准（含他人增强、排除被禁用目标）。
 */
export function useCommentCapability(pluginId: string | undefined): CommentCapability {
    const panel = usePluginStore((s) => pluginSupportsComment(s.chains, pluginId, 'getSongComments'))
    const count = usePluginStore((s) => pluginSupportsComment(s.chains, pluginId, 'getSongCommentCount'))
    const hot = usePluginStore((s) => pluginSupportsComment(s.chains, pluginId, 'getSongHotComments'))
    const recentHot = usePluginStore((s) =>
        pluginSupportsComment(s.chains, pluginId, 'getSongRecentHotComments'),
    )
    return { panel, count, hot, recentHot }
}
