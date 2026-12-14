# 官方组件适配补丁

官方终端组件来自 `zcode-official` 提交 `a9fe401e` 的 `apps/zcode-cli/packages/tui/src/`。仓库内的上游源码副本保持原样。

- `official-tui-host.patch` 接入正常退出、会话忙闲、取消和审批回调，保留工具输出、上下文用量与主题，按服务端行号去重用户消息。工作流审批遵守服务端请求，问答支持自由文本，模式选择包含编辑模式。消息使用稳定编号，Markdown 样式按主题复用，语法高亮缓存按条目数和字符数限制。
- `official-protocol.patch` 为共享协议增加受管工作树创建标记的结构校验。会话投影和命令仍由共享客户端负责。

从仓库根目录依次运行 `pnpm build` 和 `pnpm test`。脚本通过 `scripts/with-vendor-patch.mjs` 调用系统的 `patch` 先试贴，再临时应用补丁，执行结束时在 `finally` 中逆序还原。两个命令会临时改动同一组文件，应顺序执行。

更新视图适配时先修改 `generate.py`，再于未打补丁的工作区运行 `uv run --no-project packages/tui/patches/generate.py` 重新生成视图补丁。协议补丁独立维护。发行包必须使用重新构建的组件。
