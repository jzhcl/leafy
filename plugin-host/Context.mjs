import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'

const LEVELS = new Set(['INFO', 'WARN', 'ERROR', 'DEBUG'])

function oneLine(value) {
    if (typeof value === 'string') return value.replace(/\r?\n/g, '\\n')
    if (value instanceof Error) {
        const stack = value.stack ? ` | ${value.stack.replace(/\r?\n/g, '\\n')}` : ''
        return `${value.message}${stack}`
    }
    try {
        return JSON.stringify(value).replace(/\r?\n/g, '\\n')
    } catch {
        return String(value).replace(/\r?\n/g, '\\n')
    }
}

/**
 * 统一日志出口：一行一条 `[LEVEL] [scope] message`。
 * Rust 只解析第一个方括号作为级别，scope 留在消息里，按天日志可追溯插件来源。
 */
export class Logger {
    constructor(scope = '', sink = (line) => console.error(line)) {
        this.scope = scope
        this.sink = sink
    }

    child(scope) {
        return new Logger(scope, this.sink)
    }

    write(level, ...args) {
        const tag = LEVELS.has(level) ? level : 'INFO'
        // 根作用域留空：来源标签由 Rust 补。
        const scope = this.scope ? `[${this.scope}] ` : ''
        this.sink(`[${tag}] ${scope}${args.map(oneLine).join(' ')}`)
    }

    info(...args) { this.write('INFO', ...args) }
    warn(...args) { this.write('WARN', ...args) }
    error(...args) { this.write('ERROR', ...args) }
    debug(...args) { this.write('DEBUG', ...args) }
}

/** 插件私有 storage：按 dataDir 落盘的本地键值文件。 */
function createStorage(dir) {
    const file = join(dir, 'storage.json')
    let cache
    let queue = Promise.resolve()

    async function read() {
        if (cache) return cache
        try {
            cache = JSON.parse(await readFile(file, 'utf8'))
            if (!cache || typeof cache !== 'object' || Array.isArray(cache)) cache = {}
        } catch {
            cache = {}
        }
        return cache
    }

    async function commit() {
        const run = async () => {
            await mkdir(dir, { recursive: true })
            const tmp = `${file}.${process.pid}.tmp`
            await writeFile(tmp, JSON.stringify(cache, null, 2) + '\n', 'utf8')
            await rename(tmp, file)
        }
        const next = queue.then(run, run)
        queue = next.catch(() => {})
        return next
    }

    return {
        get: async (key) => (await read())[key],
        set: async (key, value) => {
            (await read())[key] = value
            await commit()
        },
        delete: async (key) => {
            delete (await read())[key]
            await commit()
        },
        keys: async () => Object.keys(await read()),
    }
}

/**
 * 每个插件实例一份 ctx：身份 + 路径 + scoped logger + 注册能力 + sdk。
 * 注册函数由 PluginInstance 提供，写入该实例自己的命令表 / provider 表。
 */
export function createContext({ descriptor, dataDir, logger, registerCommand, registerProvider }) {
    const paths = {
        pluginDir: descriptor.dirPath,
        dataDir: join(dataDir, descriptor.id),
    }
    return Object.freeze({
        pluginId: descriptor.id,
        name: descriptor.name,
        version: descriptor.version,
        dirPath: descriptor.dirPath,
        paths,
        logger: logger.child(descriptor.id),
        registerCommand,
        registerProvider,
        sdk: Object.freeze({ storage: createStorage(paths.dataDir) }),
    })
}
