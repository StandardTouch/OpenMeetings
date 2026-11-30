import { describe, expect, it } from "vitest";
import { isSilentPcm, pcm16leFromBytes, pcm16Rms } from "./pcm";

describe("pcm16leFromBytes", () => {
  it("round-trips samples and survives an unaligned pooled buffer", () => {
    const pcm = new Int16Array([1, -2, 300, -32768, 32767]);
    const aligned = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    expect(Array.from(pcm16leFromBytes(aligned))).toEqual(Array.from(pcm));

    // One leading byte makes the payload view unaligned. The Int16Array constructor
    // would throw; the copy path must not.
    const padded = Buffer.concat([Buffer.from([0xff]), aligned]);
    const view = padded.subarray(1);
    expect(view.byteOffset % 2).toBe(1);
    expect(Array.from(pcm16leFromBytes(view))).toEqual(Array.from(pcm));
  });
});

describe("silence detection", () => {
  it("treats a quiet buffer as silence and a tone as speech", () => {
    expect(isSilentPcm(new Int16Array(1600))).toBe(true);
    expect(pcm16Rms(new Int16Array(8).fill(0))).toBe(0);
    const tone = new Int16Array(1600);
    for (let i = 0; i < tone.length; i++) tone[i] = i % 2 === 0 ? 4000 : -4000;
    expect(isSilentPcm(tone)).toBe(false);
  });
});
