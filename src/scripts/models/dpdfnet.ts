/**
 * DPDFNet streaming inference adapter.
 *
 * The official DPDFNet streaming export has a different contract from GTCRN:
 * each 160-sample hop is transformed with a 320-point Vorbis-window STFT,
 * then the graph consumes { spec, state_in } and returns
 * { spec_e, state_out }. The recurrent state must be carried frame-to-frame.
 *
 * The causal front end matches the official DPDFNet StreamEnhancer:
 * wait for a complete 320-sample window, then advance by 160 samples per
 * inference. Its first 160 output samples are delayed by one hop; the adapter
 * emits that alignment slot as silence so file and video pipelines can trim
 * the delay exactly once.
 */

import { InferenceSession, Tensor } from "onnxruntime-react-native";

import type { ModelDescriptor, ModelId } from "./registry";
import type { DenoiseEngine, DenoiseOptions, StreamStep } from "./runtime";
import { mixAlignedInPlace, strengthToMix } from "./strength";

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
  private feeds: Record<string, Tensor> | null = null;

  private readonly window = new Float32Array(FFT);
  private readonly analysis = new Float32Array(FFT);
  private readonly overlapAdd = new Float32Array(FFT);
  private readonly fftInput = new Float32Array(FFT);
  private readonly fftOutput = new Float32Array(SPEC_VALUES);
  private readonly enhancedFft = new Float32Array(SPEC_VALUES);
  private readonly ifftOutput = new Float32Array(FFT);
  private readonly spec = new Float32Array(SPEC_VALUES);
  private readonly zeroHop = new Float32Array(HOP);
  private readonly pendingHop = new Float32Array(HOP);
  private readonly lastInputHop = new Float32Array(HOP);

  // 320 = 5 * 64. Use a mixed-radix FFT instead of the previous O(N²)
  // direct DFT. The transform scratch is reused for every 10 ms hop.
  private readonly transformInputReal = new Float64Array(FFT);
  private readonly transformInputImag = new Float64Array(FFT);
  private readonly transformOutputReal = new Float64Array(FFT);
  private readonly transformOutputImag = new Float64Array(FFT);
  private readonly transformStageReal = new Float64Array(FFT);
  private readonly transformStageImag = new Float64Array(FFT);
  private readonly radixReal = new Float64Array(64);
  private readonly radixImag = new Float64Array(64);
  private readonly radixBitReverse = new Uint8Array(64);
  private readonly radixCos = new Float64Array(32);
  private readonly radixSin = new Float64Array(32);
  private readonly twiddleCos = new Float64Array(FFT);
  private readonly twiddleSin = new Float64Array(FFT);
  private readonly fiveCos = new Float64Array(25);
  private readonly fiveSin = new Float64Array(25);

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
    let bits = 0;
    while (1 << bits < 64) bits++;
    for (let i = 0; i < 64; i++) {
      let reversed = 0;
      for (let bit = 0; bit < bits; bit++) {
        reversed = (reversed << 1) | ((i >> bit) & 1);
      }
      this.radixBitReverse[i] = reversed;
    }
    for (let k = 0; k < 32; k++) {
      const angle = (tau * k) / 64;
      this.radixCos[k] = Math.cos(angle);
      this.radixSin[k] = Math.sin(angle);
    }
    for (let n2 = 0; n2 < 5; n2++) {
      for (let k1 = 0; k1 < 64; k1++) {
        const angle = (tau * n2 * k1) / FFT;
        const index = n2 * 64 + k1;
        this.twiddleCos[index] = Math.cos(angle);
        this.twiddleSin[index] = Math.sin(angle);
      }
      for (let k2 = 0; k2 < 5; k2++) {
        const angle = (tau * n2 * k2) / 5;
        const index = n2 * 5 + k2;
        this.fiveCos[index] = Math.cos(angle);
        this.fiveSin[index] = Math.sin(angle);
      }
    }
  }

  async load(path: string): Promise<void> {
    const options: InferenceSession.SessionOptions = {
      executionProviders: ["xnnpack", "cpu"],
      graphOptimizationLevel: "all",
      executionMode: "sequential",
      // Every recurrent inference uses the same tensor shapes. Keep ORT's
      // CPU arena and memory-pattern planner enabled to reuse native buffers.
      enableCpuMemArena: true,
      enableMemPattern: true,
      // XNNPACK owns its own worker pool. Keeping ORT's pool at one thread
      // avoids pool contention on Android during frame-by-frame inference.
      interOpNumThreads: 1,
      intraOpNumThreads: 1,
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
    this.feeds = {
      spec: this.specTensor,
      state_in: this.stateTensor,
    };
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
    if (!this.session || !this.specTensor || !this.stateTensor || !this.feeds) {
      throw new Error("DPDFNet session is not loaded");
    }

    const hops = Math.floor(pcm.length / HOP);
    const consumed = hops * HOP;
    if (hops === 0) {
      return { pcm: new Float32Array(0), rest: pcm };
    }

    const wet = new Float32Array(consumed);
    const mix = strengthToMix(options.strength ?? 100);

    for (let i = 0; i < hops; i++) {
      const offset = i * HOP;
      const hop = pcm.subarray(offset, offset + HOP);
      await this.processHop(hop, wet, offset);

      // The overlap-add output corresponds to the previous input hop. Mix
      // directly into the wet buffer, reusing the one-hop dry history.
      mixAlignedInPlace(wet, this.lastInputHop, mix, offset, 0, HOP);
      this.lastInputHop.set(hop);
      this.hasLastInputHop = true;

      if (i % 32 === 0) {
        options.onProgress?.((i + 1) / hops);
      }
    }

    options.onProgress?.(1);
    return {
      pcm: wet,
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
      mixAlignedInPlace(
        wet,
        this.lastInputHop,
        strengthToMix(options.strength ?? 100),
      );
      this.resetStream();
      options.onProgress?.(1);
      return { pcm: wet, rest: new Float32Array(0) };
    }

    // Each padded hop releases the preceding hop. One extra zero hop releases
    // the final partial input hop. Keep the initial zero-delay slot so the
    // caller can trim exactly one HOP from the combined output stream.
    const wet = new Float32Array((pendingHops + 1) * HOP);
    const mix = strengthToMix(options.strength ?? 100);

    for (let i = 0; i < pendingHops; i++) {
      const sourceStart = i * HOP;
      const sourceEnd = Math.min(sourceStart + HOP, rest.length);
      this.pendingHop.fill(0);
      this.pendingHop.set(rest.subarray(sourceStart, sourceEnd));
      await this.processHop(this.pendingHop, wet, i * HOP);

      // Each output hop corresponds to the saved preceding input hop.
      mixAlignedInPlace(wet, this.lastInputHop, mix, i * HOP, 0, HOP);
      this.lastInputHop.set(this.pendingHop);
      this.hasLastInputHop = true;
    }

    await this.processHop(this.zeroHop, wet, pendingHops * HOP);
    mixAlignedInPlace(wet, this.lastInputHop, mix, pendingHops * HOP, 0, HOP);

    const outputLength = HOP + rest.length;
    const output = wet.slice(0, outputLength);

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
    this.feeds = null;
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

    // Match the upstream causal frontend: the first ONNX frame must contain
    // 320 real samples, not 160 samples preceded by artificial silence. The
    // empty output slot is the one-hop alignment delay trimmed by callers.
    if (!this.primed) {
      this.primed = true;
      return;
    }

    for (let i = 0; i < FFT; i++) {
      this.fftInput[i] = this.analysis[i] * this.window[i];
    }

    this.forwardDft(this.fftInput, this.fftOutput);
    this.spec.set(this.fftOutput);

    const results = await this.session.run(this.feeds);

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

    dest.set(this.overlapAdd.subarray(0, HOP), offset);
  }

  private forwardDft(input: Float32Array, output: Float32Array): void {
    this.transformInputReal.set(input);
    this.transformInputImag.fill(0);
    this.transform320(false);
    for (let k = 0; k < BINS; k++) {
      output[k * 2] = this.transformOutputReal[k];
      output[k * 2 + 1] = this.transformOutputImag[k];
    }
  }

  private inverseDft(input: Float32Array, output: Float32Array): void {
    this.transformInputReal.fill(0);
    this.transformInputImag.fill(0);
    for (let k = 0; k < BINS; k++) {
      const real = input[k * 2];
      const imag = input[k * 2 + 1];
      this.transformInputReal[k] = real;
      this.transformInputImag[k] = imag;
      if (k > 0 && k < BINS - 1) {
        const mirrored = FFT - k;
        this.transformInputReal[mirrored] = real;
        this.transformInputImag[mirrored] = -imag;
      }
    }
    this.transform320(true);
    for (let n = 0; n < FFT; n++) {
      output[n] = this.transformOutputReal[n];
    }
  }

  /**
   * Mixed-radix 320-point complex FFT. Forward factorization is 64 followed by
   * 5; inverse applies the reverse order. Each call uses only preallocated
   * typed arrays and O(N log N) work.
   */
  private transform320(inverse: boolean): void {
    const stageReal = this.transformStageReal;
    const stageImag = this.transformStageImag;

    if (!inverse) {
      // Five independent 64-point FFTs over x[n2 + 5*n1].
      for (let n2 = 0; n2 < 5; n2++) {
        for (let n1 = 0; n1 < 64; n1++) {
          const source = n2 + 5 * n1;
          this.radixReal[n1] = this.transformInputReal[source];
          this.radixImag[n1] = this.transformInputImag[source];
        }
        this.transform64(false);
        const row = n2 * 64;
        for (let k1 = 0; k1 < 64; k1++) {
          stageReal[row + k1] = this.radixReal[k1];
          stageImag[row + k1] = this.radixImag[k1];
        }
      }

      // Apply the 320-point twiddle, then the five-point DFT.
      for (let k1 = 0; k1 < 64; k1++) {
        for (let n2 = 0; n2 < 5; n2++) {
          const index = n2 * 64 + k1;
          const real = stageReal[index];
          const imag = stageImag[index];
          const cosine = this.twiddleCos[index];
          const sine = this.twiddleSin[index];
          // Multiply by exp(-i * angle).
          this.radixReal[n2] = real * cosine + imag * sine;
          this.radixImag[n2] = imag * cosine - real * sine;
        }

        for (let k2 = 0; k2 < 5; k2++) {
          let real = 0;
          let imag = 0;
          for (let n2 = 0; n2 < 5; n2++) {
            const table = n2 * 5 + k2;
            const cosine = this.fiveCos[table];
            const sine = this.fiveSin[table];
            const sampleReal = this.radixReal[n2];
            const sampleImag = this.radixImag[n2];
            real += sampleReal * cosine + sampleImag * sine;
            imag += sampleImag * cosine - sampleReal * sine;
          }
          const destination = k1 + 64 * k2;
          this.transformOutputReal[destination] = real;
          this.transformOutputImag[destination] = imag;
        }
      }
      return;
    }

    // Inverse: five-point inverse along k2, inverse twiddle, then 64-point
    // inverse along k1. The 1/5 and 1/64 scaling gives the standard 1/320.
    for (let k1 = 0; k1 < 64; k1++) {
      for (let n2 = 0; n2 < 5; n2++) {
        let real = 0;
        let imag = 0;
        for (let k2 = 0; k2 < 5; k2++) {
          const source = k1 + 64 * k2;
          const table = n2 * 5 + k2;
          const cosine = this.fiveCos[table];
          const sine = this.fiveSin[table];
          const sampleReal = this.transformInputReal[source];
          const sampleImag = this.transformInputImag[source];
          // Multiply by exp(+i * angle).
          real += sampleReal * cosine - sampleImag * sine;
          imag += sampleReal * sine + sampleImag * cosine;
        }
        real /= 5;
        imag /= 5;

        const index = n2 * 64 + k1;
        const cosine = this.twiddleCos[index];
        const sine = this.twiddleSin[index];
        // Multiply by exp(+i * twiddle angle).
        stageReal[index] = real * cosine - imag * sine;
        stageImag[index] = real * sine + imag * cosine;
      }
    }

    for (let n2 = 0; n2 < 5; n2++) {
      const row = n2 * 64;
      for (let k1 = 0; k1 < 64; k1++) {
        this.radixReal[k1] = stageReal[row + k1];
        this.radixImag[k1] = stageImag[row + k1];
      }
      this.transform64(true);
      for (let n1 = 0; n1 < 64; n1++) {
        const destination = n2 + 5 * n1;
        this.transformOutputReal[destination] = this.radixReal[n1];
        this.transformOutputImag[destination] = this.radixImag[n1];
      }
    }
  }

  /** In-place radix-2 64-point complex FFT over the reusable work arrays. */
  private transform64(inverse: boolean): void {
    const real = this.radixReal;
    const imag = this.radixImag;
    for (let i = 0; i < 64; i++) {
      const j = this.radixBitReverse[i];
      if (i < j) {
        let value = real[i];
        real[i] = real[j];
        real[j] = value;
        value = imag[i];
        imag[i] = imag[j];
        imag[j] = value;
      }
    }

    const sign = inverse ? 1 : -1;
    for (let length = 2; length <= 64; length <<= 1) {
      const half = length >> 1;
      const tableStep = 64 / length;
      for (let start = 0; start < 64; start += length) {
        for (let k = 0; k < half; k++) {
          const table = k * tableStep;
          const cosine = this.radixCos[table];
          const sine = this.radixSin[table] * sign;
          const a = start + k;
          const b = a + half;
          const productReal = real[b] * cosine - imag[b] * sine;
          const productImag = real[b] * sine + imag[b] * cosine;
          real[b] = real[a] - productReal;
          imag[b] = imag[a] - productImag;
          real[a] += productReal;
          imag[a] += productImag;
        }
      }
    }

    if (inverse) {
      for (let i = 0; i < 64; i++) {
        real[i] /= 64;
        imag[i] /= 64;
      }
    }
  }
}
