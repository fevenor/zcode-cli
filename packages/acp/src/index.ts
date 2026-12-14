import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, RequestError, type AgentApp, type Stream } from "@agentclientprotocol/sdk";
import { ZCodeAcpAgent, type AcpOptions } from "./agent.js";

/** Register stable ACP handlers. The fork compatibility method is explicitly parsed. */
export function createAcpApp(adapter: ZCodeAcpAgent = new ZCodeAcpAgent()): AgentApp {
  const app = agent();
  app.onConnect(connection => {
    adapter.bindConnectionSignal(connection.signal);
    adapter.notify = (method, params) => connection.client.notify(method, params);
    adapter.clientRpc = { request: (method, params, signal) => connection.client.request(method, params, { cancellationSignal: signal, stopWaitingOnCancel: true }) };
    void connection.closed.finally(() => adapter.dispose()).catch(error => console.error(`[z-cli-acp] cleanup: ${error instanceof Error ? error.message : String(error)}`));
  });
  const call = async <T>(operation: () => Promise<T>): Promise<T> => {
    try { return await operation(); }
    catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(-32001, error instanceof Error ? error.message : "Server operation failed");
    }
  };
  app.onRequest("initialize", ({ params }) => call(() => adapter.initialize(params)));
  app.onRequest("authenticate", () => { throw RequestError.invalidParams(undefined, "No ACP authentication method is configured; credentials are managed by zcode server"); });
  app.onRequest("session/new", ({ params }) => call(() => adapter.sessionNew(params)));
  app.onRequest("session/load", ({ params }) => call(() => adapter.sessionLoad(params)));
  app.onRequest("session/resume", ({ params }) => call(() => adapter.sessionResume(params)));
  app.onRequest("session/list", ({ params }) => call(() => adapter.sessionList(params)));
  app.onRequest("session/close", ({ params }) => call(() => adapter.sessionClose(params)));
  app.onRequest("session/delete", ({ params }) => call(() => adapter.sessionDelete(params)));
  app.onRequest("session/set_mode", ({ params }) => call(() => adapter.sessionSetMode(params)));
  app.onRequest("session/set_config_option", ({ params }) => call(() => adapter.sessionSetConfigOption(params)));
  app.onRequest("session/prompt", ({ params, signal }) => call(() => adapter.sessionPrompt(params, signal)));
  app.onNotification("session/cancel", ({ params }) => call(() => adapter.sessionCancel(params)));
  const object = (params: unknown): Record<string, any> => {
    if (params === undefined) return {};
    if (!params || typeof params !== "object" || Array.isArray(params)) throw RequestError.invalidParams(undefined, "Expected an object");
    return params as Record<string, any>;
  };
  app.onRequest("_zcode/list_models", object, () => call(() => adapter.listModels()));
  app.onRequest("_zcode/fork_session", object, ({ params }) => call(() => adapter.sessionFork(params)));
  // Compatibility with ACP clients implementing the draft session/fork method.
  app.onRequest("session/fork", object, ({ params }) => call(() => adapter.sessionFork(params)));
  return app;
}

/** Resolve only after EOF/signal cleanup; stdout contains SDK-generated NDJSON only. */
export async function runAcpAgent(options: AcpOptions = {}): Promise<void> {
  const adapter = new ZCodeAcpAgent(options);
  const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)) as Stream;
  const connection = createAcpApp(adapter).connect(stream);
  const stop = () => connection.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try { await connection.closed; }
  finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await adapter.dispose();
  }
}

export { ZCodeAcpAgent } from "./agent.js";
export type { AcpOptions, AcpCore, AcpSession } from "./agent.js";
