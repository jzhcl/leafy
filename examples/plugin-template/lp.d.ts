/**
 * 插件进程注入的 ctx / sdk 签名 —— 仅契约，不写实现。
 */

declare interface PluginLogger {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
    debug(...args: unknown[]): void
}

declare interface PluginStorage {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<void>
    keys(): Promise<string[]>
}

declare interface PluginSdk {
    /** 按插件隔离的本地键值存储，落盘在 ctx.paths.dataDir */
    storage: PluginStorage
}

declare interface PluginProviderOptions {
    /** 越高越优先；缺省 0 */
    priority?: number
    /** 与命令 handler 同形：一个 args 对象 */
    handler: (args: unknown) => unknown
}

declare interface PluginContext {
    pluginId: string
    name: string
    version: string
    /** 插件目录（只读资源） */
    dirPath: string
    paths: {
        pluginDir: string
        /** 插件可写数据目录，storage 落在这里 */
        dataDir: string
    }
    /** 已带 pluginId 的 scoped logger，日志进入按天文件 */
    logger: PluginLogger
    /**
     * 注册命令：命令名必须在 plugin.json 的 contributions.commands 中声明，
     * 重复注册或未声明会抛错，setup 因此失败。
     */
    registerCommand(command: string, handler: (args: unknown) => unknown): void
    /**
     * 注册 provider：目标与命令必须在 contributions.providers 中声明。
     * targetPluginId 对应清单里的 targetPlugin 字段。
     */
    registerProvider(targetPluginId: string, command: string, options: PluginProviderOptions): void
    sdk: PluginSdk
}
