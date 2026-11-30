import { describe, expect, it } from "vitest";
import { fromWireEvent, toWireEvent } from "./bot-protocol";

describe("audio wire events", () => {
  it("round-trips PCM without sharing the original buffer", () => {
    const pcm = new Int16Array([1, -2, 300, -32768, 32767]);
    const wire = toWireEvent({
      type: "audio",
      chunk: { pcm, sampleRate: 16000, startMs: 250 },
    });
    expect(wire.type).toBe("audio");
    if (wire.type !== "audio") return;
    const back = fromWireEvent(wire);
    if (back.type !== "audio") throw new Error("expected audio");
    expect(Array.from(back.chunk.pcm)).toEqual(Array.from(pcm));
    expect(back.chunk.sampleRate).toBe(16000);
    expect(back.chunk.startMs).toBe(250);
    back.chunk.pcm[0] = 99;
    expect(pcm[0]).toBe(1);
  });
});
