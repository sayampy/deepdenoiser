/**
 * Model registry.
 *
 * DeepDenoiser supports models with genuinely different inference contracts:
 *
 *  - DeepFilterNet3 is a recurrent frame-by-frame model (512-sample hops,
 *    stateful tensors that must be reset per run).
 *  - GTCRN is a tiny streaming STFT model with explicit cache tensors and a
 *    256-sample hop, fast enough for live recording.
 *  - DPDFNet is a recurrent complex-STFT model with a flat state vector and a
 *    160-sample hop.
 *
 * Forcing those into one API is what makes model selection brittle, so each
 * entry declares its contract as data and the runtime adapters
 * (`src/scripts/models/`) interpret it.
 */

export type ModelId = "deepfilternet3" | "gtcrn" | "dpdfnet2" | "dpdfnet4" | "dpdfnet8";

export type ModelFamily = "deepfilternet" | "gtcrn" | "dpdfnet";
export type ModelCost = "fastest" | "fast" | "balanced" | "slow" | "slowest";

/** How the adapter must feed audio to the session. */
export interface StreamingContract {
  /** All current models are stateful frame/hop models. */
  mode: "frame";
  /** Samples consumed per inference call (frame size or chunk size). */
  chunkSamples: number;
  /** Start-up padding so the model has context before the first real sample. */
  lookaheadSamples: number;
  /** Samples to drop from the head of the output to realign it with the input. */
  alignmentDelaySamples: number;
}

export interface SpectrumContract {
  /** FFT / window / hop geometry used to build the model's spectrogram input. */
  fftSize: number;
  windowLength: number;
  hopLength: number;
  /** Number of frequency bins fed to, or produced by, the model. */
  bins: number;
  /** Magnitude compression exponent applied before inference (1 = no compression). */
  compression: number;
  centered: boolean;
}

export interface ModelDescriptor {
  id: ModelId;
  /** Shown in the picker. */
  name: string;
  /** One-line description for the picker and Settings. */
  description: string;
  family: ModelFamily;
  /** Native rate of the model; audio is resampled to and from it. */
  sampleRate: number;
  /** Bumped when the hosted artifact changes so downloads can be invalidated. */
  version: string;
  /**
   * Optional exact artifact URL. Models whose weights are published by the
   * upstream project use it instead of this repo's release assets; an
   * EXPO_PUBLIC_MODEL_BASE_URL override still wins.
   */
  artifactUrl?: string;
  /** Expected byte size of the artifact, used to detect truncated downloads. */
  bytes: number;
  /** SHA-256 of the artifact; the download is rejected when it does not match. */
  sha256: string;
  /** Origin, for the licence/attribution line in Settings. */
  source: string;
  license: string;
  /** True when the artifact ships inside the APK (only DeepFilterNet3 today). */
  bundled: boolean;
  streaming: StreamingContract;
  spectrum: SpectrumContract | null;
  /** Expected relative CPU cost, used for the model picker's speed label. */
  cost: ModelCost;
  /** What the model is intended for, shown in the picker as a purpose label. */
  purpose: "speech" | "general";
  /** Notes surfaced in the model detail sheet. */
  notes?: string[];
}

export const MODELS: Record<ModelId, ModelDescriptor> = {
  deepfilternet3: {
    id: "deepfilternet3",
    name: "DeepFilterNet3",
    description: "High-quality 48 kHz speech enhancement with wider audio bandwidth.",
    family: "deepfilternet",
    sampleRate: 48000,
    version: "1",
    bytes: 13014400,
    sha256: "ec5ec24059035741763006dfaa6d463cfbbacf496caed5b5599ebe3477f2dd5b",
    source: "Rikorose/DeepFilterNet",
    license: "MIT / Apache-2.0",
    bundled: true,
    streaming: {
      mode: "frame",
      chunkSamples: 512,
      lookaheadSamples: 0,
      alignmentDelaySamples: 512 * 3,
    },
    spectrum: null,
    cost: "balanced",
    purpose: "speech",
    notes: [
      "Higher-bandwidth 48 kHz processing preserves more high-frequency detail.",
      "Heavier CPU use than the lightweight models. Bundled with the app.",
    ],
  },
  gtcrn: {
    id: "gtcrn",
    name: "GTCRN",
    description:
      "Very lightweight general noise suppression. Best speed for low-end devices.",
    family: "gtcrn",
    sampleRate: 16000,
    version: "1",
    artifactUrl:
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/gtcrn_simple.onnx",
    bytes: 535638,
    sha256:
      "e77603ac0c23dac3227dd2d7135b3a585cbee2679048aecfa886657d3ae1b534",
    source: "Xiaobin-Rong/GTCRN (sherpa-onnx streaming export)",
    license: "MIT",
    bundled: false,
    streaming: {
      mode: "frame",
      // Streaming STFT: 512-sample window, 256-sample hop, cache carried
      // between hops. One hop of overlap-add latency (16 ms at 16 kHz).
      chunkSamples: 256,
      lookaheadSamples: 512,
      alignmentDelaySamples: 256,
    },
    spectrum: {
      fftSize: 512,
      windowLength: 512,
      hopLength: 256,
      bins: 257,
      compression: 1,
      centered: false,
    },
    cost: "fastest",
    purpose: "general",
    notes: [
      "Smallest model and lowest compute cost. Fastest option for live recording.",
      "General-purpose noise suppression rather than a speech-specialist model.",
      "16 kHz processing limits the output bandwidth to 8 kHz.",
    ],
  },
  dpdfnet2: {
    id: "dpdfnet2",
    name: "DPDFNet-2",
    description: "Fast speech-focused enhancement with balanced quality and 2 DPRNN blocks.",
    family: "dpdfnet",
    sampleRate: 16000,
    version: "1",
    bytes: 10304872,
    sha256: "3794ed1831705ce58624afb556f0c6f03c8e95cff888a14e4da34559b02c505f",
    source: "Ceva-IP/DPDFNet",
    license: "Apache-2.0",
    bundled: false,
    streaming: {
      mode: "frame",
      // Official DPDFNet 16 kHz profile: 320-sample window, 160-sample hop.
      chunkSamples: 160,
      lookaheadSamples: 320,
      alignmentDelaySamples: 160,
    },
    spectrum: {
      fftSize: 320,
      windowLength: 320,
      hopLength: 160,
      bins: 161,
      compression: 1,
      centered: false,
    },
    cost: "fast",
    purpose: "speech",
    notes: [
      "Fastest DPDFNet variant, with 2 DPRNN blocks and a focus on speech.",
      "Lower compute than DPDFNet-4 and DPDFNet-8.",
      "16 kHz processing limits the output bandwidth to 8 kHz.",
    ],
  },
  dpdfnet4: {
    id: "dpdfnet4",
    name: "DPDFNet-4",
    description: "Higher-capacity speech enhancement with 4 DPRNN blocks. Slower than DPDFNet-2.",
    family: "dpdfnet",
    sampleRate: 16000,
    version: "1",
    bytes: 11794504,
    sha256: "849fc9b2313ac8f4d191c4c90ca6517b6c72604b75e250fcd197332ef1e8ccdf",
    source: "Ceva-IP/DPDFNet",
    license: "Apache-2.0",
    bundled: false,
    streaming: {
      mode: "frame",
      chunkSamples: 160,
      lookaheadSamples: 320,
      alignmentDelaySamples: 160,
    },
    spectrum: {
      fftSize: 320,
      windowLength: 320,
      hopLength: 160,
      bins: 161,
      compression: 1,
      centered: false,
    },
    cost: "slow",
    purpose: "speech",
    notes: [
      "Uses about 1.75× the model MACs of DPDFNet-2.",
      "Higher speech-enhancement capacity, with a clear speed trade-off.",
      "16 kHz processing limits the output bandwidth to 8 kHz.",
    ],
  },
  dpdfnet8: {
    id: "dpdfnet8",
    name: "DPDFNet-8",
    description: "Highest-capacity 16 kHz speech enhancement with 8 DPRNN blocks. Slowest option.",
    family: "dpdfnet",
    sampleRate: 16000,
    version: "1",
    bytes: 14773720,
    sha256: "56bfe2cef3337e033708bf8937c7bb019349ce65fbf24249214df7696a1cf4ba",
    source: "Ceva-IP/DPDFNet",
    license: "Apache-2.0",
    bundled: false,
    streaming: {
      mode: "frame",
      chunkSamples: 160,
      lookaheadSamples: 320,
      alignmentDelaySamples: 160,
    },
    spectrum: {
      fftSize: 320,
      windowLength: 320,
      hopLength: 160,
      bins: 161,
      compression: 1,
      centered: false,
    },
    cost: "slowest",
    purpose: "speech",
    notes: [
      "Highest-capacity 16 kHz DPDFNet variant, with 8 DPRNN blocks.",
      "Uses about 3.2× the model MACs of DPDFNet-2. Expect the slowest inference.",
      "16 kHz processing limits the output bandwidth to 8 kHz.",
    ],
  },
};

export const MODEL_IDS = Object.keys(MODELS) as ModelId[];

export const DEFAULT_MODEL_ID: ModelId = "deepfilternet3";

export function isModelId(value: string | null | undefined): value is ModelId {
  return typeof value === "string" && value in MODELS;
}

export function getModel(id: string | null | undefined): ModelDescriptor {
  return isModelId(id) ? MODELS[id] : MODELS[DEFAULT_MODEL_ID];
}

/** Human label for an unknown/legacy stored id. */
export function modelName(id: string | null | undefined): string {
  return getModel(id).name;
}