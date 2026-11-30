/**
 * DPDFNet streaming inference adapter.
 *
 * The official DPDFNet streaming export has a different contract from GTCRN:
 * each 160-sample hop is transformed with a 320-point Vorbis-window STFT,
 * then the graph consumes { spec, state_in } and returns
 * { spec_e, state_out }. The recurrent state must be carried frame-to-frame.
 *
 * This front end follows sherpa-onnx's OnlineSpeechDenoiserStftImpl:
 * 160-sample hop -> 320-sample analysis window -> DFT -> DPDFNet
 * -> inverse DFT -> Vorbis-window overlap-add.
 *
 * The first overlap-add hop is withheld. We emit it as leading zeros so the
 * engine preserves the input/output length contract used by file and video
 * processing. The caller trims the 160-sample alignment delay once.
 */

import { InferenceSession, Tensor } from "onnxruntime-react-native";

import type { ModelDescriptor, ModelId } from "./registry";
import type { DenoiseEngine, DenoiseOptions, StreamStep } from "./runtime";
import { applyStrength, strengthToMix } from "./strength";
import { preferredIntraOpThreads } from "./sessionOptions";

const FFT = 320;
const HOP = 160;
const BINS = FFT / 2 + 1;
const SPEC_VALUES = BINS * 2;

// These are part of the official dpdfnet_16khz profile emitted by
// Ceva-IP/DPDFNet's ONNX exporter: 32 ERB bands and 96 deep-filter bins.
const ERB_BINS = 32;
const SPEC_NORM_BINS = 96;
const INITIAL_NORM_VALUES = ERB_BINS + SPEC_NORM_BINS;

type TensorShapeMetadata = {
  shape?: readonly (number | string)[];
};

function createInitialState(stateSize: number): Float32Array {
  if (stateSize < INITIAL_NORM_VALUES) {
    throw new Error(
      "Invalid DPDFNet state vector: expected at least " +
        INITIAL_NORM_VALUES +
        " values, got " +
        stateSize,
    );
  }

  const state = new Float32Array(stateSize);

  // ErbNorm.initial_state(): evenly spaced mean from -60 dB to -90 dB.
  for (let i = 0; i < ERB_BINS; i++) {
    state[i] = -60 + (i * (-30 / (ERB_BINS - 1)));
  }

  // SpecNorm.initial_state(): evenly spaced power estimate from 0.001 to
  // 0.0001. The remaining recurrent/cache state starts at zero.
  for (let i = 0; i < SPEC_NORM_BINS; i++) {
    state[ERB_BINS + i] =
      0.001 + (i * ((0.0001 - 0.001) / (SPEC_NORM_BINS - 1)));
  }

  return state;
}

export class DpdfnetAdapter implements DenoiseEngine {
  readonly sampleRate = 16000;
  readonly alignmentDelaySamples = HOP;
  readonly alignmentPrefixSamples = 0;
  readonly modelId: ModelId;

  private session: InferenceSession | null = null;
  private initialState = new Float32Array(0);
  private state = new Float32Array(0);
  private stateTensor: Tensor | null = null;
  private specTensor: Tensor | null = null;

  private readonly window = new Float32Array(FFT);
  private readonly analysis = new Float32Array(FFT);
  private readonly overlapAdd = new Float32Array(FFT);
  private readonly fftInput = new Float32Array(FFT);
  private readonly fftOutput = new Float32Array(SPEC_VALUES);
  private readonly enhancedFft = new Float32Array(SPEC_VALUES);
  private readonly ifftOutput = new Float32Array(FFT);
  private readonly spec = new Float32Array(SPEC_VALUES);
  private readonly zeroHop = new Float32Array(HOP);
  private readonly lastInputHop = new Float32Array(HOP);

  // Precomputed DFT tables. DPDFNet's FFT size is 320 (not a power of two),
  // so use the same direct DFT as sherpa-onnx rather than a radix-2 FFT.
  private readonly cosForward = new Float64Array(BINS * FFT);
  private readonly sinForward = new Float64Array(BINS * FFT);
  private readonly cosInverse = new Float64Array(BINS * FFT);
  private readonly sinInverse = new Float64Array(BINS * FFT);

  private primed = false;
  private hasLastInputHop = false;

  constructor(model: ModelDescriptor) {
    this.modelId = model.id;

    const half = FFT / 2;
    for (let i = 0; i < FFT; i++) {
      const s = Math.sin((0.5 * Math.PI * (i + 0.5)) / half);
      this.window[i] = Math.sin(0.5 * Math.PI * s * s);
    }

    const tau = 2 * Math.PI;
    for (let k = 0; k < BINS; k++) {
      for (let n = 0; n < FFT; n++) {
        const angle = (tau * k * n) / FFT;
        const index = k * FFT + n;
        const cosine = Math.cos(angle);
        const sine = Math.sin(angle);
        this.cosForward[index] = cosine;
        this.sinForward[index] = sine;
        this.cosInverse[index] = cosine;
        this.sinInverse[index] = sine;
      }
    }
  }

  async load(path: string): Promise<void> {
    const options: InferenceSession.SessionOptions = {
      executionProviders: ["xnnpack", "cpu"],
      graphOptimizationLevel: "all",
      interOpNumThreads: 1,
      intraOpNumThreads: preferredIntraOpThreads(),
    };

    try {
      this.session = await InferenceSession.create(path, options);
    } catch {
      // Keep compatibility with ORT builds that cannot mix XNNPACK and CPU EP.
      this.session = await InferenceSession.create(path, {
        ...options,
        executionProviders: ["cpu"],
      });
    }

    const inputNames = this.session.inputNames;
    const outputNames = this.session.outputNames;
    if (!inputNames.includes("spec") || !inputNames.includes("state_in")) {
      await this.release();
      throw new Error(
        "Invalid DPDFNet model inputs. Expected spec and state_in.",
      );
    }
    if (!outputNames.includes("spec_e") || !outputNames.includes("state_out")) {
      await this.release();
      throw new Error(
        "Invalid DPDFNet model outputs. Expected spec_e and state_out.",
      );
    }

    const stateInputIndex = inputNames.indexOf("state_in");
    const metadata = this.session.inputMetadata as readonly TensorShapeMetadata[];
    const stateShape = metadata[stateInputIndex]?.shape;
    const stateSize =
      stateShape && stateShape.length === 1 && typeof stateShape[0] === "number"
        ? stateShape[0]
        : 0;

    if (!Number.isInteger(stateSize) || stateSize < INITIAL_NORM_VALUES) {
      await this.release();
      throw new Error(
        "Could not determine a valid DPDFNet recurrent-state size from the ORT model.",
      );
    }

    const specInputIndex = inputNames.indexOf("spec");
    const specShape = metadata[specInputIndex]?.shape;
    const expectedSpecShape = [1, 1, BINS, 2];
    if (
      !specShape ||
      specShape.length !== expectedSpecShape.length ||
      specShape.some(
        (dimension, index) =>
          typeof dimension === "number" &&
          dimension !== expectedSpecShape[index],
      )
    ) {
      await this.release();
      throw new Error(
        "Invalid DPDFNet spectrum input shape. Expected [1, 1, 161, 2].",
      );
    }

    this.initialState = createInitialState(stateSize);
    this.state = this.initialState.slice();
    this.specTensor = new Tensor("float32", this.spec, [1, 1, BINS, 2]);
    this.stateTensor = new Tensor("float32", this.state, [stateSize]);
    this.resetStream();
  }

  /** Clear recurrent and overlap-add state before a new file or recording. */
  resetStream(): void {
    this.state.set(this.initialState);
    this.analysis.fill(0);
    this.overlapAdd.fill(0);
    this.lastInputHop.fill(0);
    this.primed = false;
    this.hasLastInputHop = false;
  }

  async denoiseStream(
    pcm: Float32Array,
    options: DenoiseOptions = {},
  ): Promise<StreamStep> {
    if (!this.session || !this.specTensor || !this.stateTensor) {
      throw new Error("DPDFNet session is not loaded");
    }

    const hops = Math.floor(pcm.length / HOP);
    const consumed = hops * HOP;
    if (hops === 0) {
      return { pcm: new Float32Array(0), rest: pcm };
    }

    const wet = new Float32Array(consumed);
    const dry = new Float32Array(consumed);

    for (let i = 0; i < hops; i++) {
      const offset = i * HOP;
      const hop = pcm.subarray(offset, offset + HOP);

      // The current wet hop is the previous input hop after overlap-add.
      // Preserve the same delay in the dry path for correct strength mixing,
      // including the first hop of a later 5-second file-processing chunk.
      if (this.hasLastInputHop) {
        dry.set(this.lastInputHop, offset);
      }

      await this.processHop(hop, wet, offset);
      this.lastInputHop.set(hop);
      this.hasLastInputHop = true;

      if (i % 32 === 0) {
        options.onProgress?.((i + 1) / hops);
      }
    }

    options.onProgress?.(1);
    return {
      pcm: applyStrength(wet, dry, strengthToMix(options.strength ?? 100)),
      rest: pcm.slice(consumed),
    };
  }

  async denoiseFinal(
    rest: Float32Array,
    options: DenoiseOptions = {},
  ): Promise<StreamStep> {
    if (!this.session || !this.specTensor || !this.stateTensor) {
      throw new Error("DPDFNet session is not loaded");
    }

    if (rest.length === 0 && !this.hasLastInputHop) {
      return { pcm: new Float32Array(0), rest };
    }

    const pendingHops = Math.ceil(rest.length / HOP);
    if (pendingHops === 0) {
      // Flush the final full hop whose overlap-add output was withheld.
      const wet = new Float32Array(HOP);
      await this.processHop(this.zeroHop, wet, 0);
      const dry = this.lastInputHop.slice();
      const mixed = applyStrength(
        wet,
        dry,
        strengthToMix(options.strength ?? 100),
      );
      this.resetStream();
      options.onProgress?.(1);
      return { pcm: mixed, rest: new Float32Array(0) };
    }

    // Each padded hop releases the preceding hop. One extra zero hop releases
    // the final partial input hop. Keep the initial zero-delay slot so the
    // caller can trim exactly one HOP from the combined output stream.
    const wet = new Float32Array((pendingHops + 1) * HOP);
    const dry = new Float32Array((pendingHops + 1) * HOP);

    if (this.hasLastInputHop) {
      dry.set(this.lastInputHop, 0);
    }

    for (let i = 0; i < pendingHops; i++) {
      const sourceStart = i * HOP;
      const sourceEnd = Math.min(sourceStart + HOP, rest.length);
      const paddedHop = new Float32Array(HOP);
      paddedHop.set(rest.subarray(sourceStart, sourceEnd));
      await this.processHop(paddedHop, wet, i * HOP);

      // The output generated by the next hop corresponds to this input hop.
      dry.set(paddedHop, (i + 1) * HOP);
    }

    await this.processHop(this.zeroHop, wet, pendingHops * HOP);

    const mixed = applyStrength(
      wet,
      dry,
      strengthToMix(options.strength ?? 100),
    );
    const outputLength = HOP + rest.length;
    const output = mixed.subarray(0, outputLength).slice();

    // DPDFNet's recurrent and overlap-add state belongs to one recording/file.
    // The next run starts from the official initial-state vector.
    this.resetStream();
    options.onProgress?.(1);
    return { pcm: output, rest: new Float32Array(0) };
  }

  async denoise(
    pcm: Float32Array,
    options: DenoiseOptions = {},
  ): Promise<Float32Array> {
    this.resetStream();
    const head = await this.denoiseStream(pcm, options);
    const tail = await this.denoiseFinal(head.rest, options);
    const combined = new Float32Array(head.pcm.length + tail.pcm.length);
    combined.set(head.pcm, 0);
    combined.set(tail.pcm, head.pcm.length);
    return combined.subarray(this.alignmentDelaySamples).slice();
  }

  async release(): Promise<void> {
    if (this.session) {
      await this.session.release();
      this.session = null;
    }
    this.specTensor = null;
    this.stateTensor = null;
    this.initialState = new Float32Array(0);
    this.state = new Float32Array(0);
    this.resetStream();
  }

  /** One DPDFNet hop: Vorbis STFT -> stateful graph -> inverse STFT -> OLA. */
  private async processHop(
    hop: Float32Array,
    dest: Float32Array,
    offset: number,
  ): Promise<void> {
    if (!this.session || !this.specTensor || !this.stateTensor) {
      throw new Error("DPDFNet session is not loaded");
    }

    this.analysis.copyWithin(0, HOP);
    this.analysis.set(hop, FFT - HOP);
    for (let i = 0; i < FFT; i++) {
      this.fftInput[i] = this.analysis[i] * this.window[i];
    }

    this.forwardDft(this.fftInput, this.fftOutput);
    this.spec.set(this.fftOutput);

    const results = await this.session.run({
      spec: this.specTensor,
      state_in: this.stateTensor,
    });

    const enhanced = results.spec_e?.data as Float32Array | undefined;
    const nextState = results.state_out?.data as Float32Array | undefined;
    if (
      !enhanced ||
      enhanced.length !== SPEC_VALUES ||
      !nextState ||
      nextState.length !== this.state.length
    ) {
      throw new Error("DPDFNet returned an unexpected spectrum or state shape.");
    }

    this.enhancedFft.set(enhanced);
    this.state.set(nextState);

    this.inverseDft(this.enhancedFft, this.ifftOutput);

    this.overlapAdd.copyWithin(0, HOP);
    this.overlapAdd.fill(0, FFT - HOP);
    for (let i = 0; i < FFT; i++) {
      this.overlapAdd[i] += this.ifftOutput[i] * this.window[i];
    }

    if (!this.primed) {
      // The first overlap-add hop is not settled yet. Keep the matching output
      // slot at zero; the next hop will release this hop's enhanced samples.
      this.primed = true;
      return;
    }

    dest.set(this.overlapAdd.subarray(0, HOP), offset);
  }

  private forwardDft(input: Float32Array, output: Float32Array): void {
    for (let k = 0; k < BINS; k++) {
      let real = 0;
      let imag = 0;
      const tableOffset = k * FFT;
      for (let n = 0; n < FFT; n++) {
        const value = input[n];
        real += value * this.cosForward[tableOffset + n];
        imag -= value * this.sinForward[tableOffset + n];
      }
      output[k * 2] = real;
      output[k * 2 + 1] = imag;
    }
  }

  private inverseDft(input: Float32Array, output: Float32Array): void {
    for (let n = 0; n < FFT; n++) {
      let sum = input[0];
      sum += input[(BINS - 1) * 2] * ((n & 1) === 0 ? 1 : -1);
      for (let k = 1; k < BINS - 1; k++) {
        const tableIndex = k * FFT + n;
        const real = input[k * 2];
        const imag = input[k * 2 + 1];
        sum +=
          2 *
          (real * this.cosInverse[tableIndex] -
            imag * this.sinInverse[tableIndex]);
      }
      output[n] = sum / FFT;
    }
  }
}
