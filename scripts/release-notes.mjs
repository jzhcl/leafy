#!/usr/bin/env node
/**
 * 从 CHANGELOG.md 提取指定版本的说明段落，供发版工作流写入 Release 正文与 latest.json notes。
 * 用法：node scripts/release-notes.mjs <version>
 * 找不到该版本或内容为空时以退出码 1 结束（发版前必须在 CHANGELOG 里补好当前版本）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const version = String(process.argv[2] ?? '').trim()
if (!version) {
    console.error('用法：node scripts/release-notes.mjs <version>')
    process.exit(1)
}

const file = resolve(process.cwd(), 'CHANGELOG.md')
let text
try {
    text = readFileSync(file, 'utf8')
} catch (err) {
    console.error(`读取 ${file} 失败：${err.message}`)
    process.exit(1)
}

const lines = text.split(/\r?\n/)
let start = -1
let end = lines.length
for (let i = 0; i < lines.length; i++) {
    const heading = /^##\s+(.+)$/.exec(lines[i])
    if (!heading) continue
    if (start >= 0) {
        end = i
        break
    }
    const ver = /\d+(?:\.\d+)*/.exec(heading[1])?.[0]
    if (ver === version) start = i + 1
}

if (start < 0) {
    console.error(`CHANGELOG.md 中没有 ${version} 的条目`)
    process.exit(1)
}

const notes = lines.slice(start, end).join('\n').trim()
if (!notes) {
    console.error(`CHANGELOG.md 中 ${version} 的条目为空`)
    process.exit(1)
}

process.stdout.write(`${notes}\n`)
