import {
  AsyncQueue,
  type BotJoinOptions,
  CaptionStabilizer,
  type CaptureEvent,
  type CaptureSource,
  type MeetingRef,
  type Participant,
  pcm16leFromBytes,
} from "@open-meetings/core";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import {
  type AdmissionProbe,
  type AdmissionStatus,
  admissionProbeScript,
  judgeAdmission,
} from "./admission";
import {
  AUDIO_SCRIPT,
  OBSERVER_SCRIPT,
  PARTICIPANTS_SCRIPT,
  type PageMessage,
} from "./page-script";
import { pageSelectors, SELECTORS } from "./selectors";

export class MeetJoinError extends Error {
  constructor(
    readonly reason:
      | "denied"
      | "no-response"
      | "not-found"
      | "blocked"
      | "timeout"
      | "no-join-button",
    message: string,
  ) {
    super(message);
    this.name = "MeetJoinError";
  }
}

export type MeetSourceDeps = {
  /** Replaces the browser launch (tests). */
  launch?: (options: BotJoinOptions) => Promise<Browser>;
  /** Called once the page exists (tests drive a fake Meet through it). */
  onPage?: (page: Page) => void;
  log?: (message: string, extra?: Record<string, unknown>) => void;
  pollMs?: number;
};

/** Pins the Meet UI language, so the English text fallbacks in selectors.ts apply. */
export function withUiLanguage(url: string, language = "en"): string {
  const parsed = new URL(url);
  if (!parsed.searchParams.has("hl")) parsed.searchParams.set("hl", language);
  return parsed.toString();
}

/** Clicks the first selector of the list that is visible now. */
async function clickFirst(
  page: Page,
  selectors: readonly string[],
  timeoutMs = 0,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    for (const selector of selectors) {
      const target = page.locator(selector).first();
      if (await target.isVisible().catch(() => false)) {
        await target.click({ timeout: 5000 }).catch(() => undefined);
        return true;
      }
    }
    if (Date.now() < deadline) await page.waitForTimeout(250);
  } while (Date.now() < deadline);
  return false;
}

async function anyVisible(page: Page, selectors: readonly string[]): Promise<boolean> {
  for (const selector of selectors) {
    if (
      await page
        .locator(selector)
        .first()
        .isVisible()
        .catch(() => false)
    )
      return true;
  }
  return false;
}

async function pageHas(page: Page, phrases: readonly string[]): Promise<boolean> {
  // innerText, not textContent: Meet keeps hidden lobby text in the DOM after admission.
  const text = await page.evaluate("document.body.innerText").catch(() => "");
  const body = String(text).toLowerCase();
  return phrases.some((phrase) => body.includes(phrase.toLowerCase()));
}

const JOIN_FAILURES = new Set<AdmissionStatus>(["denied", "no-response", "not-found", "blocked"]);

function isJoinFailure(
  status: AdmissionStatus,
): status is "denied" | "no-response" | "not-found" | "blocked" {
  return JOIN_FAILURES.has(status);
}

const defaultLaunch = (options: BotJoinOptions) =>
  chromium.launch({
    headless: options.headless,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      // Keeps the audio service in-process so a PulseAudio null sink is actually used.
      "--disable-features=AudioServiceOutOfProcess",
    ],
  });

/**
 * Google Meet through a real browser. Joins as a guest (or with a saved account), turns its
 * own camera and microphone off, waits to be admitted, turns captions on, and turns what
 * appears on screen into capture events.
 */
export function createMeetSource(
  meeting: MeetingRef,
  options: BotJoinOptions,
  deps: MeetSourceDeps = {},
): CaptureSource {
  const log = deps.log ?? (() => undefined);
  const pollMs = deps.pollMs ?? 2000;
  const queue = new AsyncQueue<CaptureEvent>();
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let stabilizer: CaptionStabilizer | undefined;
  let timers: ReturnType<typeof setInterval>[] = [];
  let startedAt = 0;
  let stopped = false;
  let chatChain: Promise<void> = Promise.resolve();
  let audioChunks = 0;
  const sentByUs: string[] = [];
  const clock = () => (startedAt ? Date.now() - startedAt : 0);

  function onPageMessage(message: PageMessage): void {
    if (message.kind === "caption") stabilizer?.update(message.key, message.speaker, message.text);
    else if (message.kind === "caption-removed") stabilizer?.remove(message.key);
    else if (message.kind === "chat") {
      const own = (SELECTORS.chat.selfLabels as readonly string[]).includes(message.sender);
      const echo = sentByUs.indexOf(message.text);
      if (own || echo !== -1) {
        if (echo !== -1) sentByUs.splice(echo, 1);
        // Our own message: reported under our name so the session can ignore it.
        queue.push({
          type: "chat",
          message: {
            id: message.id,
            sender: options.displayName,
            text: message.text,
            atMs: clock(),
          },
        });
        return;
      }
      queue.push({
        type: "chat",
        message: { id: message.id, sender: message.sender, text: message.text, atMs: clock() },
      });
    } else if (message.kind === "audio-status") {
      log("audio capture", {
        event: message.event,
        ...(message.sampleRate ? { sampleRate: message.sampleRate } : {}),
        ...(message.state ? { state: message.state } : {}),
        ...(message.tracks !== undefined ? { tracks: message.tracks } : {}),
        ...(message.message ? { message: message.message } : {}),
      });
    } else {
      const pcm = pcm16leFromBytes(Buffer.from(message.pcmBase64, "base64"));
      audioChunks += 1;
      if (audioChunks === 1 || audioChunks % 30 === 0) {
        log("audio chunk", {
          chunks: audioChunks,
          sampleRate: message.sampleRate,
          samples: pcm.length,
        });
      }
      queue.push({
        type: "audio",
        chunk: { pcm, sampleRate: message.sampleRate, startMs: Math.max(0, clock() - 1000) },
      });
    }
  }

  async function preJoin(target: Page): Promise<void> {
    await clickFirst(target, SELECTORS.preJoin.dismiss, 1500);
    const name = target.locator(SELECTORS.preJoin.nameInput.join(", ")).first();
    if (await name.isVisible({ timeout: 10_000 }).catch(() => false)) {
      await name.fill(options.displayName);
    }
    await clickFirst(target, SELECTORS.preJoin.micOff);
    await clickFirst(target, SELECTORS.preJoin.camOff);
    if (!(await clickFirst(target, SELECTORS.preJoin.joinButton, 15_000))) {
      throw new MeetJoinError(
        "no-join-button",
        "could not find the join button (see apps/bot/src/meet/selectors.ts)",
      );
    }
  }

  async function waitForAdmission(target: Page): Promise<void> {
    const deadline = Date.now() + options.admissionTimeoutSec * 1000;
    const probe = `(${admissionProbeScript()})()`;
    let stable = 0;
    let last = "";
    // Two agreeing polls, so a tile that flashes during the lobby transition is not admission.
    const stablePolls = 2;
    while (Date.now() < deadline) {
      const joinButtonVisible = await anyVisible(target, SELECTORS.preJoin.joinButton);
      const raw = (await target.evaluate(probe).catch(() => undefined)) as
        | Omit<AdmissionProbe, "joinButtonVisible">
        | undefined;
      const verdict = judgeAdmission({
        waiting: false,
        connecting: false,
        denied: false,
        noResponse: false,
        notFound: false,
        blocked: false,
        selfPresent: false,
        otherParticipantCount: 0,
        inCallControl: false,
        ...raw,
        joinButtonVisible,
      });
      const signature = `${verdict.status}:${verdict.reason}`;
      if (signature !== last) {
        log("admission", {
          status: verdict.status,
          reason: verdict.reason,
          self: Boolean(raw?.selfPresent),
          others: raw?.otherParticipantCount ?? 0,
          inCallControl: Boolean(raw?.inCallControl),
          joinButtonVisible,
        });
        last = signature;
      }
      if (isJoinFailure(verdict.status)) throw new MeetJoinError(verdict.status, verdict.reason);
      if (verdict.status === "admitted") {
        stable += 1;
        if (stable >= stablePolls) return;
      } else {
        stable = 0;
      }
      await target.waitForTimeout(500);
    }
    throw new MeetJoinError(
      "timeout",
      `not admitted within ${options.admissionTimeoutSec}s (${last || "no signal"})`,
    );
  }

  async function enableCaptions(target: Page): Promise<void> {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (await anyVisible(target, SELECTORS.captions.isOn)) {
        log("captions on");
        return;
      }
      if (await pageHas(target, SELECTORS.states.ended)) return;
      const clicked = await clickFirst(target, SELECTORS.captions.turnOn);
      if (!clicked) {
        await target.keyboard.press(SELECTORS.captions.shortcut).catch(() => undefined);
        if (await clickFirst(target, SELECTORS.captions.more, 1000)) {
          await clickFirst(target, SELECTORS.captions.menuItem, 1500);
          await target.keyboard.press("Escape").catch(() => undefined);
        }
      }
      await target.waitForTimeout(1000);
    }
    log("captions could not be turned on; audio transcription continues if it is configured");
  }

  async function openChat(target: Page): Promise<void> {
    if (await anyVisible(target, SELECTORS.chat.input)) return;
    await clickFirst(target, SELECTORS.chat.open, 5000);
  }

  function watchParticipants(target: Page): void {
    const present = new Map<string, Participant>();
    const poll = async () => {
      const seen = (await target
        .evaluate(`(${PARTICIPANTS_SCRIPT})(${JSON.stringify(pageSelectors())})`)
        .catch(() => undefined)) as Participant[] | undefined;
      if (!seen) return;
      const ids = new Set(seen.map((person) => person.id));
      for (const person of seen) {
        if (present.has(person.id)) continue;
        present.set(person.id, person);
        queue.push({ type: "participant", action: "joined", participant: person, atMs: clock() });
      }
      for (const [id, person] of present) {
        if (ids.has(id)) continue;
        present.delete(id);
        queue.push({ type: "participant", action: "left", participant: person, atMs: clock() });
      }
    };
    void poll();
    timers.push(setInterval(() => void poll(), pollMs));
  }

  function watchEnd(target: Page): void {
    timers.push(
      setInterval(async () => {
        if (stopped || !(await pageHas(target, SELECTORS.states.ended))) return;
        finish("the meeting ended");
      }, pollMs),
    );
    target.on("close", () => finish("the browser tab closed"));
  }

  function finish(reason: string): void {
    if (stopped) return;
    stabilizer?.flush();
    queue.push({ type: "ended", reason });
    void source.stop();
  }

  const source: CaptureSource = {
    id: "meet-bot",

    async *start(): AsyncGenerator<CaptureEvent> {
      if (!meeting.url) throw new Error("a Google Meet link is required");
      browser = await (deps.launch ?? defaultLaunch)(options);
      context = await browser.newContext({
        locale: "en-US",
        viewport: { width: 1280, height: 800 },
        ...(options.storageState ? { storageState: options.storageState } : {}),
      });
      await context.exposeBinding("__omEmit", (_source, message: PageMessage) =>
        onPageMessage(message),
      );
      if (options.captureAudio) {
        await context.addInitScript(AUDIO_SCRIPT).catch((error: unknown) => {
          log("audio hook failed to install", { error: String(error) });
        });
      }
      page = await context.newPage();
      deps.onPage?.(page);

      log("opening meeting", { meeting: meeting.id, captureAudio: options.captureAudio });
      await page.goto(withUiLanguage(meeting.url), { waitUntil: "domcontentloaded" });
      if (options.captureAudio) {
        const installed = await page.evaluate("window.__omAudio === true").catch(() => false);
        log("audio hook", { installed: Boolean(installed) });
      }
      await preJoin(page);
      log("join requested");
      log("waiting for admission");
      await waitForAdmission(page);
      startedAt = Date.now();
      log("admitted");

      stabilizer = new CaptionStabilizer({
        clock,
        onSegment: (segment) => queue.push({ type: "transcript", segment }),
        ...(options.captionsLanguage ? { language: options.captionsLanguage } : {}),
      });
      await enableCaptions(page);
      await openChat(page);
      await page.evaluate(`(${OBSERVER_SCRIPT})(${JSON.stringify(pageSelectors())})`);
      watchParticipants(page);
      watchEnd(page);
      yield* queue;
    },

    sendChat(text: string): Promise<void> {
      const run = chatChain.then(async () => {
        if (!page || stopped) throw new Error("the bot is not in the meeting");
        const target = page;
        const input = target.locator(SELECTORS.chat.input.join(", ")).first();
        const write = async () => {
          await openChat(target);
          await input.fill(text, { timeout: 4000 });
          sentByUs.push(text.replace(/\s+/g, " ").trim());
          await input.press("Enter");
        };
        try {
          await write();
        } catch (error) {
          log("chat write failed; opening the panel again", { error: (error as Error).message });
          try {
            await clickFirst(target, SELECTORS.chat.open, 2000);
            await write();
          } catch {
            throw new Error("chat box was not available");
          }
        }
      });
      // A chat failure must not reject the chain that the next message waits on.
      chatChain = run.catch(() => undefined);
      return run;
    },

    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      for (const timer of timers) clearInterval(timer);
      timers = [];
      stabilizer?.flush();
      queue.close();
      // Let a last chat message (the goodbye) go out before hanging up.
      await chatChain;
      if (page && !page.isClosed()) await clickFirst(page, SELECTORS.leave).catch(() => false);
      await context?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
    },
  };
  return source;
}
