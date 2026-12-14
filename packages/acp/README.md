# ACP 适配器

编辑器配置的 `command` 指向已安装的 `z-cli` 绝对路径，`args` 使用 `["acp"]`。适配器通过 `@agentclientprotocol/sdk` 的稳定入口实现 ACP v1。标准输入和输出每行传输一个 JSON 对象。连接、命令和会话状态由共享客户端管理，模型调用、工具执行、外部工具进程和凭据由 ZCode 服务端管理。

## 会话与任务

- `initialize` 使用协议版本 1 并声明编辑器能力。返回的 `agentCapabilities` 说明可用操作和内容类型，`_meta.zcode.extensions` 说明可选扩展。
- `session/new` 新建会话，`session/list` 列出会话。`session/load` 正序回放用户输入、回复、推理和工具记录。`session/resume` 直接接收后续更新，适用于本地已有历史的编辑器。
- `session/prompt` 提交输入。同一会话同时只允许一个待完成请求。`session/cancel` 显式取消任务，排队输入按归属删除，已开始的任务等待服务端终态。
- 通用请求取消在提交前可中止资源读取和上传。提交后需通过 `session/cancel` 停止任务。断开连接时停止本地读取和订阅，已提交的远端任务可以继续执行。尚未回答的问题会留在服务端，重新加载或恢复会话后可以接手。嵌入式调用方应等待 `runAcpAgent(options)` 完成断连清理。
- `session/close` 请求服务端停止任务并释放会话运行实例，保留已持久化历史。`session/delete` 单独请求删除历史。
- `session/update` 中，同一行的增量共享消息编号。实时回显过滤本编辑器提交的输入，其他客户端的输入仍可见。历史回放逐页等待发送完成。通知积压上限为 4096 条或 16 MiB，超限会报告传输错误并拒绝新输入。此时仍可显式关闭会话，继续使用需重新连接。

## 模型与模式

从创建、加载或恢复会话返回的 `configOptions` 读取每项的 `id`、`type`、`currentValue` 和 `options`。使用选项提供的 `value` 请求变更，界面展示 `name`。模型标识由分别经 `encodeURIComponent` 编码的提供方和模型名用 `/` 拼接。配置项包括 `mode`、`model` 和模型支持的 `reasoning_effort`。

选择推理档位时，仅在当前选项包含 `low` 时发送以下请求。

```json
{"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{"sessionId":"<会话编号>","configId":"reasoning_effort","value":"low"}}
```

服务端快照确认变更后返回完整选项列表。编辑器应整体更新缓存，也应处理 `config_option_update` 通知。更换模型可能改变可用推理档位。旧版 `session/set_mode` 和 `modes.availableModes` 保持同步。计划模式由 `config.planEnabled` 决定，权限策略独立生效。

`available_commands_update` 公布 `/compact` 和 `/status`。前者等待本次手动压缩完成，后者显示当前配置。启动参数见 `z-cli acp --help`，模型目录由服务端提供。

## 资源与交互

支持文本、资源链接、内嵌文本资源和 Base64 图片。编辑器声明读取能力后，文件链接通过 `fs/read_text_file` 读取，可保留尚未保存的内容。否则将完整 URI 和文件路径交给服务端解析。附件经服务端上传，音频输入会被拒绝。

MCP 外部工具支持标准输入输出、HTTP 和 SSE，配置按会话传给服务端。标准输入输出命令须为绝对路径，参数和环境条目原样传递，不经 Shell 求值。附加目录须为绝对路径，恢复时省略该字段保留原配置，显式传入空数组则清空。

权限请求保留服务端选项编号，区分单次允许、持续允许和拒绝。没有等价 ACP 权限类型的自定义提权选项不能作为普通授权。编辑器声明 `elicitation.form` 后，提问通过 `elicitation/create` 表单发送，多题、多选和自由文本映射到服务端 `answer.content`。没有可用输入方式时，适配器会解释原因并拒绝请求。工作区钩子信任审核需要专用界面，适配器不会自动授权。

## 扩展与验证

- `_zcode/list_models {}` 在初始化后返回模型目录。
- `_zcode/fork_session` 使用 `sessionId` 和 `cwd` 分叉，可选 `mcpServers`、`additionalDirectories` 和 `_meta.zcode.rowId`。兼容草案方法 `session/fork`，不将其声明为稳定能力。
- 声明 `clientCapabilities._meta.zcode.requestInput` 为真的客户端可在标准表单不足时接收 `_zcode/request_input`。请求包含会话编号和交互对象，响应的 `action` 取 `accept`、`decline` 或 `cancel`，可带 `optionId`、`freeText`、`content`。敏感字段要求客户端提供适当的掩码输入。

离线合成测试见 `scripts/tests/acp.test.mjs`。真实验证脚本 `scripts/tests/live-acp.mjs` 只在隔离工作区运行，`--exercise` 会调用模型，`--mcp` 使用本地合成工具，`--fork` 会临时占用第二个会话。报告只保留步骤、状态和清理结果，不保存提示词或回复内容。默认使用 Start Plan 的 GLM-5.3-Flash 低推理档位。`--provider` 仅用于明确授权的临时验证，不改变默认配置。资源约束见项目根目录 `AGENTS.md`。
