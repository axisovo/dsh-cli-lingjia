# dsh-cli-lingjia

![platform](https://img.shields.io/badge/platform-iOS%20%7C%20macOS%20%7C%20Linux-blue)
![jailbreak](https://img.shields.io/badge/jailbreak-RootHide%20rootless-orange)
![node](https://img.shields.io/badge/node-%E2%89%A518-green)
![license](https://img.shields.io/github/license/axisovo/dsh-cli-lingjia)

> **轻量、快速、为「写代码」而生的终端客户端。**
> 不加载图形界面，不做多余重绘；启动一行标题就完事，剩下的全是代码、diff 和命令。
> 深度学习集成 `dsh-purge-lingjia`（破甲）：`/purge` 一条命令看补丁、自检、应用、回滚。

**什么时候用它**：ssh 进设备、tmux 里挂长任务、改代码看 diff、批量跑命令。
**什么时候别用它**：想看文档预览、轨迹图、插件管理面板 —— 那是 [dsh-mobile](https://github.com/axisovo/dsh-mobile) 的活。

## 和 dsh-ios-roothide 的区别

| | `dsh-ios-roothide`（双端） | **本仓库（纯 CLI）** |
|---|---|---|
| web 端适配层 | ✅ 含 | ❌ 不含（不装 Safari 补丁、不带一键重启按钮） |
| 破甲集成 | 仅可作为普通插件存在 | ✅ **一等公民**：`/purge` 全套命令 |
| 部署形态 | 双端 deb（slim/cli/full） | CLI 专用，体积更小 |
| 基础功能 | 全量 | **全量，不阉割** |

## 轻量模式（写代码主场）

两个开关，按需组合：

```bash
ds --lean                     # 不画启动横幅、降低重绘到 220ms、少打装饰
dsh web --profile cli         # 服务端只加载 cli profile（60 KB）而不是 web（7.3 MB）
```

实测对比：

| | 普通 | `--lean` |
|---|---|---|
| 启动横幅 | 7 行（含鲸鱼像素画） | **1 行** |
| 重绘频率 | 70 ms/帧（14 fps 动效） | 220 ms/帧 |
| 首屏可用 | 等动画画完 | 立刻可输入 |

`--profile cli` 是更狠的一刀：`cli` profile 只装 `dsh-base + dsh-headless + dsh-purge-community`，
插件数从两三百降到个位数，冷启动从 88 s 降到十几秒量级——代价是没有 web 界面所需的那些插件。

推荐组合：

```bash
# 只写代码
dsh web --profile cli --port 3081 &
DSH_HOME=~/.dsh ds --lean

# 既要写代码又要偶尔看网页
dsh web --profile web --port 3081 &
DSH_HOME=~/.dsh ds
```

## 破甲集成

宿主上装了 `dsh-purge-lingjia` 后，CLI 直接读它的 `/dsh-purge/*` 端点：

```bash
/purge                 # 破甲状态：补丁进度、shim、注入、DSH_HOME
/purge selfcheck       # 自检：逐层结果 + 提示
/purge apply           # 应用补丁
/purge revert          # 回滚到备份
/purge restart         # 重启宿主
/purge rules           # 规则与 prompt 注入内容
/purge audit           # 审计日志
```

`/purge` 的输出示例：

```
  破甲状态 74/79 补丁 · 待 0 · 跳过 5 · shim ✗ · 注入 default
  插件 1.8.0   宿主 web
  备份 有   shim missing
```

## 离开窗口也不丢输出

任务本身跑在服务端 daemon 里，**关掉终端、退到后台、换一台设备连上来，任务都继续跑**。
客户端负责的是「回来时把期间的输出补齐」：

```
⟲ 补全离开期间的输出（仍在运行） · 1308 条事件
  > 帮我看下这个错误
  ▪ Thought 1.2k 字
  ● Bash(npm test)
  └ FAIL src/a.test.ts · 12s
  …
  ▪ 上一轮已结束
  ▪ 上一轮已结束
```

实现方式：

1. 每渲染一个事件记下 `seq`，节流写入 `$DSH_HOME/dsh-cli-lingjia/cursor`（1.5s 一次，turn/end 强制落盘）
2. 重连时 `session/follow` 的 snapshot 只带最近 N 条，若 `hasMore` 就用 `session/page` 以 `before` 为游标往回翻
3. 翻到上次记下的 seq 为止（最多 3 页 / 1500 条，超出部分提示「可用 /resume 查看」）
4. 按 seq 正序回放，然后切回实时流

**这是与 Claude CLI 的一个结构性差异**：Claude 的进程就是执行体，退出等于中断；本项目的
执行体是服务端，所以能真正做到「离开不影响、回来全在」。

## 与 Claude CLI 的差距对照

| 能力 | Claude CLI | 本项目 | 说明 |
|---|---|---|---|
| 离开窗口继续跑 | ❌ 进程退出即停 | ✅ | 执行体在服务端 |
| 返回后补全输出 | — | ✅ | 游标 + `session/page` 回翻 |
| 一次性执行 `-p` | ✅ | ✅ `dsh -p "…"` | 支持 `--json` / `--continue` |
| 边跑边输入（排队/插入） | ✅ | ✅ Enter / Alt+Enter | |
| 中断 | Esc | ✅ Esc / Ctrl+C | |
| 斜杠命令 + Tab 补全 | ✅ | ✅ | |
| 内联 diff | ✅ | ✅ | 带行号与增删统计 |
| 工具卡片（● / └） | ✅ | ✅ | |
| 思考折叠 | ✅ | ✅ | `◐ Thinking…` → `▪ Thought Ns` |
| 待办清单 | ✅ | ✅ `▣ 待办 2/5` | 读 `todo/write` 事件 |
| 模型/密钥配置 | 配置文件 | ✅ `/settings` 9 家预设 | 写服务端 `llm-pi-aj` 命名空间 |
| 安全模式/自动修复 | ❌ | ✅ `dsh --safe` | 坏文件自动回滚 |
| 多行输入 | ✅ | ✅ `Ctrl+J` / `Shift+Enter` | 粘贴多行代码原样保留换行 |
| Ctrl+R 历史搜索 | ✅ | ⏳ 待做 | |
| 图片/附件粘贴 | ✅ | ⏳ 待做 | 需接 `attachment` 上传 |
| `/compact` 压缩上下文 | ✅ | ⏳ 待做 | 上游有 compaction 事件 |
| 主题/配色 | ✅ | ⏳ 待做 | |

**刻意不做的**：语法高亮、富文本渲染、动画特效 —— 这些会把 jitless 下的重绘成本抬上去，
和「轻量快速」的定位冲突。

## 模型与 API 配置

密钥写在**服务端**（`llm-pi-ai` 命名空间），客户端只做读写代理，不改本地文件。

```bash
/settings                        # 当前模型 + 各厂家配置状态
/settings providers              # 预置厂家明细（接口 / baseURL / 内置模型）
/settings key claude sk-ant-…    # 写密钥
/settings key zhipu <KEY>        # 目录外厂家会自动补 models
/settings add my-provider https://api.example.com/v1 openai-completions model-a model-b
/settings model anthropic/claude-sonnet-4-5
/settings open                   # 在服务端打开设置文档
```

| 参数 | 厂家 | 接口 | 说明 |
|---|---|---|---|
| `deepseek` | DeepSeek | openai-completions | 也支持网页端账号登录（`deepseek-account`） |
| `anthropic` | Claude | anthropic-messages | pi-ai 内置模型目录 |
| `openai` | GPT | openai-completions | 同上 |
| `xai` | Grok | openai-completions | 同上 |
| `minimax` | MiniMax | openai-completions | 同上 |
| `google` | Gemini | openai-completions | 同上 |
| `openrouter` | OpenRouter | openai-completions | 同上 |
| `zhipu` | GLM（智谱） | openai-completions | **目录里没有，写入时自动补 models** |
| `moonshot` | Kimi | openai-completions | 同上 |

底层：读 `settings/describe`，写 `settings/mutate`（`path` 是数组，如 `["providers","anthropic","apiKey"]`），
切模型走 `session/selectModel`。服务端会校验 provider 必须能解析出模型，所以 GLM/Kimi 这类
目录外厂家必须同时写 `api` / `baseURL` / `models` —— CLI 已自动处理。

## 快速开始

```bash
git clone https://github.com/axisovo/dsh-cli-lingjia.git
cd dsh-cli-lingjia
npm install --omit=dev

export DSH_HOME=~/.dsh        # 需含 .launch-token
export DSH_PORT=3081
node bin/ds.mjs
```

越狱 iOS / 无 JIT 环境：

```bash
export DSH_WS_MODULE=/path/to/dsh-home/profiles/dsh-tui/node_modules/ws
<node> --jitless bin/ds.mjs
```

## 命令

| 命令 | 作用 |
|---|---|
| `/settings [...]` | 模型与 API：providers / key / add / model / open |
| `/memory [...]` | 记忆：list / show / stats / resume |
| `/purge [...]` | 破甲状态 / 自检 / 应用 / 回滚 / 重启 / 规则 / 审计 |
| `/team [on\|off]` | 团队智能体协作模式 |
| `/model [名字]` `/think [级别]` | 模型与思考深度 |
| `/usage` `/plugins` `/tasks` `/skills` | 用量、插件、定时任务、技能 |
| `/resume` `/rename` `/fork` `/new` `/session` | 会话管理 |
| `/stop` `/clear` `/exit` | 中断、清屏、退出 |

## 按键

| 键 | 行为 |
|---|---|
| `Enter` | 空闲发送；忙碌时**排队** |
| `Alt+Enter` | **插入**当前回合 |
| `Esc` | 中断 |
| `Ctrl+J` | 换行（多行输入） |
| `Shift+Enter` | 换行（部分终端支持） |
| `↑` `↓` | 历史 |
| `Ctrl+A/E/U/K/W` | 行编辑 |

## 安装（越狱插件形式）

```bash
./packaging/build-deb.sh --tier=slim   # ≈ 5 MB，依赖设备已有 dsh
./packaging/build-deb.sh --tier=cli    # ≈ 41 MB，自带裁剪运行时
```

装完得到 `/var/jb/usr/bin/ds`（cli）与开机自启的 web 服务；`dsh-ui` 可打开界面。

## 目录

```
bin/ds.mjs            入口
src/dsh-live.mjs      主程序（渲染 / 命令 / 输入区）
src/dsh-purge.mjs     破甲端点客户端 + 状态摘要
src/dsh-remote.mjs    协议层（认证 / RPC / WS）
src/dsh-input.mjs     行编辑器（自管光标）
src/dsh-anim.mjs      活动行动画
src/dsh-diff.mjs      diff 模型
src/dsh-whale.mjs     启动横幅像素画
packaging/            越狱 deb 打包（slim / cli）
docs/PROTOCOL.md      协议说明
```

## 前置条件

- Node ≥ 18
- 运行中的 `dsh web`（默认 3081）与其数据目录里的 `.launch-token`
- 破甲命令需要宿主安装 `dsh-purge-lingjia`

## License

MIT
