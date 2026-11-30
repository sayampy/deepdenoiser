import {
  decodeToPCM,
  extractAndTranscodeAudio,
  extractWavAudio,
  getMediaDurationUs,
  mixAudioVideo,
  pcmToWav as nativePcmToWav
} from "@/modules/AudioProcessorModule";
import * as fs from "expo-file-system";
import { Asset, Album, requestPermissionsAsync } from "expo-media-library";
import { trackAppEvent } from "./analytics";
import type { SaveCategory } from "./saveDestinations";
import { saveToChosenDirectory } from "./saveDestinations";
import { getSettings } from "./settings";
import type { SilenceTrimSettings } from "./silenceTrim";
import { trimToNativeConfig } from "./silenceTrim";

const ILLEGAL_FS_CHARS = /[^a-zA-Z0-9._-]/g;

/** Reusable polyphase sinc kernels for each resampling rate pair/phase. */
const kernelCache = new Map<
  string,
  Map<number, { offsets: number[]; weights: Float32Array; sum: number }>
>();

/** Result of PCMtoWav: the wrapped WAV plus the silence-trim window. */
export interface WavResult {
  file: fs.File;
  /** Trimmed window start in the original PCM timeline (microseconds). */
  trimStartUs: number;
  /** Trimmed window end in the original PCM timeline (microseconds). */
  trimEndUs: number;
  /** True when leading/trailing silence was actually removed. */
  trimmed: boolean;
}

export async function toWav(file: fs.File): Promise<fs.File> {
  try {
    // We transcode to high-bitrate AAC first to handle resampling/downmixing via Litr
    // if the source is not already compatible.
    const transcodedAudio = new fs.File(fs.Paths.cache, `denoised_${Date.now()}.m4a`);
    await extractAndTranscodeAudio(
      file.uri,
      transcodedAudio.uri,
      256000, // High bitrate for quality
    );

    // Then decode to PCM
    const { file: pcmFile, sampleRate } = await decodeToPCMFile(transcodedAudio);

    // Then wrap in WAV
    const wavFile = await PCMtoWav(pcmFile, sampleRate);
    return wavFile.file;
  } catch (error) {
    console.error("Failed to convert to WAV.", error);
    throw new Error(
      `WAV conversion failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function decodeToPCMFile(
  file: fs.File,
  outputUri?: string,
): Promise<{ file: fs.File; sampleRate: number; audioOffsetUs: number }> {
  try {
    const outputFile = outputUri
      ? new fs.File(outputUri)
      : new fs.File(fs.Paths.cache, `denoised_${Date.now()}.pcm`);
    const result = await decodeToPCM(
      file.uri,
      outputFile.uri,
    );
    return {
      file: outputFile,
      sampleRate: result.sampleRate,
      audioOffsetUs: result.audioOffsetUs ?? 0,
    };
  } catch (error) {
    // MediaExtractor can fail to parse WAV files on some devices.
    // Fall back to direct RIFF/WAVE parsing for .wav files.
    if (/\.wav(\?|#|$)/i.test(file.uri)) {
      try {
        console.warn("MediaExtractor failed on WAV, trying direct extraction:", file.uri);
        const outputFile = outputUri
          ? new fs.File(outputUri)
          : new fs.File(fs.Paths.cache, `denoised_${Date.now()}.pcm`);
        const result = await extractWavAudio(file.uri, outputFile.uri);
        return { file: outputFile, sampleRate: result.sampleRate, audioOffsetUs: 0 };
      } catch (wavError) {
        throw new Error(
          `PCM decoding failed: ${wavError instanceof Error ? wavError.message : String(wavError)}`,
        );
      }
    }
    throw new Error(
      `PCM decoding failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function PCMtoWav(
  file: fs.File,
  sampleRate: number = 48000,
  silenceTrim?: SilenceTrimSettings,
): Promise<WavResult> {
  try {
    const outputFile = new fs.File(
      fs.Paths.cache,
      `denoised_${Date.now()}.wav`,
    );

    // Use native pcmToWav to avoid loading entire file into memory as base64.
    // Pass null (never undefined) when trim is disabled so the bridge reliably
    // maps it to a missing map on the native side.
    const result = await nativePcmToWav(
      file.uri,
      outputFile.uri,
      sampleRate,
      1, // channels (mono)
      16, // bitDepth (16-bit)
      silenceTrim && silenceTrim.enabled ? trimToNativeConfig(silenceTrim) : null,
    );

    return {
      file: outputFile,
      trimStartUs: result.trimStartUs,
      trimEndUs: result.trimEndUs,
      trimmed: result.trimmed,
    };
  } catch (error) {
    console.error("Failed to wrap PCM in WAV.", error);
    throw new Error(
      `WAV wrapping failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Resamples an Int16Array or Float32Array from inputRate to outputRate.
 *
 * A windowed-sinc kernel is used instead of plain linear interpolation. Linear
 * interpolation has no anti-alias filter: decimating 48 kHz to a 16 kHz model
 * folds the whole 16-24 kHz band into the speech band, and upsampling back
 * leaves spectral images that are audible as chirping/metallic artifacts.
 */
/**
 * Carry for chunked resampling. Pass the same object to every `resample` call
 * for one file so the fractional position and filter history survive chunk
 * boundaries; omit it for a one-shot resample of a complete buffer.
 */
export interface ResampleState {
  /** Total source samples consumed across all chunks. */
  inputSamples: number;
  /** Number of output samples already produced. */
  outputSamples: number;
  /** Last `2 * half + 2` input samples, including FIR look-ahead carry. */
  history: Int16Array | Float32Array;
  historyIsInt16: boolean;
}

export function resample(
  input: Int16Array | Float32Array,
  inputRate: number,
  outputRate: number,
  state?: ResampleState,
  flush = false,
): Float32Array {
  if (inputRate === outputRate) {
    if (input instanceof Float32Array) return input;
    const output = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) output[i] = input[i] / 32768.0;
    return output;
  }

  const ratio = inputRate / outputRate;
  const inputOffset = state?.inputSamples ?? 0;
  const inputEnd = inputOffset + input.length;
  const firstOutput = state?.outputSamples ?? 0;
  const half = 24;

  // Do not emit samples whose symmetric FIR window reaches beyond the current
  // chunk. The next chunk supplies that look-ahead. At EOF, flush the remaining
  // samples with zero-padding, matching a one-shot resample of the same input.
  const outputEnd = state
    ? flush
      ? Math.round(inputEnd / ratio)
      : Math.max(
          firstOutput,
          Math.ceil((inputEnd - half - 0.5) / ratio),
        )
    : Math.round(input.length / ratio);
  const outputLength = Math.max(0, outputEnd - firstOutput);
  const output = new Float32Array(outputLength);
  const isInt16 = input instanceof Int16Array;

  // Cutoff at 90% of the destination Nyquist, expressed in input samples.
  const cutoff = Math.min(0.5, 0.45 / ratio);
  const history = state?.history;
  const sample = (idx: number): number => {
    if (idx < 0) {
      // Negative indices belong to the previous chunk. Positive indices must
      // always read from the current input; the old stateful path accidentally
      // routed both sides through history and returned NaN for normal samples.
      if (state && history) {
        const back = -idx;
        if (back <= history.length) {
          const value = history[history.length - back];
          return state.historyIsInt16 ? value / 32768.0 : value;
        }
      }
      return 0;
    }
    if (idx >= input.length) return 0;
    return isInt16 ? input[idx] / 32768.0 : input[idx];
  };

  // The sinc weights only depend on the fractional position, which takes a
  // handful of values for common rates (3 for 48k<->16k). Cache them instead
  // of evaluating two trig functions per tap per output sample.
  const rateKey = `${inputRate}:${outputRate}`;
  let kernels = kernelCache.get(rateKey);
  if (!kernels) {
    kernels = new Map<number, { offsets: number[]; weights: Float32Array; sum: number }>();
    kernelCache.set(rateKey, kernels);
  }

  for (let i = 0; i < outputLength; i++) {
    // Compute phase from the global output index before translating the center
    // into chunk-local coordinates. Subtracting a large input offset first can
    // perturb exact half-sample phases and create periodic clicks at 44.1 kHz.
    const pos = (firstOutput + i) * ratio;
    const center = Math.round(pos) - inputOffset;
    const fraction = pos - Math.floor(pos);
    // Fine quantisation keeps fractions that straddle 0.5 in separate
    // buckets: the sinc argument flips from -fraction to 1-fraction there.
    const phase = Math.round(fraction * 1_000_000);
    let kernel = kernels.get(phase);
    if (!kernel) {
      const offsets: number[] = [];
      const weights: number[] = [];
      let sum = 0;
      const phaseFraction = phase / 1_000_000;
      const centerShift = Math.round(phaseFraction) - phaseFraction;
      for (let k = -half; k <= half; k++) {
        const d = centerShift + k;
        const sinc = d === 0
          ? 2 * cutoff
          : Math.sin(2 * Math.PI * cutoff * d) / (Math.PI * d);
        // Hamming window keeps the sinc's long sidelobes from ringing.
        const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * (k + half)) / (2 * half));
        const weight = sinc * window;
        offsets.push(k);
        weights.push(weight);
        sum += weight;
      }
      kernel = { offsets, weights: new Float32Array(weights), sum };
      kernels.set(phase, kernel);
    }
    let acc = 0;
    for (let t = 0; t < kernel.offsets.length; t++) {
      const idx = center + kernel.offsets[t];
      acc += sample(idx) * kernel.weights[t];
    }
    output[i] = kernel.sum !== 0 ? acc / kernel.sum : sample(center);
  }

  if (state) {
    state.inputSamples = inputEnd;
    state.outputSamples = outputEnd;

    // Keep enough history for the next chunk's first delayed output samples:
    // those windows can reach almost 2 * half samples behind the new boundary.
    if (input.length > 0) {
      const keep = half * 2 + 2;
      const fromInput = Math.min(input.length, keep);
      const fromHistory = Math.min(
        history?.length ?? 0,
        keep - fromInput,
      );
      const nextHistory = state.historyIsInt16
        ? new Int16Array(fromHistory + fromInput)
        : new Float32Array(fromHistory + fromInput);
      if (fromHistory > 0 && history) {
        nextHistory.set(history.subarray(history.length - fromHistory), 0);
      }
      if (fromInput > 0) {
        nextHistory.set(input.subarray(input.length - fromInput), fromHistory);
      }
      state.history = nextHistory;
    }
  }

  return output;
}
export async function PCMtoArray(
  file: fs.File,
  inputRate?: number,
  targetRate?: number
): Promise<Float32Array> {
  if (!file.exists) throw new Error("File does not exist");

  const fileSize = file.size;
  if (fileSize % 2 !== 0) {
    throw new Error(`Invalid PCM data: Byte length (${fileSize}) is not divisible by 2.`);
  }

  const numSamples = fileSize / 2;
  const pcmArray = new Int16Array(numSamples);

  const handle = file.open();
  try {
    const chunkSize = 256 * 1024; // 256KB chunks
    for (let offset = 0; offset < fileSize; offset += chunkSize) {
      const length = Math.min(chunkSize, fileSize - offset);
      handle.offset = offset;
      const bytes = handle.readBytesSync(length);
      const chunk = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
      pcmArray.set(chunk, offset / 2);
    }
  } finally {
    handle.close();
  }

  if (inputRate && targetRate && inputRate !== targetRate) {
    return resample(pcmArray, inputRate, targetRate);
  }

  // Convert to Float32Array
  const float32Array = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    float32Array[i] = pcmArray[i] / 32768.0;
  }
  return float32Array;
}

/**
 * Stream a 16-bit mono PCM file in sample chunks.
 *
 * Hardened against the file-level failures that used to surface mid-pipeline:
 *  - a vanished file is reported with its path instead of a bare ENOENT,
 *  - an odd byte count is truncated to whole samples rather than producing a
 *    misaligned Int16Array (which decodes as garbage and can crash the bridge),
 *  - a short read (file truncated while we walk it) ends the loop cleanly
 *    instead of feeding zero-length chunks to the caller,
 *  - the handle is always closed, even when onChunk throws.
 */
export async function readPCMChunks(
  file: fs.File,
  chunkSize: number, // in samples
  onChunk: (chunk: Float32Array, inputSamples: number) => Promise<void>,
  inputRate?: number,
  targetRate?: number
): Promise<void> {
  if (!file.exists) {
    throw new Error(`Audio data is missing (${file.name}). Please import the file again.`);
  }

  let fileSize = file.size ?? 0;
  if (fileSize === 0) {
    throw new Error(`Audio data is empty (${file.name}). The file may still be transferring.`);
  }
  if (fileSize % 2 !== 0) {
    // Odd length means a truncated write; drop the dangling byte.
    console.warn(`PCM file ${file.name} has an odd byte count (${fileSize}); ignoring last byte.`);
    fileSize -= 1;
  }

  const handle = file.open();
  // One resample state for the whole file: without it each chunk restarts the
  // filter at phase 0 with a zero-padded kernel (an audible click per chunk).
  const resampleState: ResampleState | undefined =
    inputRate && targetRate && inputRate !== targetRate
      ? { inputSamples: 0, outputSamples: 0, history: new Int16Array(0), historyIsInt16: true }
      : undefined;
  try {
    const bytesPerChunk = chunkSize * 2;
    let offset = 0;
    while (offset < fileSize) {
      const length = Math.min(bytesPerChunk, fileSize - offset);
      handle.offset = offset;
      const bytes = handle.readBytesSync(length);

      if (!bytes || bytes.byteLength === 0) {
        // The file shrank under us; stop rather than looping forever.
        console.warn(`PCM read returned no data at offset ${offset} of ${file.name}.`);
        break;
      }

      const sampleCount = Math.floor(bytes.byteLength / 2);
      const pcmChunk = new Int16Array(
        bytes.buffer,
        bytes.byteOffset,
        sampleCount,
      );
      const inputSamples = sampleCount;

      let floatChunk: Float32Array;
      if (inputRate && targetRate && inputRate !== targetRate) {
        floatChunk = resample(pcmChunk, inputRate, targetRate, resampleState);
      } else {
        floatChunk = new Float32Array(pcmChunk.length);
        for (let i = 0; i < pcmChunk.length; i++) {
          floatChunk[i] = pcmChunk[i] / 32768.0;
        }
      }

      await onChunk(floatChunk, inputSamples);
      offset += bytes.byteLength;
    }

    // Emit the FIR look-ahead held back at chunk boundaries. This keeps the
    // concatenated output sample-exact and avoids zero-padding every 5 seconds.
    if (resampleState && inputRate && targetRate && inputRate !== targetRate) {
      const tail = resample(
        new Int16Array(0),
        inputRate,
        targetRate,
        resampleState,
        true,
      );
      if (tail.length > 0) await onChunk(tail, 0);
    }
  } finally {
    try {
      handle.close();
    } catch (error) {
      console.warn("Failed to close PCM handle:", error);
    }
  }
}

export async function writePCMChunk(
  file: fs.File,
  chunk: Float32Array,
  append: boolean
): Promise<void> {
  const pcmChunk = new Int16Array(chunk.length);
  for (let j = 0; j < pcmChunk.length; j++) {
    let val = chunk[j] * 32768.0;
    if (val > 32767) val = 32767;
    else if (val < -32768) val = -32768;
    pcmChunk[j] = val;
  }

  // Write raw little-endian PCM bytes directly. The new expo-file-system
  // API writes Uint8Array without encoding, so we skip the base64 string
  // building that previously dominated the recording hot path.
  await file.write(new Uint8Array(pcmChunk.buffer), { append });
}

/**
 * Force a raw 16-bit mono PCM file to an exact sample count.
 *
 * A streaming denoiser's final flush can emit a few samples more or fewer than
 * the source contained. Those surplus samples are the model's alignment
 * padding at the HEAD of the stream, so they must be dropped — otherwise the
 * audible content is shifted later than the source (and than the video track).
 * If the engine came up short, silence is appended so the timeline still ends
 * exactly where the source did.
 *
 * Copy through a staging file in bounded chunks: the PCM can be hundreds of
 * megabytes, and rewriting the same file in place cannot shrink it.
 */
/**
 * Align a raw PCM staging file to an exact sample count without moving its head.
 * Model startup latency has already been removed by the engine, so any surplus
 * belongs at the tail. A short stream is padded at the tail with silence.
 */
async function alignRawPCMToSampleCount(
  file: fs.File,
  targetSamples: number,
  bytesPerSample: 2 | 4,
): Promise<void> {
  if (!file.exists) throw new Error("Audio data is missing (" + file.name + ").");
  const size = file.size ?? 0;
  if (size % bytesPerSample !== 0) {
    throw new Error("Invalid PCM data in " + file.name + ": byte count is not sample-aligned.");
  }

  const target = Math.floor(targetSamples);
  if (!Number.isFinite(target) || target < 0) throw new Error("Invalid target sample count.");
  const targetBytes = target * bytesPerSample;
  if (size === targetBytes) return;

  const extension = bytesPerSample === 4 ? "f32" : "pcm";
  const aligned = new fs.File(
    fs.Paths.cache,
    "aligned_" + Date.now() + "_" + Math.random().toString(36).slice(2) + "." + extension,
  );
  const source = file.open();
  try {
    source.offset = 0;
    let written = 0;
    const copyBytes = Math.min(size, targetBytes);
    const chunkBytes = 256 * 1024;
    while (written < copyBytes) {
      const length = Math.min(chunkBytes, copyBytes - written);
      const bytes = source.readBytesSync(length);
      if (bytes.byteLength === 0) break;
      await aligned.write(bytes, { append: written > 0 });
      written += bytes.byteLength;
    }
    while (written < targetBytes) {
      const length = Math.min(chunkBytes, targetBytes - written);
      await aligned.write(new Uint8Array(length), { append: true });
      written += length;
    }
  } finally {
    source.close();
  }

  try {
    await aligned.move(file, { overwrite: true });
  } catch (error) {
    if (aligned.exists) {
      try { aligned.delete(); } catch { /* preserve the original error */ }
    }
    throw error;
  }
}

export async function alignPCMToSampleCount(
  file: fs.File,
  targetSamples: number,
): Promise<void> {
  await alignRawPCMToSampleCount(file, targetSamples, 2);
}

export async function alignFloatPCMToSampleCount(
  file: fs.File,
  targetSamples: number,
): Promise<void> {
  await alignRawPCMToSampleCount(file, targetSamples, 4);
}

/** Write denoised samples losslessly as little-endian Float32 until peak analysis. */
export async function writeFloatPCMChunk(
  file: fs.File,
  chunk: Float32Array,
  append: boolean,
): Promise<void> {
  await file.write(
    new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
    { append },
  );
}

/**
 * Convert Float32 PCM to 16-bit PCM using one whole-file gain value.
 * This preserves the waveform shape: no hard clipping, brick-wall limiting,
 * or block-to-block gain changes are introduced.
 */
export async function convertFloatPCMToInt16PCM(
  sourceFile: fs.File,
  outputFile: fs.File,
  targetPeakDb = -2.0,
): Promise<{ peak: number; gain: number }> {
  if (!sourceFile.exists) throw new Error("Float PCM is missing (" + sourceFile.name + ").");
  const size = sourceFile.size ?? 0;
  if (size === 0 || size % 4 !== 0) {
    throw new Error("Invalid Float32 PCM data in " + sourceFile.name + ".");
  }

  const bytesPerRead = 1024 * 1024;
  let peak = 0;
  const scan = sourceFile.open();
  try {
    let offset = 0;
    while (offset < size) {
      scan.offset = offset;
      const bytes = scan.readBytesSync(Math.min(bytesPerRead, size - offset));
      if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) {
        throw new Error("Could not read complete Float32 samples from " + sourceFile.name + ".");
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < bytes.byteLength; i += 4) {
        const value = view.getFloat32(i, true);
        if (Number.isFinite(value)) peak = Math.max(peak, Math.abs(value));
      }
      offset += bytes.byteLength;
    }
  } finally {
    scan.close();
  }

  const safePeakDb = Math.min(0, targetPeakDb);
  const ceiling = Math.pow(10, safePeakDb / 20);
  const gain = peak > ceiling ? ceiling / peak : 1;
  if (outputFile.exists) outputFile.delete();

  const input = sourceFile.open();
  try {
    let offset = 0;
    let writtenSamples = 0;
    while (offset < size) {
      input.offset = offset;
      const bytes = input.readBytesSync(Math.min(bytesPerRead, size - offset));
      if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) {
        throw new Error("Could not convert complete Float32 samples from " + sourceFile.name + ".");
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const pcm = new Int16Array(bytes.byteLength / 4);
      for (let i = 0; i < pcm.length; i++) {
        const raw = view.getFloat32(i * 4, true);
        const scaled = (Number.isFinite(raw) ? raw : 0) * gain * 32768;
        pcm[i] = Math.max(-32768, Math.min(32767, Math.round(scaled)));
      }
      await outputFile.write(new Uint8Array(pcm.buffer), {
        append: writtenSamples > 0,
      });
      writtenSamples += pcm.length;
      offset += bytes.byteLength;
    }
    if (writtenSamples !== size / 4) {
      throw new Error("Float32 to PCM conversion was incomplete for " + sourceFile.name + ".");
    }
  } finally {
    input.close();
  }

  if (gain < 1) {
    console.info("Applied " + (20 * Math.log10(gain)).toFixed(2) +
      " dB of constant peak headroom before 16-bit PCM export.");
  }
  return { peak, gain };
}

export async function ArraytoPCM(f32array: Float32Array): Promise<fs.File> {
  const outputFile = new fs.File(fs.Paths.cache, `processed_${Date.now()}.pcm`);

  // Process and write in chunks to avoid large intermediate buffers
  const chunkSize = 65536; // 64K samples = 128KB
  for (let i = 0; i < f32array.length; i += chunkSize) {
    const end = Math.min(i + chunkSize, f32array.length);
    const pcmChunk = new Int16Array(end - i);

    for (let j = 0; j < pcmChunk.length; j++) {
      let val = f32array[i + j] * 32768.0;
      if (val > 32767) val = 32767;
      else if (val < -32768) val = -32768;
      pcmChunk[j] = val;
    }

    const bytes = new Uint8Array(pcmChunk.buffer);
    let binaryString = "";
    const step = 8192;
    for (let k = 0; k < bytes.length; k += step) {
      const end = Math.min(k + step, bytes.length);
      for (let i = k; i < end; i++) binaryString += String.fromCharCode(bytes[i]);
    }
    const base64 = btoa(binaryString);

    await outputFile.write(base64, {
      encoding: "base64",
      append: i > 0,
    });
  }

  return outputFile;
}
export async function saveToDevice(
  file: fs.File,
  albumName = "DeepDenoiser",
  category?: SaveCategory,
): Promise<void> {
  const { saveDirectoryUri } = await getSettings();
  if (saveDirectoryUri && category) {
    const saved = await saveToChosenDirectory(file, category);
    if (!saved) throw new Error("The selected save folder is no longer available.");
    trackAppEvent("save_file");
    return;
  }

  const { status } = await requestPermissionsAsync();
  if (status !== "granted") {
    throw new Error("Media library access is required to save files. Grant storage permission in Settings.");
  }
  try {
    const album = await Album.get(albumName);
    if (album) {
      await Asset.create(file.uri, album);
    } else {
      await Album.create(albumName, [file.uri]);
    }
    trackAppEvent("save_file");
  } catch (e) {
    console.error("Failed to save file to device:", e);
    throw new Error(
      `Failed to save file to device: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
/**
 * Remux a denoised audio track into the original video container.
 *
 * MediaMuxer cannot consume PCM in MP4, so the WAV is first transcoded to AAC.
 * Each step is validated before the next begins: a transcode that produces no
 * bytes used to surface much later as an opaque "Merge failed", and a mux that
 * silently wrote nothing produced a 0-byte MP4 that downloaded as "corrupt".
 */
export /** Container duration in microseconds, or null when the OS cannot report it. */
async function audioDurationUs(file: fs.File): Promise<number | null> {
  try {
    return await getMediaDurationUs(file.uri);
  } catch {
    return null;
  }
}

export async function mergeAudioVideo(
  video: fs.File,
  audio: fs.File,
  trim?: { startUs: number; endUs: number; trimmed: boolean },
  audioOffsetUs = 0,
): Promise<fs.File> {
  let transcodedAudio: fs.File | null = null;
  try {
    if (!video.exists) {
      throw new Error(`Source video is missing (${video.name}). Import it again.`);
    }
    if (!audio.exists) {
      throw new Error(`Denoised audio is missing (${audio.name}). Run the denoise again.`);
    }

    transcodedAudio = new fs.File(fs.Paths.cache, `denoised_${Date.now()}.m4a`);
    await extractAndTranscodeAudio(
      audio.uri,
      transcodedAudio.uri,
      128000, // 128kbps AAC
    );

    if (!transcodedAudio.exists || (transcodedAudio.size ?? 0) === 0) {
      throw new Error("Audio could not be encoded for the video container.");
    }

    // A short transcode is the classic "only the first seconds are denoised"
    // failure: Litr resolves onCompleted without asserting it wrote the whole
    // input, and the mux happily caps audio at the video duration. Compare
    // encoded duration against the WAV we fed in and fail loudly instead.
    const wavDurationUs = await audioDurationUs(audio);
    const encodedDurationUs = await audioDurationUs(transcodedAudio);
    if (
      wavDurationUs !== null &&
      encodedDurationUs !== null &&
      encodedDurationUs + 250_000 < wavDurationUs
    ) {
      throw new Error(
        `Audio encode was truncated (${(encodedDurationUs / 1_000_000).toFixed(1)}s of ${(wavDurationUs / 1_000_000).toFixed(1)}s). The video was not saved — retry, or export audio only.`,
      );
    }

    const outputFile = new fs.File(fs.Paths.cache, `denoised_${Date.now()}.mp4`);
    await mixAudioVideo(
      video.uri,
      transcodedAudio.uri,
      outputFile.uri,
      {
        enabled: trim?.trimmed ?? false,
        startUs: trim?.startUs ?? 0,
        endUs: trim?.endUs ?? 0,
        audioOffsetUs,
      },
    );

    if (!outputFile.exists || (outputFile.size ?? 0) === 0) {
      throw new Error("Merging produced an empty video file.");
    }
    return outputFile;
  } catch (error) {
    console.error("Failed to merge audio and video.", error);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Merge failed: ${detail}`);
  } finally {
    // The AAC intermediate is never needed after a mux attempt.
    if (transcodedAudio?.exists) {
      try {
        transcodedAudio.delete();
      } catch (error) {
        console.warn("Failed to delete intermediate AAC:", error);
      }
    }
  }
}

export function sanitizeFileName(name: string): string {
  return name
    .replaceAll(ILLEGAL_FS_CHARS, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .trim() || 'denoised';
}

export function renameFile(file: fs.File, newName: string): fs.File {
  const safeName = sanitizeFileName(newName);
  const checkPath = new fs.File(fs.Paths.cache, encodeURIComponent(safeName));
  if (checkPath.exists) checkPath.delete();
  file.rename(safeName);
  return file;
}
