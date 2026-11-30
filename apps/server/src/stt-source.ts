import {
  type AudioChunk,
  type CaptureEvent,
  type CaptureSource,
  isSilentPcm,
  type MeetingRef,
  type SttEngine,
} from "@open-meetings/core";

export type SttWindowInfo = {
  segments: number;
  durationMs: number;
  sampleRate: number;
  language?: string;
  costUsd?: number;
};

export type SttSourceOptions = {
  /**
   * Forces one language. Leave unset so Whisper can follow English, Arabic and Urdu
   * in the same meeting. This is not the assistant's reply language.
   */
  language?: string;
  /** Seconds of audio sent per transcription request. */
  windowSec?: number;
  /** Drop the oldest audio once the unsent buffer exceeds this many seconds. */
  maxBufferSec?: number;
  onError?: (error: Error) => void;
  onWindow?: (info: SttWindowInfo) => void;
};

/**
 * Turns the audio a source produces into transcript segments with an STT engine. Captions,
 * when the source has them, pass through untouched; without an STT engine audio is dropped.
 * The session deduplicates the two once both are producing lines.
 *
 * Silent windows are not sent. A pause after at least a second and a half of speech flushes
 * early, so the live transcript does not wait for a full window after someone stops talking.
 */
export function withStt(
  source: CaptureSource,
  stt: SttEngine | undefined,
  options: SttSourceOptions = {},
): CaptureSource {
  if (!stt) return source;
  const windowSec = options.windowSec ?? 8;
  const maxBufferSec = options.maxBufferSec ?? 45;

  return {
    ...source,
    id: `${source.id}+stt`,
    async *start(meeting: MeetingRef): AsyncGenerator<CaptureEvent> {
      let parts: Int16Array[] = [];
      let samples = 0;
      let startMs = 0;
      let sampleRate = 16000;

      const drain = async (): Promise<CaptureEvent[]> => {
        if (samples === 0) return [];
        const pcm = new Int16Array(samples);
        let offset = 0;
        for (const part of parts) {
          pcm.set(part, offset);
          offset += part.length;
        }
        const chunk: AudioChunk = { pcm, sampleRate, startMs };
        const durationMs = Math.round((samples / sampleRate) * 1000);
        parts = [];
        samples = 0;
        if (isSilentPcm(pcm)) return [];
        let usage: { seconds?: number; costUsd?: number } | undefined;
        try {
          const segments = await stt.transcribe(chunk, {
            ...(options.language ? { language: options.language } : {}),
            onUsage: (value) => {
              usage = value;
            },
          });
          const language = segments.find((segment) => segment.language)?.language;
          options.onWindow?.({
            segments: segments.length,
            durationMs,
            sampleRate,
            ...(language ? { language } : {}),
            ...(usage?.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
          });
          return segments.map((segment) => ({ type: "transcript", segment }));
        } catch (error) {
          options.onError?.(error as Error);
          return [];
        }
      };

      const trim = () => {
        const limit = sampleRate * maxBufferSec;
        if (samples <= limit) return;
        while (samples > limit && parts.length > 1) {
          const dropped = parts.shift();
          if (!dropped) break;
          samples -= dropped.length;
          startMs += (dropped.length / sampleRate) * 1000;
        }
        options.onError?.(
          new Error(`audio buffer exceeded ${maxBufferSec}s; dropped the oldest audio`),
        );
      };

      for await (const event of source.start(meeting)) {
        if (event.type !== "audio") {
          if (event.type === "ended") for (const out of await drain()) yield out;
          yield event;
          continue;
        }
        if (isSilentPcm(event.chunk.pcm)) {
          if (samples >= sampleRate * 1.5) for (const out of await drain()) yield out;
          continue;
        }
        if (samples === 0) {
          startMs = event.chunk.startMs;
          sampleRate = event.chunk.sampleRate;
        }
        parts.push(event.chunk.pcm);
        samples += event.chunk.pcm.length;
        trim();
        if (samples >= sampleRate * windowSec) for (const out of await drain()) yield out;
      }
      for (const out of await drain()) yield out;
    },
  };
}
