# 内存与会话生命周期

此主机约 7 GiB RAM、无 swap。验证默认最多一个模型会话，分叉时瞬时最多两个。构建并发不超过两个；可用内存不足 1 GiB 时先停止增加 runtime 并检查已有工作。RSS 包含共享页，跨进程求和只作压力线索，不能当精确物理内存占用。

关闭顺序：停止接收该会话的新输入；对自己的运行任务发 stop 并等待真实终态；后台任务逐项取消；请求 closeSession/stopSessionRuntime；等待 server 资源释放确认；再取消客户端订阅。关闭会话保留已经持久化的历史，deleteSession 另行软删除。空 deferred 草稿可能不具备可恢复历史。

Server 的 session lifecycle release 会冻结输入、暂停目标、停止前台、清理 MCP 和 app 资源，汇总释放失败。`stopSessionRuntime` 可以在不打开对话的情况下停止既有 runtime。`getWorkspaceRuntimeIdentity` 为 existing-only 只读查询，可用于核对物理进程。`disposeWorkspace` 可能关闭一个物理进程承载的全部工作区，因此产品的普通关闭操作不使用它。测试清理只有在唯一自建目录、runtime identity 和实际进程 cwd 均匹配、且非 shared pool 时才释放专属工作区进程。

主机 memwatch 已增加：每分钟有界 JSONL 趋势（4 MiB 轮转）、严重 PSI/低可用内存快照、全局 oom_kill 计数变化触发、PID/PPID/RSS/oom_score、cgroup current/max/events/pressure。修正旧输出将 KiB 标为 MB 的问题。快照保留 50 份，不记录环境变量和完整 argv，不自动干预。脚本源在 scripts/ops，宿主服务仍为 memwatch.service，128 MiB 自我限额。

数据在 `~/.local/state/memwatch/`，旧脚本备份在其 `backups/refactor-20261108/`。通过 `systemctl --user status memwatch` 查看服务；`memwatch-capture <label>` 手动采样。内核日志读取失败与无 OOM 不应混为一谈。
