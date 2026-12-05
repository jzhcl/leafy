# leafy 插件模板

复制整个目录到插件根目录（设置里「打开插件文件夹」），改掉 `plugin.json` 的 `id` / `name` 即可。
插件根目录下一级含 `plugin.json` 的目录会被宿主发现。

## 文件

| 文件 | 作用 |
|---|---|
| `plugin.json` | 清单：id / 版本 / `main` 入口 / `contributions` 声明 |
| `index.mjs` | 入口：`setup(ctx)` 里注册命令 / provider，返回可选 `dispose()` |
| `lp.d.ts` | 宿主注入 `ctx` / `sdk` 的签名契约（仅签名，运行期由宿主提供） |

## 命令契约

宿主加载入口后调用一次 `setup(ctx)`；插件通过 `ctx.registerCommand(name, handler)` 注册能力。
注册名必须在 `plugin.json` 的 `contributions.commands` 中声明，未声明或重复注册会让 `setup` 失败。

**handler 统一收一个 `args` 对象**（不是位置参数），provider handler 同形：

| 命令 | args | 返回 |
|---|---|---|
| `search` | `{ keyword, page, pageSize }` | `{ songs: Song[], total, isEnd }`（或 `Song[]`） |
| `searchSuggest` | `{ keyword }` | `{ items: string[] }` |
| `hotSearch` | `{}` | `{ items: string[] }` |
| `getSongLink` | `{ meta, quality }` | URL 字符串或 `{ [quality]: url }` |
| `getSongLyric` | `{ meta }` | `{ lyric, tlyric?, klyric?, rlyric? }`；无歌词返回 `{ success: false }` |

约束：
- `Song` 的 `pluginId` **不要自己填**，渲染端按来源插件回填。
- `search` 的 `isEnd` 可省略，渲染端按「本页条数 < pageSize」推断；不满页的分页插件请显式给 `isEnd`。
- `success: false` 只用于「无结果」，不要拿它传业务错误。

## Provider（增强链）

先在 `plugin.json` 的 `contributions.providers` 声明，再在 `setup` 里注册：

```js
ctx.registerProvider('qq-music', 'getSongLink', {
    priority: 10,
    handler: ({ meta, quality }) => `https://example.invalid/upstream/${meta.id}`,
})
```

清单字段名为 `targetPlugin`，注册参数名为 `targetPluginId`，指同一个东西。
链解析由插件进程按 `priority` 降序尝试，provider 失败或被禁用后回退到原命令。

## ctx 与 sdk

- `ctx` 提供 `pluginId` / `name` / `version`、`paths.pluginDir`（只读资源）、`paths.dataDir`（可写）、
  `logger`（scoped，进按天日志）、`registerCommand` / `registerProvider`。
- `ctx.sdk` 提供 `storage`（按插件隔离的本地键值存储）。
- `lp.d.ts` 只声明实际提供的 SDK 能力。

## 生命周期

- 插件按需激活；`setup(ctx)` 只调一次，注册结果保存在实例里。
- 停用插件 / 宿主关闭时会调用 `dispose()`（若提供），有 5 秒上限；出错只记 WARN，不拦停用。
- `setup` 失败会缓存错误并快速失败；重新启用插件才新建实例。
