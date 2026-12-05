# leafy 插件模板

复制整个目录到插件根目录（设置里「打开插件文件夹」），改掉 `plugin.json` 的 `id` / `name` 即可。
插件根目录下一级含 `plugin.json` 的目录会被宿主发现。

## 文件

| 文件 | 作用 |
|---|---|
| `plugin.json` | 清单：id / 版本 / `main` 入口 / `contributions.commands` 声明 |
| `index.mjs` | 入口：具名导出命令函数 + 可选 `activate(sdk)` |
| `lp.d.ts` | 宿主注入 SDK 的签名契约（仅签名与约束） |

## 命令契约

`contributions.commands[].command` 必须有 `index.mjs` 的同名具名导出。宿主按清单声明调用；
缺失的命令直接报错，不静默返回空。

| 命令 | 入参 | 返回 |
|---|---|---|
| `search` | `(query, { page, pageSize })` | `{ songs: Song[], total, isEnd }`（或 `Song[]`） |
| `searchSuggest` | `(keyword)` | `{ items: string[] }` |
| `hotSearch` | `()` | `{ items: string[] }` |
| `getSongLink` | `(meta, { quality })` | URL 字符串或 `{ [quality]: url }` |
| `getSongLyric` | `(meta)` | `{ lyric, tlyric?, klyric?, rlyric? }`；无歌词返回 `{ success: false }` |

约束：
- `Song` 的 `pluginId` **不要自己填**，渲染端按来源插件回填；漏填会导致落库 `plugin_id` 为 NULL。
- `search` 的 `isEnd` 可省略，渲染端按「本页条数 < pageSize」推断；服务端不满页的分页插件请显式给 `isEnd`，否则会被误判到底。
- `success: false` 是渲染端兼容字段，只用于表示「无结果」，不要拿它传业务错误。

## 宿主能力边界

- 宿主只调用 `contributions.commands` 声明的命令，未声明的导出不会被调用。
- 加载入口后调一次 `activate(sdk)`；SDK 方法可能不可用，插件侧用可选链调用。
- `contributions.views` 为空时，视图类 SDK 不可用。

## 设计语义

- **契约命令**：宿主拥有流程，插件提供片段；命令由清单声明，宿主按名调用。
- **一次性注入上下文**：`activate(sdk)` 在加载时调一次，后续命令从闭包持有 SDK。
- **无中心化 SDK 包**：`lp` 由宿主注入，插件不 import 任何 leafy 模块；`lp.d.ts`
  只做类型提示，运行期由宿主提供。
