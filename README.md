# dsh-memzone — 分区记忆区

给 DeepSeek Harness 用的记忆插件。**会话记忆跟着工作区走**：每个工作区根下有一个
`.dsh-memzone/`，里面一个会话一个文件；**守则全局共用一份**；跨会话还有一份共享的
错误记忆。会话创建时自动建目录，不用预先配置。

- 每轮结束把对话原文追加成块
- 全新会话启动时注入「全局守则 + 最近 12 轮索引」；压缩把注入压掉后补一份完整守则
- 正文按需用 `mem_search` / `mem_read` 检索
- 踩过的报错连同解决方式进全局错误记忆，下次用 `error_memory` 直接查

不摘要、不改写、不整合——记忆块里是逐字原文。

## 存哪

```
<工作区>\.dsh-memzone\           ← 会话记忆，跟着工作区走
├── sess-<id>.md                 一个会话一个文件
└── _notes.md                    细则，按需读，不注入（可选）

~\.dsh\memzones\                 ← 全局数据根（DSH_MEMZONE_ROOT 可覆盖）
├── _rules.md                    全局守则，所有会话共用一份，新会话注入、被压缩后补
├── _errors\global.md            全局错误记忆，跨工作区
└── _migrated-*                  旧布局（每工作区一个 slug 目录）的历史副本
```

**为什么会话记忆放在工作区内**：它描述的就是这个工作区发生过什么，跟着目录走才不会被
别的目录的会话串进来。副作用是 git 仓库里会多一个 `.dsh-memzone/`，自己决定要不要
加进 `.gitignore`。

---

## 前置条件

- 已装 DeepSeek Harness，能跑 `dsh`
- profile 目录（通常是 `~/.dsh/profiles/<profile>/`）
- 有写 `~/.dsh/memzones/` 的权限

## 安装

在 DSH 中可以直接从 GitHub 安装（需要 DSH 所在机器能访问 GitHub）：

```
plugin_manager install_bundle  target=github:QSBlock/dsh-memzone
```

安装后重启 DSH。如果 GitHub 不通，先给 Git / pnpm 配置代理再装。

手动安装（改 profile 的 `package.json`，**先备份**）：

```jsonc
{
  "dependencies": {
    "@local/dsh-memzone": "github:QSBlock/dsh-memzone"
  },
  "dsh": {
    "profile": {
      "bundles": [ "...原有条目...", "@local/dsh-memzone" ]
    }
  }
}
```

```powershell
cd $env:USERPROFILE\.dsh\profiles\<你的 profile>
pnpm install
```

> 如果 `pnpm install` 报 `ERR_PNPM_GIT_FETCHER_IO ... os error 225`，多半是 profile 里别的 `github:` 依赖被拦截或网络不通；先检查代理，或把出问题的依赖换成本地 `link:`。

本地开发仍可用 `link:`：

```jsonc
"@local/dsh-memzone": "link:C:/Users/<你>/dsh-plugins/dsh-memzone"
```

### 重启 DSH

插件只在启动时加载。

## 首次配置（可选）

**不需要配置。** 会话创建时插件自己在工作区根下建 `.dsh-memzone/`。

想有工作守则（新会话注入、被压缩后补的一段话），放一份全局的：

```powershell
$rules = "$env:USERPROFILE\.dsh\memzones\_rules.md"
New-Item -ItemType Directory -Force -Path (Split-Path $rules) | Out-Null
Copy-Item "<解压目录>\templates\_rules.md" $rules
```

所有会话共用这一份。改它 = 改所有会话的行为，走 `_rules.md` 里的 `/memzones/_rules.md`
路径即可（面板「本会话」页会显示它的字符数）。

想换全局数据根，设环境变量 `DSH_MEMZONE_ROOT`。

### 从旧布局迁移

0.1.x 把记忆放在 `~\.dsh\memzones\<workspace-slug>\`。升级后按工作区把 `sess-*.md`
复制到对应工作区的 `.dsh-memzone/`，`_rules.md` 上移到 `~\.dsh\memzones\_rules.md`，
旧目录改名成 `_migrated-<时间戳>` 即可（插件不认这个名字，不会碰它）。

## 验证装好了

重启后看日志（`%TEMP%\dsh-memzone.log` 或 `$TMPDIR/dsh-memzone.log`）：

```
apply start
error tool registered sid=session-xxxx
tools registered sid=session-xxxx
injected agent=session-xxxx rules=true index=true chars=2298
```

`error tool registered` 在任何工作区都会出现（全局错误记忆不挑工作区）；
`tools registered` 只要拿到了会话的工作目录就会出现，不再要求预先放守则。

会话一创建就该看到：

```
zone created C:\path\to\your\project\.dsh-memzone
injected agent=session-xxxx rules=true index=false chars=...
tools registered sid=session-xxxx
```

第一次是 `index=false`（还没有会话文件），正常。再说一轮话，应该出现：

```
block T1 sid=session-xxxx turn=1 u=.. a=..
```

踩到报错时会出现：

```
err block E1 sid=session-xxxx errs=1
err resolve E1 sid=session-xxxx
```

如果看到 `skip: no cwd`，说明这个会话的 `session.header.cwd` 是空的——插件宁可不记，
也不会把记忆写去别的工作区。看到 `skip: zone mkdir failed` 就是目录不可写（只读盘、
权限不足）。

## 它做什么

**读**：全新会话启动时注入（恢复的会话不重复注入）
- `_rules.md`（你的工作守则，全文）
- 本会话 `sess-<id>.md` 的 INDEX 段（最近 12 轮：`T<n> <日期> U: … ↳ A: …`）
- 本工作区其它会话的名字清单（只有名字，不含内容）

**压缩后补**：压缩若把带 `source.kind='memzone'` 的注入消息压掉（`compaction/summary` 的 `shadowedSeqs` 命中），且压缩成功、压缩后的 surface 里已没有 memzone 消息，就在 `compaction/end` 时补注入一份完整 `_rules.md`（只含 `## 工作守则`，不含 INDEX）。没压到或仍留在保留区则不补，避免重复。

另外两段**每轮都注入**的系统提示（约 330 字符）：

- `memzone-pointer` —— 记忆检索指引，外加一条环境提醒：
  **从境外源下载或安装（npm / pip / GitHub / 镜像站 / 模型权重）时，先判断要不要走 clash 代理**。
  直连超时、龟速、TLS 被重置基本都是没走代理，先切代理再试，别硬等或原地重复重试。
- `error-memory-pointer` —— 遇到报错先调 `error_memory`，附已记条数。

想改这句代理提醒，改 `index.js` 里 `memzone-pointer` 那段；想改具体代理怎么配（端口、镜像地址），改工作区的 `_rules.md`。

**写**：每轮 `turn/end` 追加一块，并重算 INDEX

```
### T12 [2026-12-11]
@@U@@ 用户原文
@@A@@ 回应原文
```

**检索**：两个工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `mem_search` | `query`、`limit`、`scope` | `scope:self` 本会话（默认）/ `zone` 本区所有会话。返回命中块 + 前后各一轮 |
| `mem_read` | `turns`、`session` | 按 T 号取全文；`session` 传别的会话 id 前 8 位 |

跨工作区不可达。

---

## 全局错误记忆

和分区记忆区互不相干：**不分工作区，所有会话共用一份**，而且不需要配置 `_rules.md`——
报错经验对任何会话都有用，所以这个工具在每个会话里都会注册。

### 它解决什么

同一个报错反复踩。第一次自己摸索解决，第二次还要重新摸索一遍。
现在第一次解决完就写进全局区，之后遇到同样的报错直接查表。

### 怎么用

系统提示里有一条常驻规则：**遇到工具报错或非零退出，先调 `error_memory`**。

| 动作 | 参数 | 说明 |
|---|---|---|
| `search`（默认） | `error`、`tool`、`full` | 按报错匹配，命中就**只返回解决方式**；`full:true` 才连原始报错一起展开 |
| `record` | `error`、`solution`、`tool`、`context`、`tried` | 解决之后写回。同一报错已有解决方式时**不重复写** |
| `list` | — | 列出所有已记报错（`✓` 已解决 / `·` 未解决 / `×N` 复用次数） |

### 记忆块长什么样

```
### E7 [2026-12-11]
@@CTX@@ turn=12 · sess=a1b2c3d4 · tools: pwsh×3 read×1
@@STEPS@@ pwsh(node app.js) → ERR: Cannot find module ... ; pwsh(node .\src\app.js) → ok
@@ERR@@ [pwsh] Error: Cannot find module 'C:\proj\app.js'
@@RAW@@ Error: Cannot find module 'C:\proj\app.js'
at Module._resolveFilename (node:internal)
@@FIX@@ 工作目录不在项目根，改成 node .\src\app.js
@@USE@@ 3
```

- `@@ERR@@` 是标签：索引里一条报错一行，模型先按它匹配到块。
- `@@FIX@@` 是解决方式的位置标记：命中后直接给这一段，别的一般不看。
- `@@RAW@@` 是报错原文，`@@STEPS@@` 是从报错轮到解决轮的工具调用轨迹。
- 一块可以有多条 `@@ERR@@`：一轮里出现多个**不同**报错时，各占一个标签。

### 三条写入规则

1. **同一轮的同一报错只记一个标签**。连试十次还是同一个错，不会堆出十个块，只把这次的尝试补进 `@@TRIED@@`，下次能看到"这些路子已经试过、没用"。
2. **已解决的报错再出现，不重复写**。按记录解决成功后，这次报错就烂在记忆里，不再新增。
3. **未解决的也记**（带着试过什么），否则下次还得从零再撞一遍。

### 复用计数不写盘

`@@USE@@` 记"这条方案被检索命中几次"，但检索时**不碰文件**：

- `search` 只把增量记在内存里
- `turn/end` 时一次性批量落盘
- 只给匹配度最高的那一条计数（候选不算，否则共用泛词的条目会白捡分数）

理由是原来的写法每命中一条就要重写整个文件两次。实测 1000 块 / 329 KB 时，10 次检索旧写法约 150 ms 的写盘，现在 0 次。

顺带一提：`search` 本身仍要解析全文来匹配，那部分耗时没变——这是留着下次做的事。

### 匹配靠什么

匹配键会把路径、行号、端口、十六进制地址、数字全部抹平，
所以同一个错误在不同项目、不同文件行号下都能对上：

```
Error: Cannot find module 'C:\proj\app.js'   ┐
Error: Cannot find module 'D:\x\build\m.js'  ┘  → 同一个 key
```

先精确比对归一化后的 key，再按词命中比例打分兜底。
"无关报错不误命中"有断言守着——宁可查不到（然后自己解决），也不拿错的方案糊弄。

### 面板

侧栏「记忆」页的第三个标签 **错误记忆**：

- 顶部统计：路径、大小、块数 / 报错数、已解决 / 未解决
- 块列表（最近 40 块，新的在前）：点开看 `@@CTX@@` / `@@STEPS@@` / 每条报错的 `@@FIX@@`、`@@TRIED@@`、`@@RAW@@` 和复用次数
- 底部日志：模型每次调 `error_memory` 的检索 / 新建 / 补解 / 去重 / 列表，**加上插件自己在 `turn/end` 干的"自动落块"和"补轨迹"**

自动那两类必须有——否则面板只显示"模型查了几次"，看不出插件默默往文件里写了什么。

## 数据在哪

```
<工作区>\.dsh-memzone\
├── sess-<id>.md     每个会话一个文件，只追加不改写
└── _notes.md        细则，按需读，不注入（可选，靠自己约定）

~\.dsh\memzones\
├── _rules.md        全局守则，所有会话共用一份，新会话注入、被压缩后补
└── _errors\
    └── global.md    全局错误记忆，跨工作区共用一份
```

`global.md` 和会话文件一样是「头部 INDEX + `## BLOCKS` 正文」两段：
INDEX 供人和 `list` 看，BLOCKS 是逐块全文。

`_rules.md` 是**你自己的**，插件不会改它。建议压到 1500 字符以内——它在新会话和每次被压缩后补注入时占 token，
而且是全局生效：改一句，所有工作区的所有会话都跟着变。

## 已知限制

- **索引是启动快照**：只在全新会话启动时注入一次，之后每轮都在写文件但上下文里那份不刷新；压缩后补的只有守则，不补 INDEX。要看最新状态得读文件。
- **分区块只存对话，不存工具调用**：`sess-<id>.md` 的块里是 U/A 原文。要工具轨迹看全局错误记忆的 `@@STEPS@@`。
- **无中文分词**：检索按拉丁词 + 中文 2-gram 字面匹配，不做同义词/语义。查不到就换几种措辞，别指望它能"理解"。
- **自指污染**：如果对话里讨论过检索本身，查询词可能命中那些元讨论而不是事实。
- **报错判定有软信号**：`isError` 和 `[exit code: N]` 之外还会看行首错误形态；`read`/`grep` 这类读取工具的内容不整篇扫（否则读日志会把里面的 Error 全记成自己的坑）。
- **解决方式靠模型写回**：插件不判断"这个报错真的解决了"，`record` 说什么就存什么。写错了要手动改文件。
- **拿不到 cwd 就不记**：`session.header.cwd` 为空时直接跳过（日志 `skip: no cwd`）。宁可没有记忆，也不把内容写进别的工作区。
- **工作区只读就不记**：`.dsh-memzone` 建不出来时跳过（`skip: zone mkdir failed`）。
- **工作区内会多一个目录**：git 仓库里 `.dsh-memzone/` 会出现在 `git status`，需要就自行加 `.gitignore`。
- 一个工作区一个目录是硬边界，不会跨区读。全局错误记忆和全局守则是唯一的例外。

## 卸载

从 profile `package.json` 的 `dependencies` 和 `dsh.profile.bundles` 里删掉条目，`pnpm install`，重启。
记忆文件不会自动删：会话记忆在各工作区的 `.dsh-memzone/`，全局守则和错误记忆在
`~\.dsh\memzones\`——要清自己删。

## 目录

```
package.json        插件清单，dsh.bundle.patch 指向下面的 yml
cordis.patch.yml    bundle 补丁，插入插件条目
index.js            全部逻辑（约 1500 行）
icon.svg / locale/  UI 用
templates/          首次配置用的 _rules.md 模板
```
