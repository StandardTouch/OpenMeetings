import type { TranscriptSegment } from "./types";

export type DeduperKind = "keep" | "drop";

export type TranscriptDeduperOptions = {
  /** When false, every segment is forwarded. Used when captions are the only source. */
  enabled?: boolean;
  /** How long a caption final waits for an audio transcript of the same utterance. */
  holdMs?: number;
};

/**
 * Captions and audio transcription describe the same speech. This keeps one line:
 *
 * - One matching caption: keep the audio text (original language) and the caption's speaker.
 * - Several matching captions: keep the captions, because the audio window mixed speakers.
 * - No textual overlap, including another language: keep both.
 *
 * `drop` tells the UI to remove a live caption partial that will not be stored.
 */
export class TranscriptDeduper {
  private readonly held: TranscriptSegment[] = [];
  private readonly timers = new Map<TranscriptSegment, ReturnType<typeof setTimeout>>();
  private readonly recentStt: TranscriptSegment[] = [];
  private closed = false;

  constructor(
    private readonly emit: (segment: TranscriptSegment, kind: DeduperKind) => void,
    private readonly options: TranscriptDeduperOptions = {},
  ) {}

  accept(segment: TranscriptSegment): void {
    if (this.options.enabled === false || segment.source === "fixture") {
      this.emit(segment, "keep");
      return;
    }
    if (segment.partial) {
      this.emit(segment, "keep");
      return;
    }
    if (segment.source === "stt") {
      this.onStt(segment);
      return;
    }
    if (segment.source === "captions") {
      this.onCaption(segment);
      return;
    }
    this.emit(segment, "keep");
  }

  /** Stores every caption that was still waiting. Call this before the meeting closes. */
  flush(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const segment of this.held.splice(0)) this.emit(segment, "keep");
  }

  private onStt(segment: TranscriptSegment): void {
    this.recentStt.push(segment);
    if (this.recentStt.length > 24) this.recentStt.shift();
    const matches = this.held.filter((caption) => sameUtterance(caption, segment));
    if (matches.length === 1) {
      const caption = matches[0];
      if (!caption) return;
      this.removeHeld(caption);
      const speaker =
        segment.speaker && segment.speaker !== "unknown" ? segment.speaker : caption.speaker;
      this.emit({ ...segment, id: caption.id, speaker }, "keep");
      return;
    }
    if (matches.length > 1) {
      for (const caption of matches) this.release(caption);
      return;
    }
    this.emit(segment, "keep");
  }

  private onCaption(segment: TranscriptSegment): void {
    if (this.recentStt.some((stt) => sameUtterance(stt, segment))) {
      this.emit(segment, "drop");
      return;
    }
    this.held.push(segment);
    const timer = setTimeout(() => this.release(segment), this.options.holdMs ?? 12_000);
    this.timers.set(segment, timer);
  }

  private release(segment: TranscriptSegment): void {
    if (this.closed || !this.removeHeld(segment)) return;
    this.emit(segment, "keep");
  }

  private removeHeld(segment: TranscriptSegment): boolean {
    const timer = this.timers.get(segment);
    if (timer) clearTimeout(timer);
    this.timers.delete(segment);
    const index = this.held.indexOf(segment);
    if (index === -1) return false;
    this.held.splice(index, 1);
    return true;
  }
}

const TOKEN = /[\p{L}\p{N}]+/gu;

function tokens(text: string): string[] {
  return (text.toLowerCase().match(TOKEN) ?? []).filter((token) => token.length > 1);
}

/** True when the shorter line is mostly contained in the longer one. */
export function textsMatch(a: string, b: string): boolean {
  const left = tokens(a);
  const right = tokens(b);
  if (left.length === 0 || right.length === 0) return false;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  const haystack = new Set(longer);
  const hits = shorter.filter((token) => haystack.has(token)).length;
  return hits / shorter.length >= 0.75;
}

function sameUtterance(a: TranscriptSegment, b: TranscriptSegment): boolean {
  const slackMs = 12_000;
  const overlaps = a.startMs - slackMs <= b.endMs && b.startMs - slackMs <= a.endMs;
  return overlaps && textsMatch(a.text, b.text);
}
