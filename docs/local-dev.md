# 在本地开发环境里调试这个插件

给要改这个大肥鱼的人（或 AI）看。目标只有一个：**改完代码，在真实的 DSH 宿主里看到效果**，而不是只跑单元测试。

本文记的是 2026-12-04 真机验证过的一条路（Windows + 源码 monorepo），以及一路上必须踩准的几个点。

---

## 前提

| 需要 | 说明 |
| --- | --- |
| DSH 源码 | 本地有一份 `deepseek-harness` monorepo（含 `node_modules`）。本文假设在 `E:\workspace\deepseek-harness` |
| 插件源码 | 就是本仓库，本文假设在 `E:\workspace\dsh-fish-river` |
| Node | ≥ 22（插件 `engines.node` 要求） |

插件要求宿主 `>=0.2.0-rc.1 <0.3.0`。仓库里的 `0.2.3-alpha.3` 在范围内，但**不在** `package.json` 的 `dshReleases` 对照表里，所以设置页会显示一句「这个 DSH 版本比插件认识的还新」。那是提示，不是错误，不影响任何功能。

---

## 一、建一个独立的 profile，别动现有那个

现有 `~/.dsh/profiles/desktop` 里装的是别的插件。混进去既有互相影响的可能，也说不清坏了是谁的责任。

DSH 的 CLI 里，**profile 名就是启动入口**：`dsh web` 等价于 `dsh --profile web`。自建的 profile 只要 `dsh.profile.bundles` 里含 `@deepseek-ai/dsh-web-app`，同样会起 web 界面。

```powershell
cd E:\workspace\deepseek-harness
node --import tsx/esm apps/cli/src/bin.ts plugin --profile fish-dev add link:E:/workspace/dsh-fish-river
```

`plugin` 子命令会把参数原样转给 pnpm，profile 目录**首次使用时自动创建**。跑完应该看到：

```
dsh: initialized profile fish-dev at C:\Users\ljl\.dsh\profiles\fish-dev
+ dsh-fish-river <- ../../../../../../E:/workspace/dsh-fish-river
```

### 关键：`link:` 而不是 `file:` 或直接装

`link:` 会在 `~/.dsh/profiles/fish-dev/node_modules/dsh-fish-river` 建一个**指向源码目录的软链**。宿主加载 bundle 时会跟随软链读到 `E:\workspace\dsh-fish-river` 本身（`packages/boot/app-boot/src/profile.ts` 的 `realModuleDirectory`）。

所以：**改插件代码不需要重新 install**，只要重启宿主。这是整条链路里最省事的一点。

验证软链指对了：

```powershell
(Get-Item ~/.dsh/profiles/fish-dev/node_modules/dsh-fish-river).Target
# 期望输出：E:\workspace\dsh-fish-river
```

### 补上 web-app bundle

`plugin init` 生成的 `bundles` 只有 `@deepseek-ai/dsh-base` + 插件自己，**缺 `@deepseek-ai/dsh-web-app`**。少了它就没有 web 界面。手工改 `~/.dsh/profiles/fish-dev/package.json`：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-fish-river"
      ]
    }
  }
}
```

顺序有意义：插件的 `cordis.patch.yml` 是 `insert` 一个 entry，所以它排在最后、在 web-app 之后生效。

**不要用 `--from-default-profile web` 来补**：那个参数会**整个替换 profile 目录（连同 `node_modules` 与你的依赖）**，刚 link 好的插件会被抹掉（`apps/cli/src/profile-boot.ts` 的 `initializeProfileFromDefault`）。

### 确认树合成对了

```powershell
node --import tsx/esm apps/cli/src/bin.ts --profile fish-dev --dump-config | Select-String "dsh-fish-river"
```

应该能看到末尾一段：

```
# == dsh-fish-river
- id: dsh-fish-river
  name: dsh-fish-river
```

看不到就是 bundles 没写对，别急着起服务。

---

## 二、源码仓库必须先 build

这一步最容易漏，而且报错信息指向的地方（`lib/client.js` 不存在）看着像插件的问题，其实是宿主没构建。

未构建的仓库起服务会报：

```
Error: client-modules: client bundle not found; run `pnpm run build` before launch:
  package: @deepseek-ai/dsh-client-ui-trajectory
  path: ...\packages\client\ui-trajectory\lib\client.js
```

构建（在 `deepseek-harness` 里）：

```powershell
node --import tsx/esm scripts/build.ts
```

这是 monorepo 全量构建（452 个 workspace 项目、10 个 gate 并行），**第一次要十几分钟到半小时**。之后增量快很多。

判断构建好了没有，看客户端产物是否出现：

```powershell
(Get-ChildItem E:\workspace\deepseek-harness\packages\client -Recurse -Filter client.js |
  Where-Object { $_.DirectoryName -like '*\lib' }).Count
```

数字明显大于 0 就是好了（之前是 0）。

---

## 三、起服务

```powershell
cd E:\workspace\deepseek-harness
$env:DSH_FISH_HOME = 'E:\workspace\fish-dev-data'   # 可选：隔离她的数据
node --import tsx/esm apps/cli/src/bin.ts --profile fish-dev --port 4321 --no-open
```

两个细节：

- **不要写 `--profile fish-dev web`**。web 是「profile 名叫 web」，不是子命令；多写一个 `web` 会报 `too many arguments`。
- `--port 0` 让系统挑空闲端口；`--no-open` 不自动开浏览器。

### 数据目录与 profile 无关

插件的 `rootDir()` 依次看：`DSH_FISH_HOME` → `~/.dsh-fish-river-location.json` 里的迁移指针 → `~/.dsh-fish-river`。

设了 `DSH_FISH_HOME` 就是**一整套独立的她**（事件流、日记、配置全分开）。不设则复用你现在养的那条鱼。

**调试期间别同时开桌面版**：两边都指向同一个数据目录，插件有单实例租约（`lib/house/tenant.js`），后起的会认领失败、只读不写。要么关掉桌面版，要么给 dev 环境单独设 `DSH_FISH_HOME`。

---

## 四、确认插件真的挂上了

按这个顺序查，任一处能确认即可，但**第一处最能说明问题**：

1. **插件自己的日志**（最可靠）
   ```
   <DSH_FISH_HOME 或 ~>/.dsh-fish-river/logs/dsh-fish-river.log
   ```
   出现 `===== 启动 0.1.161 · v22.x.x · win32` 就说明 `apply()` 真的跑了。这行是插件自己写的（`lib/core/log.js` 的 `logBoot`），没跑起来就不会有。

2. **Web UI**：`http://localhost:4321` → 设置 → 侧栏有「大肥鱼」→ 进去看到 12 个页签。

3. **API**：`http://localhost:4321/dsh-fish-river/status` 返回 JSON。

### 插件完全没出现时

先怀疑 `inject`。`lib/index.js` 顶部：

```js
export const inject = ['sessionController', 'tools', 'webServer', 'connection']
```

这四者缺任何一个，插件会在 **import 阶段被静默跳过**——没有日志、没有报错、boot 都没进。web profile 四个都齐；如果你试 `headless`，会缺 `webServer`，那时插件就是不加载，属于预期。

---

## 五、调试循环

| 改了什么 | 怎么生效 |
| --- | --- |
| `lib/**/*.js`（宿主侧） | 重启 node 进程 |
| `lib/client.js`、`lib/ui/section.css`（浏览器侧） | 刷新页面；`client.js` 被缓存时 Ctrl+F5 |
| `cordis.patch.yml`（插件根） | 重启 |
| 只想验逻辑 | 插件目录 `node --test`，**不需要宿主** |

`lib/client.js` 由观测台的 `/dsh-fish-river/section.css` 与模块加载器提供，改完刷新即可，不用重启——这是调界面最方便的一点。

---

## 六、这个仓库自带的排查工具

```powershell
node tools/check-install.mjs --home ~/.dsh --profile fish-dev
```

**注意**：脚本里的 `PKG_NAME` 还是旧的 `dsh-fish`（整合前的名字），对 `dsh-fish-river` 会报「profile 的 dependencies 里没有 dsh-fish」——那不是插件没装，是脚本没跟上改名。真要看状态，直接看日志更快。

`tools/bench-events.mjs` 是事件流性能基准，不需要宿主，随时能跑。

---

## 七、一句话总结

```
建 profile（plugin --profile fish-dev add link:...）
  → 补 dsh-web-app 到 bundles
  → 宿主要先 build
  → --profile fish-dev 起服务
  → 看 logs/dsh-fish-river.log 有没有「启动」那行
```

四步里最容易错的是第三步（忘了 build）和第一步的补 bundles（忘了 web-app）。