/**
 * 插件私有存储的加解密（渲染进程）。
 *
 * 密钥种子由主进程持有（`<app_data>/plugin-storage.key`），与渲染进程 origin 无关，
 * 渲染进程取到种子后 import 成不可导出的 AES-GCM CryptoKey，
 * 只留在内存。插件进程通过 `storage:crypto` 推送收发 base64 密文，密钥不出渲染进程。
 * 数据按 pluginId 作 AAD 绑定，不能跨插件挪用。
 */

import { invoke as tauriInvoke } from '@tauri-apps/api/core'

const KEY_BYTES = 32
const IV_BYTES = 12

export type StorageCryptoErrorCode = 'CIPHERTEXT_INVALID' | 'DECRYPT_FAILED'

/** 带机器可读 code 的加解密失败：插件进程靠 code 区分「该隔离重置」与「瞬时故障」 */
export class StorageCryptoError extends Error {
    code: StorageCryptoErrorCode

    constructor(code: StorageCryptoErrorCode, message: string) {
        super(message)
        this.name = 'StorageCryptoError'
        this.code = code
    }
}

let keyPromise: Promise<CryptoKey> | null = null

function bytesToBase64(bytes: Uint8Array): string {
    let binary = ''
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
    return btoa(binary)
}

function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
    const binary = atob(text)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
}

async function loadKey(): Promise<CryptoKey> {
    const seed = await tauriInvoke<string>('pluginStorage_seed')
    let raw: Uint8Array<ArrayBuffer>
    try {
        raw = base64ToBytes(seed)
    } catch {
        throw new Error('插件存储密钥格式无效')
    }
    if (raw.length !== KEY_BYTES) throw new Error(`插件存储密钥长度无效（${raw.length} 字节）`)
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

function getKey(): Promise<CryptoKey> {
    if (!keyPromise) {
        keyPromise = loadKey().catch((err) => {
            keyPromise = null
            throw err
        })
    }
    return keyPromise
}

const utf8 = new TextEncoder()
const fromUtf8 = new TextDecoder()

/** 加密插件明文；输出 base64(iv | ciphertext+tag) */
export async function encryptForPlugin(pluginId: string, plaintext: string): Promise<string> {
    const key = await getKey()
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
    const cipher = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: utf8.encode(pluginId) },
        key,
        utf8.encode(plaintext),
    ))
    const packed = new Uint8Array(iv.length + cipher.length)
    packed.set(iv)
    packed.set(cipher, iv.length)
    return bytesToBase64(packed)
}

/** 解密插件的 base64 密文；pluginId 不符或数据损坏抛 StorageCryptoError */
export async function decryptForPlugin(pluginId: string, payload: string): Promise<string> {
    const key = await getKey()
    let packed: Uint8Array<ArrayBuffer>
    try {
        packed = base64ToBytes(payload)
    } catch {
        throw new StorageCryptoError('CIPHERTEXT_INVALID', '插件存储密文格式无效')
    }
    if (packed.length <= IV_BYTES) {
        throw new StorageCryptoError('CIPHERTEXT_INVALID', '插件存储密文格式无效')
    }
    const iv = packed.slice(0, IV_BYTES)
    const cipher = packed.slice(IV_BYTES)
    try {
        const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv, additionalData: utf8.encode(pluginId) },
            key,
            cipher,
        )
        return fromUtf8.decode(plain)
    } catch {
        throw new StorageCryptoError('DECRYPT_FAILED', '插件存储解密失败（密钥不匹配或数据损坏）')
    }
}
