# z-cli

连接本机 zcode server 的终端客户端，提供 TUI 和 ACP。模型、工具、MCP、凭据和历史由 server 管理。新会话默认 guarded。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm build:binary
./dist/z-cli -C /path/to/project
```

`dist/z-cli` 是 Linux ELF 单文件，包含 Node.js 和运行依赖，无需 PATH 中另有 Node。支持在 x86-64 / aarch64 上分别原生构建。首次运行会解包到磁盘：默认 `~/.cache/z-cli/<payload hash>/`，设置 `XDG_CACHE_HOME` 时使用 `$XDG_CACHE_HOME/z-cli/`，也可用绝对路径 `ZCLI_CACHE` 覆盖。当前解包约 298 MiB，同一构建重复运行会复用缓存。启动时清理不再使用的旧版本，运行中的 TUI/ACP 持有文件锁，不会被清理。旧开发版的 `~/.z-cli-cache` 需停止旧客户端后手动清理，详见 [缓存与发布](docs/releasing.md)。

需要 Linux glibc、`/usr/bin/tar`、`/usr/bin/rm` 和运行中的本机 zcode server；CI 使用 Ubuntu 22.04 原生构建和验证。其他平台、musl/Alpine 以及更旧的 glibc 不在当前发行验证范围。源码/Node 部署包要求 Node ≥ 22.16。

`dist/z-cli-node` 使用 PATH Node 加载 `dist/app`。`dist/SHA256SUMS` 和 `dist/build-info.json` 记录单文件校验和及运行时版本。构建直接复制已安装的生产依赖，无需发布时重新解析版本。

GitHub 发布：将仓库推送后，在 **Actions → Release → Run workflow** 手动运行；也支持推送匹配版本号的 `v*` 标签。两个架构均通过测试后自动创建 Release，包含 ELF、构建信息与 SHA256SUMS。首次发布直接使用 `v0.2.0`；后续用 `pnpm version:set 0.2.1` 统一更新版本，提交后再运行。操作细节见 [发布说明](docs/releasing.md)。

常用入口：

```sh
./dist/z-cli --help
./dist/z-cli doctor
./dist/z-cli --resume <sessionId>
./dist/z-cli --model account:bigmodel-start-plan/GLM-5.3-Flash --effort low
./dist/z-cli acp
```

TUI 使用 `/help` 查看完整命令。包括模型/推理档位/模式选择、会话选择和关闭、上下文压缩、分叉和文件恢复预览、队列、技能、插件、MCP、工作流、目标、登录管理与主题语言。`/clear` 是 `/new` 的别名；`/close` 释放会话 runtime；删除历史由 ACP 的 session/delete 显式执行。运行中的关闭需要明确确认。Esc 返回弹层或取消任务；Ctrl+C 按界面提示处理草稿/退出。文件引用、粘贴附件、输入历史与工具展开由官方视图组件提供。

ACP 客户端配置 `command` 为二进制绝对路径，`args` 为 `["acp"]`。会话 cwd 取 ACP 请求，模型/模式/档位通过标准 `configOptions` 调整。支持历史 load/resume、list/close/delete、文本/资源/图片、MCP、工具状态、权限选项、问答和取消。[ACP 合同](packages/acp/README.md) 说明标准方法、扩展和能力协商。

实现边界：

- `packages/server-client`：唯一 server 访问层，共享会话内核和 V4 投影。
- `packages/tui`、`packages/acp`：呈现和协议适配；`packages/cli`：命令入口。
- `packages/@zcode/*`、`packages/rpc`：官方组件；TUI 适配补丁独立保存在 `packages/tui/patches`。
- `docs`：维护文档；`tests` 和 `scripts/tests`：可提交的验证；`scripts/ops`：内存观测工具。
- `dist`：发行产物；`tmp/audit`：原始审计；`playground`：隔离验证工作区。后三者均不提交。

已验证的服务器版本为 3.17.2。workspace hook 信任审核和敏感密码输入需要桌面端；官方 expert 执行没有 server RPC 对应入口，TUI 会明确说明。尚未发送首条消息的空草稿可能在关闭后被 server 丢弃。关闭会话不等于终止整个共享进程，也不保证 RSS 立即归还。完整协议与资源语义见 [协议笔记](docs/protocol-notes.md) 和 [内存与会话管理](docs/memory.md)。

开发验证使用 `pnpm test`。真实 ACP 验证用 `pnpm test:live`，只在 playground 创建会话，模型固定 Start Plan GLM-5.3-Flash low；默认最多一个活动模型会话，分叉测试需显式 `--fork`。原始帧和运行报告留在 `tmp/`。
