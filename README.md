# dsh-cli-lingjia

![platform](https://img.shields.io/badge/platform-iOS%20%7C%20macOS%20%7C%20Linux-blue)
![jailbreak](https://img.shields.io/badge/jailbreak-RootHide%20rootless-orange)
![node](https://img.shields.io/badge/node-%E2%89%A518-green)
![license](https://img.shields.io/github/license/axisovo/dsh-cli-lingjia)

> **DeepSeek Harness 的纯 CLI 客户端，与 `dsh-purge-lingjia`（破甲）深度集成。**
> 基础能力一个不砍：逐 token 流式、思考可见、工具卡片、内联 diff、排队/插入输入、断线恢复、团队协作。

## 和 dsh-ios-roothide 的区别

| | `dsh-ios-roothide`（双端） | **本仓库（纯 CLI）** |
|---|---|---|
| web 端适配层 | ✅ 含 | ❌ 不含（不装 Safari 补丁、不带一键重启按钮） |
| 破甲集成 | 仅可作为普通插件存在 | ✅ **一等公民**：`/purge` 全套命令 |
| 部署形态 | 双端 deb（slim/cli/full） | CLI 专用，体积更小 |
| 基础功能 | 全量 | **全量，不阉割** |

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
