declare namespace leafy {
    /**
     * playlists 表
     */
    interface Playlist {
        /** 歌单在该程序中的唯一 ID */
        id: string
        /** 歌单来源插件 ID；本地歌单（含内置「我喜欢」）为 `local` */
        pluginId: string
        /**
         * 歌单在该插件中的 ID；本地歌单为空。
         *
         * 只有 `pluginId` 记录「来自哪个插件」是不够的 —— 同步在线歌单时要靠这一列
         * 定位「同一个歌单」，否则插件侧改名/增删歌曲后无法对应回本地这一行。
         */
        pluginPlaylistId?: string
        /** 歌单名称 */
        name: string
        /** 歌单描述 */
        description?: string
        /**
         * 歌单封面：在线地址（http(s)）或本地副本（file://）。
         *
         * 空（空串 / null / 缺省）统一表示「没有封面」，不再区分「从未设置」与
         * 「用户手动移除」—— 歌单是冷门低频操作（量级十几个），不需要 `songs.pic`
         * 那套「未试过 / 确认没有」的状态机；设置项开着时，空封面会在下一次进入
         * 页面时被自动兜底填上（既定行为，保留）。
         */
        pic?: string
        /** 其他元数据（JSON） */
        meta?: Record<string, unknown>
        /** 创建时间，YYYY-MM-DD HH:mm:ss */
        createdAt: string
        /** 最后更新时间，YYYY-MM-DD HH:mm:ss */
        updatedAt: string
    }
}
