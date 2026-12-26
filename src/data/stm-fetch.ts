/**
 * Minimal fetch for the STM real-time API.
 *
 * Its servers drop a large share of connection attempts, and the OS only retries after
 * 1, 3 and 7 seconds. Starting another attempt every 300 ms and keeping the first that
 * connects brings that wait down to about a second. (Node's autoSelectFamily can't do
 * this: it tries each address only once.)
 */
import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";

const ATTEMPT_INTERVAL_MS = 300;
const MAX_ATTEMPTS = 8;
const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;

/** Open a TCP connection by racing staggered attempts across all addresses of the host. */
export async function raceConnect(host: string, port: number): Promise<net.Socket> {
  const addresses = await new Promise<dns.LookupAddress[]>((resolve, reject) =>
    dns.lookup(host, { all: true }, (err, found) => (err ? reject(err) : resolve(found)))
  );

  return new Promise((resolve, reject) => {
    const sockets: net.Socket[] = [];
    let failed = 0;

    const finish = (winner?: net.Socket, err?: Error) => {
      clearInterval(interval);
      clearTimeout(timeout);
      for (const socket of sockets) if (socket !== winner) socket.destroy();
      if (winner) resolve(winner);
      else reject(err);
    };
    const attempt = () => {
      const { address } = addresses[sockets.length % addresses.length];
      const socket = net.connect({ host: address, port });
      sockets.push(socket);
      if (sockets.length === MAX_ATTEMPTS) clearInterval(interval);
      const onError = (err: Error) => {
        if (++failed === MAX_ATTEMPTS) finish(undefined, err);
      };
      socket.on("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        finish(socket);
      });
    };

    const interval = setInterval(attempt, ATTEMPT_INTERVAL_MS);
    const timeout = setTimeout(
      () => finish(undefined, new Error(`Could not connect to ${host}`)),
      CONNECT_TIMEOUT_MS
    );
    attempt();
  });
}

class RacingAgent extends https.Agent {
  createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void
  ): undefined {
    const host = options.host ?? "";
    raceConnect(host, Number(options.port)).then(
      (socket) => callback?.(null, tls.connect({ socket, servername: host })),
      (err: Error) => callback?.(err, undefined as unknown as Duplex)
    );
  }
}

const agent = new RacingAgent({ keepAlive: true });

export function stmFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: init.method ?? "GET",
        headers: init.headers,
        agent,
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            json: async () => JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("STM API request timed out")));
    req.on("error", reject);
    req.end(init.body);
  });
}
