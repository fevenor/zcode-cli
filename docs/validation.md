# 重构验证（2026-11-08）

验证目标为本机 Linux x86-64、zcode server 3.17.2。只在测试创建的隔离目录操作；模型调用固定 Start Plan GLM-5.3-Flash，low 档。后续验证默认最多一个活动模型会话。

- 全工作区 TypeScript 和 TUI bundle 构建通过；vendor 补丁构建后恢复原件。
- 9 项会话内核测试、25 项 TUI host 测试、18 项 ACP SDK 测试通过。覆盖初始帧先于 ACK、行增量与缺口恢复、终态先于 ACK、取消、会话隔离、命令分派、稳定选择、模式与独立 plan、审批/问答、工具结果、附件、配置与生命周期。
- 官方视图补丁的 6 项集成断言通过，覆盖权限不旁路、自由文本问答、工具输出、edit 模式、服务端用户消息去重及运行状态。
- 真 server 内核验证通过模式切换、推理档位确认、分块上传、文本输出和完整历史。
- ACP 源码产物 18 步真实验证通过，包含 fork。最终 ELF 产物另跑 17 步单会话验证：initialize/new、选型/档位、四种模式、list、编辑器资源读取、AskUserQuestion/elicitation、真实 MCP tools/call、cancel、close/load/resume。stdout 均为合法 ACP JSON，EOF exit 0。
- ELF 在 PTY 启动、显示帮助、显示真实模型列表、正常退出均通过。完整视觉/键盘体验仍由用户人工验收。
- 实际审批工具本轮未触发人工 permission；协议路径有 SDK 测试，不把普通文件自动获准当作人工审批实测。
- 验证结束通过 server 关闭/删除自建会话、软删测试项目；遗留专属工作区进程经过 runtime identity 与 cwd 双重核对后平滑释放。未关闭其他工作区。

`tmp/validation/` 和 `tmp/audit/2026-11-08/` 保存本机详细结果，不提交 Git。产物 hash、Node 版本和平台信息位于 `dist/build-info.json`，运行依赖与 Node 许可证随产物保存。最后的重新打包仅补入 Node 许可证，不改变已完成 ACP/PTY 验证的应用代码。

明确限制见 README 和各适配器说明：桌面 Hook 审阅/敏感输入、无 server 入口的 expert、空 deferred 草稿持久化，以及未验证的平台。
