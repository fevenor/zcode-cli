import { isAbsolute, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { RequestError, type ContentBlock, type ClientCapabilities, type McpServer } from "@agentclientprotocol/sdk";
import type { PromptInput, ProtocolObject, Attachment } from "@zcode-cli/server-client";

export interface ClientRequests {
  request(method: string, params: unknown, signal?: AbortSignal): Promise<any>;
}
export interface UploadSession {
  id: string;
  upload(input: { data: Uint8Array; mime: string; fileName: string }, signal?: AbortSignal): Promise<Attachment>;
}

export function absolutePath(path: unknown, field = "cwd"): string {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw RequestError.invalidParams(undefined, `${field} must be an absolute path`);
  return path;
}

export function mcpServers(servers: McpServer[] = [], cwd?: string): ProtocolObject[] {
  if (!Array.isArray(servers)) throw RequestError.invalidParams(undefined, "mcpServers must be an array");
  const names = new Set<string>();
  return servers.map(server => {
    if (!server || typeof server !== "object" || typeof server.name !== "string" || !server.name.trim() || names.has(server.name)) throw RequestError.invalidParams(undefined, "MCP server names must be nonempty and unique");
    names.add(server.name);
    if ("command" in server) {
      absolutePath(server.command, "mcpServers.command");
      if (!Array.isArray(server.args) || server.args.some(arg => typeof arg !== "string")) throw RequestError.invalidParams(undefined, "MCP args must be strings");
      validateEntries(server.env);
      return { name: server.name, command: server.command, args: server.args, env: server.env.map(({ name, value }) => ({ name, value })), ...(cwd ? { cwd } : {}), isolation: "session" };
    }
    if (server.type !== "http" && server.type !== "sse") throw RequestError.invalidParams(undefined, "Unsupported MCP transport");
    validateEntries(server.headers);
    let url: URL;
    try { url = new URL(server.url); } catch { throw RequestError.invalidParams(undefined, "Invalid MCP URL"); }
    if (!["http:", "https:"].includes(url.protocol)) throw RequestError.invalidParams(undefined, "MCP URL must use HTTP or HTTPS");
    return { name: server.name, type: server.type, url: server.url, headers: server.headers.map(({ name, value }) => ({ name, value })), isolation: "session" };
  });
}

function decodeBase64(data: string): Uint8Array {
  if (typeof data !== "string" || data.length > 48 * 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
    throw RequestError.invalidParams(undefined, "Attachment must be valid base64 and smaller than 32 MiB");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > 32 * 1024 * 1024) throw RequestError.invalidParams(undefined, "Attachment exceeds 32 MiB");
  return bytes;
}

export async function promptInput(blocks: ContentBlock[], session: UploadSession, capabilities: ClientCapabilities, client: ClientRequests, signal?: AbortSignal): Promise<PromptInput> {
  const text: string[] = [];
  const attachments: Attachment[] = [];
  // Validate every block before performing uploads or reading client files.
  for (const block of blocks) {
    if (!["text", "resource_link", "resource", "image"].includes(block.type)) throw RequestError.invalidParams(undefined, `Unsupported prompt content: ${block.type}`);
    if (block.type === "image") {
      if (!block.mimeType.startsWith("image/")) throw RequestError.invalidParams(undefined, "Image MIME type required");
      decodeBase64(block.data);
    }
    if (block.type === "resource" && "blob" in block.resource) decodeBase64(block.resource.blob);
  }
  for (const block of blocks) {
    signal?.throwIfAborted();
    if (block.type === "text") text.push(block.text);
    else if (block.type === "resource_link") {
      let path: string | undefined;
      if (block.uri.startsWith("file:")) {
        try { path = fileURLToPath(block.uri); } catch { throw RequestError.invalidParams(undefined, "Invalid file resource URI"); }
      }
      if (path && capabilities.fs?.readTextFile) {
        const response = await client.request("fs/read_text_file", { sessionId: session.id, path }, signal);
        if (typeof response?.content !== "string") throw RequestError.invalidParams(undefined, "Client returned invalid file content");
        text.push(`<resource uri=${JSON.stringify(block.uri)} name=${JSON.stringify(block.name)}>\n${response.content}\n</resource>`);
      } else {
        // Keep the full URI and path, allowing the server's tools to resolve the reference.
        text.push(`Referenced resource: ${block.name}\nURI: ${block.uri}${path ? `\nFile: ${path}` : ""}${block.description ? `\n${block.description}` : ""}`);
      }
    } else if (block.type === "resource") {
      if ("text" in block.resource) text.push(`<resource uri=${JSON.stringify(block.resource.uri)}>\n${block.resource.text}\n</resource>`);
      else attachments.push(await session.upload({ data: decodeBase64(block.resource.blob), mime: block.resource.mimeType ?? "application/octet-stream", fileName: safeName(block.resource.uri, "resource.bin") }, signal));
    } else if (block.type === "image") {
      const ext = block.mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "img";
      attachments.push(await session.upload({ data: decodeBase64(block.data), mime: block.mimeType, fileName: `image-${attachments.length + 1}.${ext}` }, signal));
    }
  }
  if (!text.some(t => t.trim()) && !attachments.length) throw RequestError.invalidParams(undefined, "Prompt is empty");
  return { text: text.join("\n\n"), ...(attachments.length ? { attachments } : {}) };
}
function safeName(uri: string, fallback: string): string {
  try { return basename(new URL(uri).pathname) || fallback; } catch { return fallback; }
}

function validateEntries(entries: unknown): void {
  if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry.name !== "string" || typeof entry.value !== "string")) throw RequestError.invalidParams(undefined, "MCP environment/header entries must have string names and values");
}
