export interface ServerRemoteInfo {
  serverId: string;
  version: string;
  protocolVersion: number;
  authRequired: boolean;
  compatibility: unknown;
  capabilities?: Record<string, unknown>;
}

/**
 * GET /api/server-info — returns version/protocol info even when auth is required.
 * Used as the pre-flight compatibility check before opening the websocket.
 */
export async function fetchServerInfo(
  host: string,
  port: number,
  ingressToken?: string,
): Promise<ServerRemoteInfo> {
  const headers: Record<string, string> = {};
  if (ingressToken) headers["authorization"] = `Bearer ${ingressToken}`;
  const response = await fetch(`http://${host}:${port}/api/server-info`, { headers, signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    throw new Error(`server-info returned ${response.status}`);
  }
  return (await response.json()) as ServerRemoteInfo;
}
