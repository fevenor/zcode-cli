# 内存与会话生命周期

每次启动测试运行实例前用 `free -m` 检查当前内存。验证默认最多一个模型会话，分叉时瞬时最多两个。构建并发不超过两个。可用内存不足 1 GiB 时先停止增加运行实例并检查已有工作。常驻内存（RSS）包含共享页，跨进程求和只作压力线索，不能当精确物理内存占用。

ACP 断开时分离本地订阅，保留已提交的服务端任务。显式关闭会话时停止接收新输入，请求服务端执行 `closeSession`，等待确认后解除订阅。关闭会话保留已经持久化的历史，`deleteSession` 另行软删除。尚未提交过输入的空草稿可能不具备可恢复历史。

Server 的 session lifecycle release 会冻结输入、暂停目标、停止前台、清理 MCP 和 app 资源，汇总释放失败。`stopSessionRuntime` 可以在不打开对话的情况下停止既有 runtime。`getWorkspaceRuntimeIdentity` 为 existing-only 只读查询，可用于核对物理进程。`disposeWorkspace` 可能关闭一个物理进程承载的全部工作区，因此产品的普通关闭操作不使用它。测试清理只有在唯一自建目录、runtime identity 和实际进程 cwd 均匹配、且非 shared pool 时才释放专属工作区进程。

TUI 空闲启动不查询 MCP 状态，因为服务端查询可能启动工作区配置的外部工具进程。用户执行 `/mcp` 时才主动查询。会话行快照不可变，常见文本增量只处理变更行和服务端给出的追加片段。ACP 按页读取完整历史，逐页等待通知发送。

每个 ACP 连接最多积压 4096 条通知或 16 MiB 的通知参数，包含正在发送的项目。超限后清空队列，等待发送的请求会收到错误，新输入也会被拒绝。仍可显式取消或关闭会话，后续操作需要重新连接。该限制只针对发送队列，进程还需为服务端快照和编辑器请求分配内存。

主机 memwatch 已增加：每分钟有界 JSONL 趋势（4 MiB 轮转）、严重 PSI/低可用内存快照、全局 oom_kill 计数变化触发、PID/PPID/RSS/oom_score、cgroup current/max/events/pressure。修正旧输出将 KiB 标为 MB 的问题。快照保留 50 份，不记录环境变量和完整 argv，不自动干预。脚本源在 scripts/ops，宿主服务仍为 memwatch.service，128 MiB 自我限额。

数据在 `~/.local/state/memwatch/`，旧脚本备份在其 `backups/refactor-20261108/`。通过 `systemctl --user status memwatch` 查看服务；`memwatch-capture <label>` 手动采样。内核日志读取失败与无 OOM 不应混为一谈。
