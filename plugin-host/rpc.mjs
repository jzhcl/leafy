import { createServer } from 'node:http'
import { PluginError, ErrorCode, asPluginError } from './errors.mjs'

const MAX_BODY = 8 * 1024 * 1024

/** 本地 HTTP RPC 传输层：只认信封，不碰任何业务语义。 */
export function createRpcServer({ token, logger, dispatch }) {
    const server = createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Access-Control-Allow-Headers', 'content-type, x-leafy-token')
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')

        if (req.method === 'OPTIONS') {
            res.writeHead(204).end()
            return
        }
        if (req.method !== 'POST' || !req.url?.startsWith('/rpc')) {
            res.writeHead(404, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { code: ErrorCode.UnknownMethod, message: '只支持 POST /rpc' } }))
            return
        }
        if (token && req.headers['x-leafy-token'] !== token) {
            logger.warn('拒绝请求：token 不匹配')
            res.writeHead(401, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { code: ErrorCode.Token, message: 'token 不匹配' } }))
            return
        }

        const started = Date.now()
        const chunks = []
        let size = 0
        req.on('data', (chunk) => {
            size += chunk.length
            if (size > MAX_BODY) {
                req.destroy(new Error('payload too large'))
                return
            }
            chunks.push(chunk)
        })
        req.on('error', (err) => logger.warn('RPC 请求流异常', err))
        req.on('end', async () => {
            let msg
            try {
                msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            } catch (err) {
                const e = asPluginError(err, ErrorCode.Parse)
                logger.warn('RPC 请求解析失败', e)
                res.writeHead(400, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ id: null, error: e.toJSON() }))
                return
            }

            const { id = null, method, params, config } = msg ?? {}
            const label = String(method ?? '').slice(0, 120)
            // 业务响应由 api.js 构造，本层透传；传输层意外才用 error 字段，
            // Rust 管家据此判定是否重连。
            try {
                const response = await dispatch(method, params, config)
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ id, result: response }))
            } catch (err) {
                const e = asPluginError(err)
                logger.error(`RPC ${label} ${Date.now() - started}ms 传输失败`, e)
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ id, error: e.toJSON() }))
            }
        })
    })

    return {
        async listen(port) {
            await new Promise((resolve, reject) => {
                const onError = (err) => reject(err)
                server.once('error', onError)
                server.listen(port, '127.0.0.1', () => {
                    server.off('error', onError)
                    resolve()
                })
            })
            return server.address().port
        },
        async close() {
            await new Promise((resolve) => server.close(resolve))
        },
        onError(handler) {
            server.on('error', handler)
        },
    }
}
