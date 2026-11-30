/**
 * Code that runs inside the Meet tab. Kept as plain JavaScript strings on purpose: bundlers
 * inject helpers into compiled functions, which then break once serialized into the page.
 *
 * The observer only reports raw DOM facts (caption blocks, chat messages, tiles) through the
 * `__omEmit` binding. Deduplication and timing happen in Node, where they are unit tested.
 */

/** Messages the page sends to Node. Status events carry counts, never audio samples. */
export type PageMessage =
  | { kind: "caption"; key: string; speaker: string; text: string }
  | { kind: "caption-removed"; key: string }
  | { kind: "chat"; id: string; sender: string; text: string }
  | { kind: "audio"; pcmBase64: string; sampleRate: number }
  | {
      kind: "audio-status";
      event: string;
      sampleRate?: number;
      state?: string;
      tracks?: number;
      message?: string;
    };

/** Installs MutationObservers for captions and chat. Argument: PageSelectors. */
export const OBSERVER_SCRIPT = String.raw`(selectors) => {
  if (window.__omObserver) return "already installed";
  window.__omObserver = true;
  const emit = (message) => window.__omEmit(message);
  const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
  const text = (el) => clean(el ? (el.innerText ?? el.textContent) : "");
  const first = (root, list) => {
    for (const selector of list) {
      try {
        const found = root.querySelector(selector);
        if (found) return found;
      } catch {}
    }
    return null;
  };

  // A caption block is [speaker, text...] somewhere below one element. Wrappers with a single
  // child are skipped, since Meet nests the real nodes a few levels deep.
  const readBlock = (block) => {
    let node = block;
    for (let depth = 0; depth < 6; depth++) {
      const kids = [...node.children].filter((child) => text(child));
      if (kids.length === 1) node = kids[0];
      else break;
    }
    const kids = [...node.children].filter((child) => text(child));
    if (kids.length < 2) return null;
    const speaker = text(kids[0]);
    const body = kids.slice(1).map(text).join(" ");
    if (!speaker || !body || speaker.length > 60) return null;
    return { speaker, text: body };
  };

  // The container is the element whose children read best as caption blocks.
  const captionBlocks = (region) => {
    let best = [];
    const walk = (el, depth) => {
      const blocks = [...el.children].filter((child) => readBlock(child));
      if (blocks.length > best.length) best = blocks;
      if (depth < 4) for (const child of el.children) walk(child, depth + 1);
    };
    walk(region, 0);
    return best;
  };

  let counter = 0;
  const keyOf = (el) => el.dataset.omKey || (el.dataset.omKey = String(++counter));
  const shown = new Map();

  const scanCaptions = () => {
    const region = first(document, selectors.captionRegion);
    const present = new Set();
    if (region) {
      for (const block of captionBlocks(region)) {
        const read = readBlock(block);
        if (!read) continue;
        const key = keyOf(block);
        present.add(key);
        const value = read.speaker + "\u0000" + read.text;
        if (shown.get(key) === value) continue;
        shown.set(key, value);
        emit({ kind: "caption", key, speaker: read.speaker, text: read.text });
      }
    }
    for (const key of [...shown.keys()]) {
      if (present.has(key)) continue;
      shown.delete(key);
      emit({ kind: "caption-removed", key });
    }
  };

  const seenChat = new Set();
  const senderOf = (message) => {
    const holder = message.closest("[" + selectors.senderAttribute + "]");
    return clean(holder ? holder.getAttribute(selectors.senderAttribute) : "") || "unknown";
  };
  const scanChat = (silent) => {
    for (const message of document.querySelectorAll(selectors.chatMessage)) {
      const id = message.getAttribute("data-message-id");
      if (!id || seenChat.has(id)) continue;
      const body = text(first(message, selectors.chatText) || message);
      if (!body) continue;
      seenChat.add(id);
      if (!silent) emit({ kind: "chat", id, sender: senderOf(message), text: body });
    }
  };

  // Messages already on screen when we arrive are history, not commands.
  scanChat(true);
  let pending = false;
  const schedule = () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      scanCaptions();
      scanChat(false);
    }, 150);
  };
  new MutationObserver(schedule).observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  schedule();
  return "installed";
}`;

/** Returns the people on screen, excluding the bot itself. Argument: PageSelectors. */
export const PARTICIPANTS_SCRIPT = `(selectors) => {
  const ignore = new RegExp(selectors.ignoreNames);
  const people = new Map();
  for (const tile of document.querySelectorAll(selectors.tile)) {
    if (tile.hasAttribute(selectors.selfAttribute)) continue;
    const id = tile.getAttribute("data-participant-id");
    let name = "";
    for (const selector of selectors.tileName) {
      const el = tile.querySelector(selector);
      if (el && el.textContent.trim()) { name = el.textContent.trim(); break; }
    }
    if (!id || !name || ignore.test(name) || people.has(id)) continue;
    people.set(id, name);
  }
  return [...people].map(([id, name]) => ({ id, name }));
}`;

/**
 * Captures the audio other participants send, mixed and resampled to 16 kHz mono PCM, in
 * one-second chunks. Installed before Meet loads, because it wraps RTCPeerConnection.
 *
 * The wrapper keeps static methods such as `generateCertificate` (Meet calls them). Each
 * remote track is also attached to an `<audio>` element: headless Chromium otherwise
 * refuses to decode it. A near-silent second is not emitted; Whisper hallucinates on it.
 * Needs `--autoplay-policy=no-user-gesture-required` and a playback device (the Docker
 * image starts a PulseAudio null sink).
 */
export const AUDIO_SCRIPT = `(() => {
  const Original = window.RTCPeerConnection;
  if (!Original || window.__omAudio) return;
  window.__omAudio = true;
  const TARGET = 16000;
  const status = (fields) => {
    try {
      if (window.__omEmit) window.__omEmit(Object.assign({ kind: "audio-status" }, fields));
    } catch (error) {}
  };
  status({ event: "installed" });

  let ctx = null;
  let mix = null;
  let carry = new Float32Array(0);
  let tracks = 0;

  const rmsOf = (samples) => {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    return Math.sqrt(sum / (samples.length || 1));
  };
  const resample = (input, inputRate) => {
    if (inputRate === TARGET) return input;
    const outLen = Math.max(1, Math.round((input.length * TARGET) / inputRate));
    const out = new Float32Array(outLen);
    const scale = inputRate / TARGET;
    for (let i = 0; i < outLen; i++) {
      const pos = i * scale;
      const index = Math.floor(pos);
      const frac = pos - index;
      const a = input[index] || 0;
      const next = Math.min(index + 1, input.length - 1);
      const b = input[next] || 0;
      out[i] = a + (b - a) * frac;
    }
    return out;
  };
  const encode = (pcm) => {
    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let binary = "";
    const step = 0x2000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + step, bytes.length)));
    }
    return btoa(binary);
  };
  const emitPcm = (floats) => {
    if (rmsOf(floats) < 0.008) return;
    const pcm = new Int16Array(floats.length);
    for (let i = 0; i < floats.length; i++) {
      const sample = Math.max(-1, Math.min(1, floats[i] || 0));
      pcm[i] = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
    }
    if (!window.__omEmit) return;
    window.__omEmit({ kind: "audio", pcmBase64: encode(pcm), sampleRate: TARGET });
  };
  const pump = (input) => {
    const merged = new Float32Array(carry.length + input.length);
    merged.set(carry, 0);
    merged.set(input, carry.length);
    const frame = Math.max(1, Math.round(ctx.sampleRate));
    let offset = 0;
    while (merged.length - offset >= frame) {
      emitPcm(resample(merged.subarray(offset, offset + frame), ctx.sampleRate));
      offset += frame;
    }
    carry = merged.slice(offset);
  };
  const ensure = () => {
    if (mix && ctx) {
      if (ctx.state !== "running") ctx.resume().catch(() => undefined);
      return mix;
    }
    const Ctor = window.AudioContext || window.webkitAudioContext;
    try {
      ctx = new Ctor({ sampleRate: TARGET });
    } catch (error) {
      ctx = new Ctor();
    }
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const compressor = ctx.createDynamicsCompressor();
    mix = ctx.createGain();
    mix.gain.value = 0.8;
    mix.connect(compressor);
    compressor.connect(processor);
    // A zero gain is optimized away and the processor stops firing. A whisper is enough,
    // and the container's sink is a null device.
    const keepAlive = ctx.createGain();
    keepAlive.gain.value = 0.001;
    processor.connect(keepAlive);
    keepAlive.connect(ctx.destination);
    processor.onaudioprocess = (event) => {
      try {
        pump(event.inputBuffer.getChannelData(0));
      } catch (error) {
        status({ event: "process-error", message: String((error && error.message) || error) });
      }
    };
    ctx.onstatechange = () => status({ event: "context", state: ctx.state, sampleRate: ctx.sampleRate });
    ctx.resume().then(
      () => status({ event: "context", state: ctx.state, sampleRate: ctx.sampleRate }),
      (error) => status({ event: "context-error", message: String((error && error.message) || error) }),
    );
    return mix;
  };
  const attach = (track) => {
    if (!track || track.kind !== "audio") return;
    let node;
    try {
      node = ensure();
    } catch (error) {
      status({ event: "context-error", message: String((error && error.message) || error) });
      return;
    }
    const stream = new MediaStream([track]);
    let source;
    try {
      source = node.context.createMediaStreamSource(stream);
    } catch (error) {
      status({ event: "track-error", message: String((error && error.message) || error) });
      return;
    }
    source.connect(node);
    const el = document.createElement("audio");
    el.autoplay = true;
    el.setAttribute("playsinline", "");
    el.volume = 0.01;
    el.srcObject = stream;
    el.play().catch(() => undefined);
    (document.documentElement || document.body).appendChild(el);
    tracks += 1;
    status({ event: "track", tracks: tracks, sampleRate: node.context.sampleRate });
    const drop = () => {
      try { source.disconnect(); } catch (error) {}
      el.pause();
      el.srcObject = null;
      el.remove();
      tracks = Math.max(0, tracks - 1);
      status({ event: "track-ended", tracks: tracks });
    };
    track.addEventListener("ended", drop);
  };
  function Wrapped(config, constraints) {
    const pc = new Original(config, constraints);
    pc.addEventListener("track", (event) => attach(event.track));
    return pc;
  }
  Wrapped.prototype = Original.prototype;
  try { Object.setPrototypeOf(Wrapped, Original); } catch (error) {}
  window.RTCPeerConnection = Wrapped;
  if (window.webkitRTCPeerConnection === Original) window.webkitRTCPeerConnection = Wrapped;
})();`;
