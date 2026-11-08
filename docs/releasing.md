# 缓存与发布

## 单文件运行方式

发行文件由原生 ELF 启动器、压缩的应用目录和长度尾部组成。包含 Node、JS、TUI 原生库、worker、WASM 和许可证，不包含 zcode server、模型、账号配置或会话数据。

启动器按以下顺序选择磁盘缓存根目录，再加上构建内容的 SHA-256：

1. 非空的 `ZCLI_CACHE`，必须是绝对路径。
2. 绝对路径的 `$XDG_CACHE_HOME/z-cli`。
3. `$HOME/.cache/z-cli`。空值或相对路径的 `XDG_CACHE_HOME` 按 [XDG 规范](https://specifications.freedesktop.org/basedir/latest/) 忽略。

无需在 `z-cli` 目录名前再加点。缓存根目录必须由当前用户拥有且权限为 `0700`；已有的上级 `.cache` 目录权限不会被修改。首次运行（包括 `--version`）解包到临时目录，完成后原子改名；同一构建再次运行直接复用。当前 x86-64 构建约 73 MiB，解包后约 298 MiB。不同构建的体积可能变化。

这些内容存储在磁盘上，Node 运行时按需读取或映射，并不要求整包常驻内存。Linux 可能用可回收的文件缓存加速读取。将缓存放入 tmpfs 会占用内存，不适合本项目的低内存测试主机。

每次启动都会清理当前缓存根目录中**不再被使用的旧构建**。当前构建保留；仍有进程使用的构建通过共享 `.use` 文件锁保留，TUI/ACP 进程退出后由内核释放锁，下一次启动再回收。全局 `.lock` 串行化解包和清理，避免并发首次启动互相删除文件。只处理有完成标记及使用锁的哈希目录，不删除其他文件或符号链接。再次运行已被清理的旧二进制会重新解包。

旧开发版使用 `~/.z-cli-cache`，没有上述进程锁。新版本不会迁移或自动删除它：退出所有旧 `z-cli` 客户端后，可手动删除该目录。清理的是客户端运行依赖，不是 server 会话；无需停止共享的 zcode server。不要在客户端仍运行时手动删除其缓存。删除新缓存根目录也应先退出使用该目录的全部客户端。

## GitHub 一键发布

工作流为 [release.yml](../.github/workflows/release.yml)。请将 **zcode-cli 仓库本身**作为 GitHub 仓库根目录，工作流文件须存在于默认分支，才能出现手动运行入口。

1. 首次发布使用当前 `0.2.0`。后续执行 `pnpm version:set 0.2.1` 更新根目录和自有包的版本；CLI、TUI、ACP 与 server 握手均从同一包版本读取。
2. 提交并推送改动。
3. 打开 **Actions → Release → Run workflow**，选择要发布的分支。默认直接发布；勾选 `draft` 可保留为草稿。

也可推送 `v0.2.1` 标签触发。同一版本的标签必须与包版本一致、指向当前构建提交；已有 Release 不覆盖。手动运行无需提前创建标签。预发布版本如 `0.3.0-rc.1` 自动标为 prerelease。

工作流使用 GitHub 的 [原生 Linux runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)：`ubuntu-22.04` 构建 x86-64，`ubuntu-22.04-arm` 构建 aarch64。这不包含 32 位 x86。Node 固定于 `.node-version`，pnpm 固定于 `package.json`，依赖使用 frozen lockfile，Actions 固定到提交 SHA。每个架构都安装自己的原生依赖，并运行构建、测试、ELF 解包/复用、原生 TUI 实际渲染及 ACP stdio 冒烟验证，不要求 GitHub runner 上运行 zcode server。

两个架构全部通过后，发布 job 校验 ELF 架构、版本、大小和摘要，汇总校验和，再上传：

- `z-cli-v0.2.0-linux-x86_64`
- `z-cli-v0.2.0-linux-aarch64`
- 两份对应的 `.build-info.json`
- `SHA256SUMS`

发布 job 才有 `contents: write` 权限，使用自带的 `GITHUB_TOKEN`，不需要额外个人令牌。组织策略需允许此权限及所选 runner。上传完成前 Release 保持草稿；若发布阶段失败留下草稿，检查后删除该失败草稿，再重试，或手动处理完整草稿，工作流不会覆盖它。

下载对应架构的文件和 SHA256SUMS，检查摘要后设置执行位：

```sh
sha256sum --check --ignore-missing SHA256SUMS
chmod +x z-cli-v0.2.0-linux-x86_64
./z-cli-v0.2.0-linux-x86_64 --version
```

本地可执行 `pnpm build && pnpm test && pnpm build:binary && pnpm smoke`，`dist/z-cli` 为本机架构。`pnpm smoke` 使用项目 `tmp/` 下的隔离缓存，退出即清理；不会创建 server 会话。首次 GitHub 发布仍需观察两种 runner 的执行结果，本机 x86-64 的成功不能代替 aarch64 验证。
