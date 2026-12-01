import { NativeModule, requireNativeModule } from "expo";

import {
  AudioProcessorModuleEvents,
  PcmToWavResult,
  SilenceTrimNativeConfig,
  VideoTrimConfig,
} from "./AudioProcessorModule.types";

declare class AudioProcessorModule extends NativeModule<AudioProcessorModuleEvents> {
  extractAndTranscodeAudio(
    inputUri: string,
    outputUri: string,
    bitrate?: number,
  ): Promise<string>;
  decodeToPCM(
    inputUri: string,
    outputUri: string,
  ): Promise<{ path: string; sampleRate: number; audioOffsetUs: number }>;
  pcmToWav(
    pcmUri: string,
    wavUri: string,
    sampleRate: number,
    channels: number,
    bitDepth: number,
    silenceTrim?: SilenceTrimNativeConfig | null,
  ): Promise<PcmToWavResult>;
  extractWavAudio(
    inputUri: string,
    outputUri: string,
  ): Promise<{ path: string; sampleRate: number }>;
  mixAudioVideo(
    videoUri: string,
    audioUri: string,
    outputUri: string,
    trim?: VideoTrimConfig | null,
  ): Promise<string>;
  copyFile(sourceUri: string, destUri: string): Promise<string>;
  saveFileToTree(
    sourceUri: string,
    treeUri: string,
    directoryNames: string[],
    fileName: string,
    mimeType: string | null,
  ): Promise<string>;
  getFileSize(path: string): Promise<number>;
  /** Container duration in microseconds, or null when unknown. */
  getMediaDurationUs(path: string): Promise<number | null>;
  sha256File(path: string): Promise<string>;
  installApk(path: string): Promise<boolean>;
  startBackgroundProcessing(): Promise<boolean>;
  stopBackgroundProcessing(): Promise<boolean>;
}


// This call loads the native module object from the JSI.
export default requireNativeModule<AudioProcessorModule>(
  "AudioProcessorModule",
);
