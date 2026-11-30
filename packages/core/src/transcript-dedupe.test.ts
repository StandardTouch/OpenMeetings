import { afterEach, describe, expect, it, vi } from "vitest";
import { TranscriptDeduper, textsMatch } from "./transcript-dedupe";
import type { TranscriptSegment } from "./types";

function segment(
  overrides: Partial<TranscriptSegment> & Pick<TranscriptSegment, "source" | "text">,
): TranscriptSegment {
  return {
    id: overrides.id ?? `${overrides.source}-1`,
    speaker: overrides.speaker ?? "unknown",
    text: overrides.text,
    startMs: overrides.startMs ?? 0,
    endMs: overrides.endMs ?? 4000,
    source: overrides.source,
    ...(overrides.partial ? { partial: true } : {}),
    ...(overrides.language ? { language: overrides.language } : {}),
  };
}

describe("textsMatch", () => {
  it("matches a caption contained in a longer audio window and ignores another language", () => {
    expect(textsMatch("launch in December", "Then it is decided we launch in December.")).toBe(
      true,
    );
    expect(textsMatch("we launch in December", "ديسمبر میں لانچ کریں")).toBe(false);
  });
});

describe("TranscriptDeduper", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps audio text and the caption speaker when they are the same utterance", () => {
    const kept: TranscriptSegment[] = [];
    const deduper = new TranscriptDeduper((segment, kind) => {
      if (kind === "keep") kept.push(segment);
    });
    deduper.accept(
      segment({
        id: "cap-1",
        source: "captions",
        speaker: "Yaseen",
        text: "We should launch in December.",
      }),
    );
    deduper.accept(
      segment({
        id: "stt-1",
        source: "stt",
        text: "We should launch in December.",
        language: "en",
      }),
    );
    expect(kept).toMatchObject([
      { id: "cap-1", speaker: "Yaseen", text: "We should launch in December.", source: "stt" },
    ]);
  });

  it("drops a caption that repeats audio already stored", () => {
    const events: { kind: string; id: string }[] = [];
    const deduper = new TranscriptDeduper((segment, kind) => {
      events.push({ kind, id: segment.id });
    });
    deduper.accept(segment({ id: "stt-1", source: "stt", text: "The budget is approved." }));
    deduper.accept(
      segment({
        id: "cap-1",
        source: "captions",
        speaker: "Zahed",
        text: "The budget is approved.",
      }),
    );
    expect(events).toEqual([
      { kind: "keep", id: "stt-1" },
      { kind: "drop", id: "cap-1" },
    ]);
  });

  it("keeps per-speaker captions when one audio window matches several of them", () => {
    vi.useFakeTimers();
    const kept: TranscriptSegment[] = [];
    const deduper = new TranscriptDeduper((segment, kind) => {
      if (kind === "keep") kept.push(segment);
    });
    deduper.accept(
      segment({ id: "cap-a", source: "captions", speaker: "Yaseen", text: "Let's ship the bot." }),
    );
    deduper.accept(
      segment({
        id: "cap-b",
        source: "captions",
        speaker: "Zahed",
        text: "And announce it on Friday.",
        startMs: 2000,
        endMs: 5000,
      }),
    );
    deduper.accept(
      segment({
        id: "stt-mix",
        source: "stt",
        text: "Let's ship the bot. And announce it on Friday.",
        endMs: 8000,
      }),
    );
    expect(kept.map((segment) => segment.id)).toEqual(["cap-a", "cap-b"]);
    expect(kept.map((segment) => segment.speaker)).toEqual(["Yaseen", "Zahed"]);
  });

  it("keeps an audio transcript and a caption when the wording is in different languages", () => {
    vi.useFakeTimers();
    const kept: TranscriptSegment[] = [];
    const deduper = new TranscriptDeduper(
      (segment, kind) => {
        if (kind === "keep") kept.push(segment);
      },
      { holdMs: 1000 },
    );
    deduper.accept(
      segment({
        id: "cap-en",
        source: "captions",
        speaker: "Zahed",
        text: "We will start next week",
      }),
    );
    deduper.accept(
      segment({ id: "stt-ur", source: "stt", text: "اگلے ہفتے شروع کریں گے", language: "ur" }),
    );
    expect(kept.map((item) => item.id)).toEqual(["stt-ur"]);
    vi.advanceTimersByTime(1000);
    expect(kept.map((item) => item.id)).toEqual(["stt-ur", "cap-en"]);
  });

  it("forwards caption-only meetings immediately", () => {
    const kept: TranscriptSegment[] = [];
    const deduper = new TranscriptDeduper(
      (segment, kind) => {
        if (kind === "keep") kept.push(segment);
      },
      { enabled: false },
    );
    deduper.accept(segment({ source: "captions", text: "Hello", partial: true, speaker: "A" }));
    deduper.accept(segment({ source: "captions", text: "Hello there", speaker: "A" }));
    expect(kept).toHaveLength(2);
  });
});
