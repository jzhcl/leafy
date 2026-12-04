# leafy 插件模板

复制整个目录到插件根目录（设置里「打开插件文件夹」），改掉 `plugin.json` 的 `id` / `name` 即可。
插件根目录下一级含 `plugin.json` 的目录会被宿主发现。

## 文件

| 文件 | 作用 |
|---|---|
| `plugin.json` | 清单：id / 版本 / `main` 入口 / `contributions.commands` 声明 |
| `index.mjs` | 入口：具名导出命令函数 + 可选 `activate(sdk)` |
| `lp.d.ts` | 宿主注入 SDK 的契约草案（仅签名，宿主侧尚未实现） |

## 命令契约（已锁定，渲染端正在消费）

`contributions.commands[].command` 必须有 `index.mjs` 的同名具名导出（多出的导出无所谓，
宿主只按 `commandMap` 找命令）。宿主按 `commands[action]` 调用；缺失的命令直接报错，不静默返回空。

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

## 当前宿主实现状态（重要）

插件进程 `plugin-host/host.mjs` **目前只做发现**：读 `plugin.json` 拼 `PluginInfo`、
聚合 `contributions` 和 `commandMap`。它**还不会**：

1. `import` 插件的 `main` 并执行命令（`plugin:invoke` 为空壳）；
2. 注入 `lp` SDK（渲染端 handler 已写好，但缺插件进程 → 主进程 → 渲染端的 RPC 桥）；
3. 提供 `views` 的 `entryUrl`（`contributions()` 当前恒返 `views: []`）。

所以本模板是**契约的参考实现**：结构、字段、返回值都按渲染端真实消费点写好，
等宿主补上加载层即可运行，不需要改插件侧代码。

## 设计语义

- **契约命令**（宿主指定调用）而非自由注册的 service：leafy 的 `search` / `hotSearch` 都是
  宿主拥有流程、插件提供片段，与 magpie 的 `search` hook 同构。
- **一次性注入上下文**：`activate(sdk)` 在加载时调一次，后续命令从闭包持有 SDK；
  每次调用只传业务参数，不重复传上下文（同 magpie，区别于 deepseek 的胖 ctx）。
- **无中心化 SDK 包**：`lp` 由宿主注入，插件不 import 任何 leafy 模块；`lp.d.ts`
  只做类型提示，运行期由宿主提供。
