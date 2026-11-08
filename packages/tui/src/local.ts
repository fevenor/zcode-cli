import { execFile, spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { TuiListWorkspacePathSuggestions, TuiReadClipboardImage, TuiWriteClipboardText } from "@zcode/tui";

export const runFile = promisify(execFile);

/** Bound recursion and omit generated/private metadata from @ suggestions. */
export function workspacePathSuggestions(cwd: string): TuiListWorkspacePathSuggestions {
  return async ({ token, limit = 60, abortSignal }) => {
    const needle = token.replace(/^@/, "").replace(/^\.\//, "").toLowerCase();
    const items: Array<{ kind: "file" | "directory"; path: string }> = [];
    const queue = [""];
    let visited = 0, truncated = false;
    while (queue.length && items.length < limit && visited < 5000) {
      abortSignal?.throwIfAborted();
      const directory = queue.shift()!;
      const entries = await readdir(path.join(cwd, directory), { withFileTypes: true }).catch(() => []);
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        visited++;
        if ([".git", "node_modules", "dist", ".cache", ".aws", ".codex", ".env"].includes(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;
        const relative = path.join(directory, entry.name);
        if (relative.toLowerCase().includes(needle)) items.push({ kind: entry.isDirectory() ? "directory" : "file", path: relative });
        if (entry.isDirectory() && directory.split(path.sep).length < 7) queue.push(relative);
        if (items.length >= limit) { truncated = true; break; }
      }
    }
    return { items, truncated: truncated || queue.length > 0 || visited >= 5000 };
  };
}

function pipeCommand(command: string, args: string[], data: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => { child.kill(); reject(new Error("Clipboard command timed out")); }, 2500);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("exit", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)); });
    child.stdin.on("error", () => {});
    child.stdin.end(data);
  });
}

export function clipboardWriter(stdout: NodeJS.WriteStream): TuiWriteClipboardText {
  return async text => {
    const commands: Array<[string, string[]]> = process.platform === "darwin" ? [["pbcopy", []]] : process.platform === "win32" ? [["clip", []]] : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
    for (const [command, args] of commands) { try { await pipeCommand(command, args, text); return; } catch { /* Try the next installed clipboard backend. */ } }
    if (!stdout.isTTY) throw new Error("没有可用的系统剪贴板或交互终端。");
    // OSC 52 supports SSH terminals without a desktop clipboard process.
    const sequence = `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
    stdout.write(process.env.TMUX ? `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : sequence);
  };
}

export const readClipboardImage: TuiReadClipboardImage = async ({ abortSignal } = {}) => {
  for (const [command, args] of [["wl-paste", ["--no-newline", "--type", "image/png"]], ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]]] as Array<[string, string[]]>) {
    try {
      const { stdout } = await runFile(command, args, { encoding: "buffer", timeout: 2500, maxBuffer: 20 * 1024 * 1024, signal: abortSignal });
      if (stdout.length && stdout.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { dataUrl: `data:image/png;base64,${stdout.toString("base64")}`, mediaType: "image/png", sizeBytes: stdout.length };
    } catch (error) { if (abortSignal?.aborted) throw error; }
  }
  return null;
};
