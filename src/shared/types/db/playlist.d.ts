declare namespace leafy {
    /**
     * playlists 表
     */
    interface Playlist {
        /** 歌单在该程序中的唯一 ID */
        id: string
        /** 歌单来源插件 ID；本地歌单（含内置「我喜欢」）为 `local` */
        pluginId: string
        /** 歌单在该插件中的 ID；本地歌单为空 */
        pluginPlaylistId?: string
        /** 歌单名称 */
        name: string
        /** 歌单描述 */
        description?: string
        /** 歌单封面：在线地址（http(s)）或本地副本（file://） */
        pic?: string
        /** 其他元数据（JSON） */
        meta?: Record<string, unknown>
        /** 创建时间，YYYY-MM-DD HH:mm:ss */
        createdAt: string
        /** 最后更新时间，YYYY-MM-DD HH:mm:ss */
        updatedAt: string
    }
}
