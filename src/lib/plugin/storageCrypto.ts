/**
 * 插件私有存储的加解密（渲染进程）。
 *
 * 密钥是 IndexedDB 里不可导出的 AES-GCM CryptoKey；插件进程通过 `storage:crypto`
 * 推送收发 base64 密文，密钥不出渲染进程。数据按 pluginId 作 AAD 绑定，不能跨插件挪用。
 */

const DB_NAME = 'leafy-plugin-storage'
const DB_VERSION = 1
const KEY_STORE = 'keys'
const KEY_ID = 'master-v1'
const IV_BYTES = 12

let keyPromise: Promise<CryptoKey> | null = null

function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = () => {
            const db = req.result
            if (!db.objectStoreNames.contains(KEY_STORE)) db.createObjectStore(KEY_STORE)
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error ?? new Error('无法打开插件存储密钥库'))
    })
}

function idbGet<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
        const req = db.transaction(KEY_STORE, 'readonly').objectStore(KEY_STORE).get(key)
        req.onsuccess = () => resolve(req.result as T | undefined)
        req.onerror = () => reject(req.error ?? new Error('读取插件存储密钥失败'))
    })
}

function idbPut(db: IDBDatabase, key: string, value: CryptoKey): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(KEY_STORE, 'readwrite')
        tx.objectStore(KEY_STORE).put(value, key)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('保存插件存储密钥失败'))
    })
}

async function loadKey(): Promise<CryptoKey> {
    const db = await openDb()
    try {
        const existing = await idbGet<CryptoKey>(db, KEY_ID)
        if (existing) return existing
        const key = await crypto.subtle.generateKey(
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt'],
        )
        await idbPut(db, KEY_ID, key)
        return key
    } finally {
        db.close()
    }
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

function bytesToBase64(bytes: Uint8Array): string {
    let binary = ''
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
    return btoa(binary)
}

function base64ToBytes(text: string): Uint8Array {
    const binary = atob(text)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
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

/** 解密插件的 base64 密文；pluginId 不符或数据损坏会抛错 */
export async function decryptForPlugin(pluginId: string, payload: string): Promise<string> {
    const key = await getKey()
    let packed: Uint8Array
    try {
        packed = base64ToBytes(payload)
    } catch {
        throw new Error('插件存储密文格式无效')
    }
    if (packed.length <= IV_BYTES) throw new Error('插件存储密文格式无效')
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
        throw new Error('插件存储解密失败（密钥不匹配或数据损坏）')
    }
}
