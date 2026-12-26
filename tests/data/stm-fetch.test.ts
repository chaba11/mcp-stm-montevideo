import { afterEach, describe, expect, it, vi } from "vitest";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { raceConnect, stmFetch } from "../../src/data/stm-fetch.js";

let server: http.Server | undefined;

/** Serve plain HTTP locally and send stmFetch's HTTPS requests there. */
async function serve(handler: http.RequestListener) {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  vi.spyOn(https, "request").mockImplementation(((url: string, options: object, cb: never) =>
    http.request(`http://127.0.0.1:${port}${new URL(url).pathname}`, { ...options, agent: undefined }, cb)) as never);
}

afterEach(() => {
  vi.restoreAllMocks();
  server?.close();
  server = undefined;
});

describe("stmFetch", () => {
  it("sends method, headers and body, and parses UTF-8 JSON", async () => {
    await serve((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => res.end(JSON.stringify({ body, method: req.method, auth: req.headers.authorization, dest: "GÉANT" })));
    });
    const res = await stmFetch("https://stm.test/token", { method: "POST", headers: { Authorization: "Bearer x" }, body: "a=1" });
    expect(res.ok).toBe(true);
    expect(await res.json()).toEqual({ body: "a=1", method: "POST", auth: "Bearer x", dest: "GÉANT" });
  });

  it("reports HTTP errors through ok and status", async () => {
    await serve((_req, res) => res.writeHead(429).end("Usage limit exceeded"));
    const res = await stmFetch("https://stm.test/buses");
    expect([res.ok, res.status]).toEqual([false, 429]);
    await expect(res.json()).rejects.toThrow("Usage limit");
  });

  it("rejects when the connection fails", async () => {
    await serve((req) => req.socket.destroy());
    await expect(stmFetch("https://stm.test/buses")).rejects.toThrow();
  });
});

describe("raceConnect", () => {
  const lookupReturns = (...addresses: string[]) =>
    vi.spyOn(dns, "lookup").mockImplementation(((_h: string, _o: object, cb: (e: null, r: object[]) => void) =>
      cb(null, addresses.map((address) => ({ address, family: 4 })))) as never);

  it("tries again quickly when attempts get no answer, and drops the losers", async () => {
    await serve((_req, res) => res.end());
    const { port } = server!.address() as AddressInfo;
    lookupReturns("127.0.0.1");
    const dead = [new net.Socket(), new net.Socket()]; // never connect
    const connect = vi.spyOn(net, "connect");
    dead.forEach((socket) => connect.mockImplementationOnce((() => socket) as never));

    const start = Date.now();
    const socket = await raceConnect("stm.test", port);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(Date.now() - start).toBeLessThan(950);
    expect(dead.every((s) => s.destroyed)).toBe(true);
    expect(socket.destroyed).toBe(false);
    socket.destroy();
  });

  it("alternates addresses and rejects once every attempt has failed", async () => {
    vi.useFakeTimers();
    try {
      lookupReturns("10.0.0.1", "10.0.0.2");
      const connect = vi.spyOn(net, "connect").mockImplementation((() => {
        const socket = new net.Socket();
        queueMicrotask(() => socket.emit("error", new Error("ECONNREFUSED")));
        return socket;
      }) as never);
      const result = expect(raceConnect("stm.test", 443)).rejects.toThrow("ECONNREFUSED");
      await vi.advanceTimersByTimeAsync(3000);
      await result;
      expect(connect.mock.calls.map(([o]) => (o as unknown as { host: string }).host).slice(0, 3)).toEqual(["10.0.0.1", "10.0.0.2", "10.0.0.1"]);
      expect(connect).toHaveBeenCalledTimes(8);
    } finally {
      vi.useRealTimers();
    }
  });
});
