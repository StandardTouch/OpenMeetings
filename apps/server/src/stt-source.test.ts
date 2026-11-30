import type { CaptureEvent, CaptureSource, SttEngine } from "@open-meetings/core";
import { describe, expect, it } from "vitest";
import { withStt } from "./stt-source";

function tone(samples: number): Int16Array {
  const pcm = new Int16Array(samples);
  for (let i = 0; i < pcm.length; i++) pcm[i] = i % 2 === 0 ? 5000 : -5000;
  return pcm;
}

function source(events: CaptureEvent[]): CaptureSource {
  return {
    id: "fake",
    async *start() {
      yield* events;
    },
    async stop() {},
  };
}

describe("withStt", () => {
  it("skips silence, does not force a language, and still forwards captions", async () => {
    const calls: { language?: string; seconds: number }[] = [];
    const stt: SttEngine = {
      model: "whisper",
      async transcribe(chunk, opts) {
        calls.push({
          ...(opts?.language ? { language: opts.language } : {}),
          seconds: chunk.pcm.length / chunk.sampleRate,
        });
        return [
          {
            id: "stt-1",
            speaker: "unknown",
            text: "hello",
            startMs: chunk.startMs,
            endMs: chunk.startMs + Math.round((chunk.pcm.length / chunk.sampleRate) * 1000),
            source: "stt",
            language: "ur",
          },
        ];
      },
    };
    const caption: CaptureEvent = {
      type: "transcript",
      segment: {
        id: "cap-1",
        speaker: "Yaseen",
        text: "hello",
        startMs: 0,
        endMs: 1000,
        source: "captions",
      },
    };
    const audio: CaptureEvent[] = [
      { type: "audio", chunk: { pcm: new Int16Array(16_000), sampleRate: 16_000, startMs: 0 } },
      ...Array.from({ length: 8 }, (_, index) => ({
        type: "audio" as const,
        chunk: { pcm: tone(16_000), sampleRate: 16_000, startMs: (index + 1) * 1000 },
      })),
    ];
    const seen: CaptureEvent[] = [];
    for await (const event of withStt(source([caption, ...audio]), stt).start({
      id: "m",
      platform: "meet",
    })) {
      seen.push(event);
    }
    expect(calls).toEqual([{ seconds: 8 }]);
    expect(
      seen.map((event) => (event.type === "transcript" ? event.segment.source : event.type)),
    ).toEqual(["captions", "stt"]);
    expect(seen[1]).toMatchObject({ type: "transcript", segment: { language: "ur" } });
  });

  it("flushes speech early when a pause arrives", async () => {
    const seconds: number[] = [];
    const stt: SttEngine = {
      model: "whisper",
      async transcribe(chunk) {
        seconds.push(chunk.pcm.length / chunk.sampleRate);
        return [];
      },
    };
    const events: CaptureEvent[] = [
      { type: "audio", chunk: { pcm: tone(16_000), sampleRate: 16_000, startMs: 0 } },
      { type: "audio", chunk: { pcm: tone(16_000), sampleRate: 16_000, startMs: 1000 } },
      { type: "audio", chunk: { pcm: new Int16Array(16_000), sampleRate: 16_000, startMs: 2000 } },
      { type: "audio", chunk: { pcm: tone(16_000), sampleRate: 16_000, startMs: 3000 } },
    ];
    for await (const _event of withStt(source(events), stt).start({ id: "m", platform: "meet" })) {
      // drain
    }
    expect(seconds).toEqual([2, 1]);
  });
});
