import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { BotJoinOptions, CaptureSource } from "@open-meetings/core";
import { AsyncQueue, type CaptureEvent } from "@open-meetings/core";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { BotWorker } from "./worker";

const OPTIONS: BotJoinOptions = {
  displayName: "StandardTouch Meeting Assistant",
  headless: true,
  captureAudio: true,
  admissionTimeoutSec: 30,
};

describe("BotWorker", () => {
  const workers: BotWorker[] = [];
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.close()));
  });

  it("reconnects after the server drops the socket", async () => {
    const http = createServer();
    const wss = new WebSocketServer({ server: http, path: "/bot" });
    let hellos = 0;
    wss.on("connection", (socket) => {
      socket.on("message", (data) => {
        const message = JSON.parse(String(data)) as { type: string };
        if (message.type !== "hello") return;
        hellos += 1;
        if (hellos === 1) socket.close();
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as AddressInfo).port;
    const worker = new BotWorker({
      url: `ws://127.0.0.1:${port}/bot`,
      token: "secret",
      platforms: {},
      reconnectMs: 20,
    });
    workers.push(worker);
    worker.connect();
    await expect.poll(() => hellos).toBe(2);
    await worker.close();
    wss.close();
    await new Promise((resolve) => http.close(resolve));
  });

  it("stops the first browser when the same session is joined twice", async () => {
    const http = createServer();
    const wss = new WebSocketServer({ server: http, path: "/bot" });
    let starts = 0;
    let stops = 0;
    const factory = (): CaptureSource => {
      starts += 1;
      const queue = new AsyncQueue<CaptureEvent>();
      return {
        id: "meet-bot",
        async *start() {
          yield* queue;
        },
        async stop() {
          stops += 1;
          queue.close();
        },
      };
    };
    wss.on("connection", (socket) => {
      socket.on("message", (data) => {
        const message = JSON.parse(String(data)) as { type: string };
        if (message.type !== "hello") return;
        const join = {
          type: "join",
          sessionId: "same",
          meeting: { id: "m", platform: "meet" },
          options: OPTIONS,
        };
        socket.send(JSON.stringify(join));
        socket.send(JSON.stringify(join));
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as AddressInfo).port;
    const worker = new BotWorker({
      url: `ws://127.0.0.1:${port}/bot`,
      token: "secret",
      platforms: { meet: factory },
      reconnectMs: 0,
    });
    workers.push(worker);
    worker.connect();
    await expect.poll(() => starts).toBe(2);
    await expect.poll(() => stops).toBeGreaterThan(0);
    await worker.close();
    expect(stops).toBe(2);
    wss.close();
    await new Promise((resolve) => http.close(resolve));
  });
});
