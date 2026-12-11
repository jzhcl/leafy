import { pinyin } from 'pinyin-pro'
import { formatSize } from '@shared/format'

/**
 * 歌曲字段派生（纯函数，无 IO）。
 *
 * 同构化之后，插件返回的字段名与 `leafy.Song` 完全一致，**不再需要字段映射**；
 * 这里只剩「宿主补全」两件事：拼音（插件可缺省）与音质展示串（由 meta.qualityInfo 派生）。
 * 因此这里仍是唯一依赖 `pinyin-pro` 的地方。
 */

/** 拼音（不带声调）；空值返回空串 —— Song 的拼音字段是必填 */
export function py(text?: string): string {
    return text ? pinyin(text, { toneType: 'none' }) : ''
}

/** 本地歌名字段 + 拼音 */
export function buildLocalSongFields(fields: {
    name: string
    singer?: string
    album?: string
}): Pick<leafy.Song, 'name' | 'namePinyin' | 'singer' | 'singerPinyin' | 'album' | 'albumPinyin'> {
    return {
        name: fields.name,
        namePinyin: py(fields.name),
        singer: fields.singer ?? '',
        singerPinyin: py(fields.singer),
        album: fields.album ?? '',
        albumPinyin: py(fields.album),
    }
}

/**
 * 音质数值事实 → 展示档位。
 *
 * `Song.supportQualities` 的唯一生产者：入库与搜索页都走这里，
 * 避免 `size` 与 `meta.qualityInfo.bytes` 各算一遍产生不一致。
 * 没有 qualityInfo（插件没给 / 本地解析失败）→ 空数组，不占位。
 */
export function deriveSupportQualities(
    info?: QualityInfo[],
): leafy.Song['supportQualities'] {
    return (info ?? []).map((q) => ({ type: q.type, size: formatSize(q.bytes) }))
}

/**
 * 入库时的封面地址。
 *
 * 插件歌存 CDN 地址，本地歌没有地址 → `undefined`，
 * 交给封面管道从文件里抽图（三态说明见 `coverPipeline.ts` 顶部）。
 */
export function pendingPic(picUrl?: string): leafy.Song['pic'] {
    return picUrl || undefined
}

/** 是否需要更新封面地址：新地址非空且与库里不同。本地歌不带地址，不会被这条覆盖掉已抽出的图 */
export function shouldRefreshPic(picUrl: string | undefined, current?: leafy.Song['pic']): boolean {
    return !!picUrl && picUrl !== current
}
