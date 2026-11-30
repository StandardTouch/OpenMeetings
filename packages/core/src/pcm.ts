/** Copies little-endian PCM16 into a fresh array.
 *
 * Node `Buffer`s are often views into a pooled ArrayBuffer whose byteOffset is not 2-byte
 * aligned. `new Int16Array(buffer, byteOffset)` throws in that case, which used to drop
 * audio chunks on the bot socket.
 */
export function pcm16leFromBytes(bytes: Uint8Array): Int16Array {
  const length = Math.floor(bytes.byteLength / 2);
  const pcm = new Int16Array(length);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < length; i++) pcm[i] = view.getInt16(i * 2, true);
  return pcm;
}

/** Root-mean-square level of PCM16 samples. 0 is silence, 32768 is full scale. */
export function pcm16Rms(pcm: Int16Array): number {
  if (pcm.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    const sample = pcm[i] ?? 0;
    sum += sample * sample;
  }
  return Math.sqrt(sum / pcm.length);
}

/**
 * Near-digital-silence. Speech sits well above this; quieter windows make Whisper invent
 * phrases such as "thank you" and waste a request.
 */
export const SILENCE_RMS = 180;

export function isSilentPcm(pcm: Int16Array, threshold = SILENCE_RMS): boolean {
  return pcm16Rms(pcm) < threshold;
}
