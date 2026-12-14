# 服务端协议说明

协议参考上游提交 `a9fe401e`，服务端实际返回的数据仍需校验。ZCode Server 4.2 新增时间线标记的兼容补丁位于 `packages/tui/patches/official-protocol.patch`，仍会校验必需字段。当前版本的验证范围见[开发记录](development-record.md)。

客户端从 HOME 或 `ZCODE_DATA_BASE_DIR` 下的 `.zcode/server/run/{status.json,ingress-token}` 和 `install.json` 发现服务端。预检请求 `/api/server-info` 并要求远程协议版本为 1。认证后的 `/ws` 连接使用官方 SocketProtocol 与 ChannelClient。服务调用以参数数组传递。会话握手校验 wire 版本 3，投影快照版本为 1。

工作区接入要求 cwd 是显式登记的项目根目录。仅有已登记祖先目录并不授权任意子目录。创建会话时，`projectId` 放在通道参数中，规范化的 `remote:server:<installationId>:<absolute cwd>` 放在载荷 `workspaceId`。会话级 MCP 配置需要在 runtime 创建前传入；恢复会话时，用户显式提供的 MCP 或附加目录会通过 `resumeSession` 更新。

订阅监听器必须先于 subscribe 安装，初始帧可能早于 ACK 到达。ACK 结构为 `{ack:{subscriptionId,mode,logEpoch}}`。只有匹配工作区、topic、订阅编号和连接代次的帧才能进入有界 wire assembler。快照整体替换状态，delta 通过上游不可变 reducer 应用。状态字段整体替换，不执行深度合并。`seq` 控制事件流连续性，`revision` 控制比较并交换。发现序列缺口时重新订阅；重连时可用 epoch 和 seq 恢复。写操作以稳定命令编号关联，并检查业务 ACK；传输结果未知时查询命令记录，不盲目重放。

模型和模式切换携带 `baseRevision` 并等待投影确认。`plan` 计划模式独立于权限策略：进入计划模式后，`config.mode` 可能仍为 `guarded`，同时 `planEnabled=true`。此时有效模式为 `plan`。退出计划模式会保留显式选择的权限策略。服务端可能先接受创建、再拒绝初始配置，因此客户端在确认配置之前不会暴露新会话。

行类型包括 `turnHeader`、`userInput`、`assistantText`、`reasoning`、`toolCall` 和 `timelineMarker`。轮次终态为 `completedSuccess`、`completedInterrupted` 和 `failed`。提示完成通过输入的 `sourceCommandId` 或 `turnId` 关联，不能归因给下一条任意终态记录。一个回复可以包含多条助手文本行。权限与提问通过 `state.pendingInteractions` 表达，初始快照也可能包含待处理项。客户端向 `resolveInteraction` 回传服务端原始选项编号及结构化答案。

历史通过 `conversationRowsRangeV4` 按游标向前读取，每次最多 200 行。一次跨页读取须保持相同的日志代次和事件序号，记录发生变化时会提示重新加载。ACP 先记录每页游标，然后从最早一页开始按时间正序回放，每页通知发送完成后才读取下一页。TUI 恢复时先显示最近 400 行，用户可用 `/older` 按需载入更早记录。3.17.2 的旧式 `readSessionMessages` 和 `readSessionEvents` 存在结构偏差，因此不用于对话回放。关闭前未发送的空草稿可能不会持久化。

会话关闭调用服务端 `closeSession` 生命周期，由服务端冻结新输入、暂停目标、停止执行并释放 MCP 和应用资源。`stopSessionRuntime` 可在不打开冷会话的情况下释放已有 runtime。历史保留，`deleteSession` 是独立的软删除操作。一个服务进程可承载多个工作区，关闭会话不等同退出整个进程，也不保证 RSS 即刻下降。绝不为关闭单个会话而调用可能影响共享工作区的 `disposeWorkspace`。

客户端只在 TUI 用户执行 `/mcp` 时查询 MCP 状态。空闲启动不调用该接口，因为部分服务端会由此启动工作区配置的外部进程。所有投影消费方通过共享的 server-client 获取权威快照，不自行访问传输层。

边界包括：不支持的 wire 版本会明确拒绝；工作区 hook 信任审查和掩码敏感输入需要桌面端的设置与输入界面；expert 工作流没有对应的 server RPC 入口。本客户端不重新实现模型执行或本地工具运行器。
