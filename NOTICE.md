# Notices

The source under packages/@zcode/*/src and packages/rpc/src is derived from the ZCode official source snapshot a9fe401e, licensed under Apache-2.0 (see LICENSE). RPC package metadata was renamed to @zcode-cli/rpc. Workspace package manifests and local build settings differ from upstream.

The official TUI is adapted at build time by packages/tui/patches/official-tui-host.patch; its README describes the changes. The copied upstream source remains unchanged in Git. The client core, TUI host, ACP adapter, CLI and build/validation utilities were developed in this repository.

Production dependencies retain their own package licenses. The Linux executable contains Node.js and the installed production dependency graph. See the extracted distribution's dependency license files and Node's bundled license information.
