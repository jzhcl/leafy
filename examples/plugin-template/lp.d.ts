/**
 * leafy 宿主注入给插件的 SDK —— 契约草案，宿主侧尚未实现。
 *
 * 这里只声明签名与约束，不写实现；action 名对应渲染端已写好的 handler
 * （src/features/plugin/pluginIpc.ts 的 handleSdkInvoke）。
 * 宿主实现时应保证：所有方法返回 Promise，失败走 reject，不吞错。
 */
declare interface LeafyPluginSdk {
    /** 宿主侧已实现：把日志打到渲染端 devtools 与按天日志 */
    log(level: 'log' | 'info' | 'warn' | 'error' | 'debug', ...args: string[]): Promise<void>
    /** 宿主侧已实现：弹一条 UI 消息 */
    message(type: 'info' | 'success' | 'warn' | 'error', text: string): Promise<void>

    ui: {
        /**
         * 打开插件声明的视图。viewId 必须在 manifest.contributions.views 里存在，
         * 否则返回 rejected（宿主侧已实现）。
         */
        showView(viewId: string, options?: PluginShowViewOptions): Promise<ShowViewResult>
        closeView(viewId: string): Promise<CloseViewResult>
        /** 向视图单向推送；payload 需可结构化克隆 */
        send(viewId: string, action: string, payload?: unknown): Promise<void>
        /** 向视图请求数据；视图未挂载时立即 reject，不会干等超时 */
        request(viewId: string, action: string, payload?: unknown): Promise<unknown>
    }

    song: {
        /** 入参形状见 LP.Plugin.Song；pluginId 由宿主按来源注入 */
        create(song: LP.Plugin.Song): Promise<{ id: string }>
        update(id: string, patch: Partial<LP.Plugin.Song>): Promise<true>
        delete(id: string): Promise<void>
    }

    lyric: {
        update(songId: string, lyric: Partial<LP.SongLyric>): Promise<true>
    }

    playlist: {
        create(playlist: LP.Plugin.Playlist): Promise<{ id: string }>
        delete(id: string): Promise<true>
        /** 含内置「我喜欢」（id = 'liked'） */
        getAll(): Promise<LP.Plugin.PlaylistInfo[]>
        addSong(playlistId: string, songId: string): Promise<true>
        removeSong(playlistId: string, songId: string): Promise<true>
    }
}
