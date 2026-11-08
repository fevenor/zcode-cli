import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";

export interface DiscoveredServer {
  host: string;
  port: number;
  version: string;
  pid: number;
  ingressToken: string;
  runDir: string;
  /** Installation id from ~/.zcode/server/install.json (server root). */
  installationId: string;
}

/**
 * Canonical workspace identity used by the server:
 *   remote:server:<installationId>:<absolute workspace path>
 * (Server canonicalizes incoming identities to this form — verified live.)
 */
export function canonicalWorkspaceIdentity(server: DiscoveredServer, workspacePath: string): string {
  return `remote:server:${server.installationId}:${workspacePath}`;
}

/**
 * Locate a running zcode server from its well-known run directory:
 * ~/.zcode/server/run/{status.json,ingress-token} (both maintained by server-core).
 */
export async function discoverServer(env: NodeJS.ProcessEnv = process.env): Promise<DiscoveredServer> {
  const dataBaseDir = env.ZCODE_DATA_BASE_DIR?.trim() || homedir();
  const runDir = join(dataBaseDir, ".zcode", "server", "run");

  let status: Record<string, unknown>;
  try {
    status = JSON.parse(await readFile(join(runDir, "status.json"), "utf8"));
  } catch (error) {
    throw new Error(
      `zcode server status not readable at ${runDir}/status.json (is the server running?): ${(error as Error).message}`,
    );
  }

  const state = status["state"];
  if (state !== "ready") {
    throw new Error(`zcode server at ${runDir} is not ready (state=${String(state)})`);
  }

  const host = String(status["host"] ?? "127.0.0.1");
  const port = Number(status["port"]);
  const version = String(status["version"] ?? "unknown");
  const pid = Number(status["pid"] ?? 0);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`zcode server status has invalid port: ${String(status["port"])}`);
  }

  const ingressToken = (await readFile(join(runDir, "ingress-token"), "utf8")).trim();
  if (!ingressToken) {
    throw new Error(`zcode server ingress token is empty at ${runDir}/ingress-token`);
  }

  let installationId = "";
  try {
    const install = JSON.parse(
      await readFile(join(dataBaseDir, ".zcode", "server", "install.json"), "utf8"),
    );
    installationId = String(install["installationId"] ?? "");
  } catch { /* reported below */ }
  if (!installationId) throw new Error('zcode server installationId is missing; repair the server installation');
  if (!['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::'].includes(host))
    throw new Error('This client requires a local zcode server');

  return { host: ['0.0.0.0', '::', '::1'].includes(host) ? '127.0.0.1' : host, port, version, pid, ingressToken, runDir, installationId };
}
