import WebSocket from "ws";
import {
  Emitter,
  ChannelClient,
  SocketProtocol,
  VSBuffer,
  type ISocket,
} from "@zcode-cli/rpc";
import type { DiscoveredServer } from "./discovery.js";

/** Channel names from the official registry (packages/shared/src/channels.ts). */
export const CHANNELS = {
  ZCodeAgent: "zcode-agent",
  ZCodeSession: "zcode-session",
  ModelSelection: "model-selection",
} as const;

export interface Connection {
  client: ChannelClient;
  close: () => Promise<void>;
  onClose: (listener: () => void) => () => void;
}

function wrapClientSocket(ws: WebSocket): ISocket {
  const data = new Emitter<VSBuffer>();
  const close = new Emitter<void>();
  ws.on("message", (raw) =>
    data.fire(VSBuffer.wrap(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer))),
  );
  ws.on("close", () => close.fire());
  ws.on("error", () => close.fire());
  return {
    onData: data.event,
    onClose: close.event,
    onEnd: close.event,
    write(buffer) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error("Server connection is closed");
      ws.send(buffer.buffer);
    },
    end() {
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      ws.close();
    },
  };
}

/**
 * Open the terminal-client channel connection:
 *   GET ws://host:port/ws?token=<ingress-token>
 * Server side is clientMode=web-remote-replayable (role=terminal-client) —
 * see zcode-official packages/zcode-server-cli/src/server-core/http.ts.
 */
export function connectChannelClient(server: DiscoveredServer): Promise<Connection> {
  const url = `ws://${server.host}:${server.port}/ws?token=${encodeURIComponent(server.ingressToken)}`;
  const ws = new WebSocket(url, { handshakeTimeout: 10000, maxPayload: 16 * 1024 * 1024 });

  return new Promise<Connection>((resolve, reject) => {
    const fail = (error: Error) => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      reject(error);
    };
    ws.once("open", () => {
      try {
        const socket = wrapClientSocket(ws);
        const protocol = new SocketProtocol(socket);
        const client = new ChannelClient(protocol);
        const listeners = new Set<() => void>();
        ws.once("close", () => {
          client.dispose(new Error("Server connection closed"));
          protocol.dispose();
          for (const listener of listeners) listener();
          listeners.clear();
        });
        resolve({
          client,
          onClose: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
          close: () =>
            new Promise<void>((done) => {
              if (ws.readyState === WebSocket.CLOSED) return done();
              ws.once("close", () => done());
              ws.close();
              const timer = setTimeout(() => { ws.terminate(); done(); }, 1000);
              timer.unref();
              ws.once("close", () => clearTimeout(timer));
            }),
        });
      } catch (error) {
        fail(error as Error);
      }
    });
    ws.once("error", fail);
    ws.once("unexpected-response", (_req, res) =>
      fail(new Error(`ws upgrade rejected with ${res.statusCode}`)),
    );
  });
}
