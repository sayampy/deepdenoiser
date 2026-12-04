/**
 * Shared ONNX Runtime thread settings.
 *
 * Keep the worker pool compact on Android. More intra-op threads increase
 * native scratch-buffer and thread-stack use during long recurrent inference.
 * Two threads retain useful parallelism without the extra memory cost of a
 * four-thread pool on high-core, but sometimes low-memory, phones.
 */
export function preferredIntraOpThreads(): number {
  const cores =
    typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 4 : 4;
  return cores >= 4 ? 2 : 1;
}
