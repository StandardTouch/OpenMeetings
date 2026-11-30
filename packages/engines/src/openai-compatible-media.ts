import type { EmbedEngineConfig, SttEngineConfig, TtsEngineConfig } from "@open-meetings/config";
import type { TranscriptSegment } from "@open-meetings/core";
import { EngineHttpError, type FetchLike, joinUrl, postForm, postJson } from "./http";
import type { EmbedEngine, SttEngine, TtsEngine } from "./types";
import { pcm16ToWav } from "./wav";

type Active<T> = Exclude<T, { provider: "none" }>;

type VerboseTranscription = {
  text?: string;
  language?: string;
  segments?: { start: number; end: number; text: string; speaker?: unknown }[];
  usage?: { seconds?: number; cost?: number };
};

let sttCounter = 0;

function isOpenRouter(baseUrl: string): boolean {
  try {
    return (
      new URL(baseUrl).hostname === "openrouter.ai" ||
      new URL(baseUrl).hostname.endsWith(".openrouter.ai")
    );
  } catch {
    return false;
  }
}

function languageCode(language: string | undefined): string | undefined {
  const code = language?.split("-")[0]?.trim();
  return code || undefined;
}

function speakerOf(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim() && !/^\d+$/.test(value.trim())) return value.trim();
  return fallback;
}

function segmentsFromBody(
  body: VerboseTranscription,
  chunk: { pcm: Int16Array; sampleRate: number; startMs: number },
  speaker: string,
): TranscriptSegment[] {
  const durationMs = (chunk.pcm.length / chunk.sampleRate) * 1000;
  const parts = body.segments?.length
    ? body.segments
    : [{ start: 0, end: durationMs / 1000, text: body.text ?? "" }];
  const segments: TranscriptSegment[] = [];
  for (const part of parts) {
    const text = part.text.trim();
    if (!text || !/[^\s\p{P}]/u.test(text)) continue;
    segments.push({
      id: `stt-${chunk.startMs}-${sttCounter++}`,
      speaker: speakerOf(part.speaker, speaker),
      text,
      startMs: Math.round(chunk.startMs + part.start * 1000),
      endMs: Math.round(chunk.startMs + part.end * 1000),
      source: "stt",
      ...(body.language ? { language: body.language } : {}),
    });
  }
  return segments;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `/v1/audio/transcriptions`.
 *
 * OpenRouter's documented contract is JSON (`input_audio.data` + `format`). Whisper.cpp,
 * Groq and OpenAI accept multipart `file` uploads, which OpenRouter also accepts, so those
 * hosts stay on multipart. `verbose_json` is requested for language and timestamps and
 * dropped if the provider rejects it. Language is sent only when the caller sets one:
 * omitting it is what makes Whisper detect English, Arabic and Urdu on its own.
 */
export function createOpenAiCompatibleStt(
  config: Active<SttEngineConfig>,
  fetchFn: FetchLike,
): SttEngine {
  const openRouter = isOpenRouter(config.baseUrl);
  const url = joinUrl(config.baseUrl, "audio/transcriptions");

  return {
    model: config.model,
    async transcribe(chunk, opts = {}) {
      const wav = pcm16ToWav(chunk.pcm, chunk.sampleRate);
      const language = languageCode(opts.language ?? config.language);
      const signal = opts.signal
        ? AbortSignal.any([opts.signal, AbortSignal.timeout(25_000)])
        : AbortSignal.timeout(25_000);
      let verbose = true;
      let retries = 1;

      const send = (wantVerbose: boolean) => {
        if (openRouter) {
          const body: Record<string, unknown> = {
            model: config.model,
            input_audio: {
              data: Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString("base64"),
              format: "wav",
            },
          };
          if (wantVerbose) {
            body.response_format = "verbose_json";
            body.timestamp_granularities = ["segment"];
          }
          if (language) body.language = language;
          if (opts.prompt) body.prompt = opts.prompt;
          return postJson(fetchFn, url, body, { apiKey: config.apiKey, signal });
        }
        const form = new FormData();
        form.append("file", new Blob([wav], { type: "audio/wav" }), "audio.wav");
        form.append("model", config.model);
        if (wantVerbose) form.append("response_format", "verbose_json");
        if (language) form.append("language", language);
        if (opts.prompt) form.append("prompt", opts.prompt);
        return postForm(fetchFn, url, form, { apiKey: config.apiKey, signal });
      };

      while (true) {
        try {
          const res = await send(verbose);
          const body = (await res.json()) as VerboseTranscription;
          if (body.usage) {
            opts.onUsage?.({
              ...(typeof body.usage.seconds === "number" ? { seconds: body.usage.seconds } : {}),
              ...(typeof body.usage.cost === "number" ? { costUsd: body.usage.cost } : {}),
            });
          }
          return segmentsFromBody(body, chunk, opts.speaker ?? "unknown");
        } catch (error) {
          if (error instanceof EngineHttpError && error.status === 400 && verbose) {
            verbose = false;
            continue;
          }
          if (
            error instanceof EngineHttpError &&
            (error.status === 429 || error.status === 502) &&
            retries > 0
          ) {
            retries -= 1;
            await sleep(400);
            continue;
          }
          throw error;
        }
      }
    },
  };
}

/** `/v1/audio/speech`: Kokoro or Piper served locally, OpenAI. */
export function createOpenAiCompatibleTts(
  config: Active<TtsEngineConfig>,
  fetchFn: FetchLike,
): TtsEngine {
  return {
    model: config.model,
    async synthesize(text, opts = {}) {
      const res = await postJson(
        fetchFn,
        joinUrl(config.baseUrl, "audio/speech"),
        {
          model: config.model,
          input: text,
          voice: opts.voice ?? config.voice,
          response_format: "mp3",
        },
        { apiKey: config.apiKey, signal: opts.signal },
      );
      if (!res.body) throw new Error("TTS engine returned an empty body");
      return res.body;
    },
  };
}

/** `/v1/embeddings`: Ollama (nomic-embed-text), llama.cpp, OpenAI. */
export function createOpenAiCompatibleEmbed(
  config: Active<EmbedEngineConfig>,
  fetchFn: FetchLike,
): EmbedEngine {
  return {
    model: config.model,
    async embed(texts) {
      if (texts.length === 0) return [];
      const res = await postJson(
        fetchFn,
        joinUrl(config.baseUrl, "embeddings"),
        { model: config.model, input: texts },
        { apiKey: config.apiKey },
      );
      const body = (await res.json()) as { data: { index: number; embedding: number[] }[] };
      return [...body.data].sort((a, b) => a.index - b.index).map((item) => item.embedding);
    },
  };
}
