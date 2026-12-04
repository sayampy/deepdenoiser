<p align="center">
  <img src="./assets/images/icon.png" alt="DeepDenoiser logo" width="120" />
</p>
<h1 align="center">DeepDenoiser</h1>
<p align="center">
  <a href="https://github.com/sayampy/deepdenoiser/releases">
    <img src="https://img.shields.io/github/v/release/sayampy/deepdenoiser?label=version" alt="Version">
  </a>
  <img alt="GitHub Downloads (all assets, all releases)" src="https://img.shields.io/github/downloads/sayampy/deepdenoiser/total">
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/sayampy/deepdenoiser" alt="License">
  </a>
  <a href="https://www.android.com/">
    <img src="https://img.shields.io/badge/Platform-Android-green" alt="Platform">
  </a>
</p>
<p align="center">
  Offline AI audio denoiser for audio and video. Private, on-device, and fast.
</p>

<h2 align="center">Download From:</h2>
<p align="middle">
  <a href="https://play.google.com/store/apps/details?id=com.sayampy.deepdenoiser">
    <img src="./fastlane/metadata/android/en-US/images/en.svg" alt="Get it on Google Play" height="30" />
  </a>
  <a href="https://github.com/sayampy/deepdenoiser/releases">
    <img src="https://img.shields.io/badge/Github-181717?style=for-the-badge&logo=github&logoColor=white" alt="GitHub"/>
  </a>
</p>
<h2 align="center">Support This Project</h2>
<p align="middle">
  <a href="https://github.com/sponsors/sayampy"><img src="https://img.shields.io/badge/Github%20Sponsors-ff69b4?style=for-the-badge&logo=github" alt="GitHub Sponsors" /></a>
</p>

**DeepDenoiser** removes background noise from audio and video files on your Android device. It runs entirely on-device with a bundled **DeepFilterNet3** speech model, High-quality **DPDFNet** models and an optional tiny **GTCRN** model for fast, general-purpose noise removal (including live recording) — your files never leave your phone.

---

<p align="center" float="left">
  <img src="/fastlane/metadata/android/en-US/images/phoneScreenshots/01.png" width="33%" />
  <img src="/fastlane/metadata/android/en-US/images/phoneScreenshots/02.png" width="33%" />
  <img src="/fastlane/metadata/android/en-US/images/phoneScreenshots/03.png" width="33%" />
  <img src="/fastlane/metadata/android/en-US/images/phoneScreenshots/04.png" width="33%" />
</p>

---

## ✨ Features

- **🔇 Noise suppression**: Removes background hiss, hums, and environmental noise using deep learning.
- **🎥 Audio & video**: Process both voice recordings and video clips.
- **🎤 Live recording**: Capture audio with built-in noise removal.
- **🔒 Privacy-first**: All processing happens on your device. Nothing is uploaded.
- **🚀 Native performance**: Custom Kotlin modules for efficient media transcoding and I/O.
- **⚡ Fast model**: GTCRN is ~0.5 MB and runs ~14x faster than real time on CPU.

## 🛠️ Tech Stack

- **Framework**: React Native (Expo SDK 58)
- **AI Models**: DeepFilterNet3 (bundled) + GTCRN (downloadable), via `onnxruntime-react-native`
- **Native Logic**: Custom Kotlin modules for Android `MediaCodec` handling
- **State Management**: React Hooks & Expo Router

## 🚀 Get Started

### Prerequisites

- Bun (Recommended)
- Android Development Environment (Android Studio)

### Installation

1. **Clone the repository**

   ```bash
   git clone https://github.com/sayampy/deepdenoiser.git
   cd deepdenoiser
   ```

2. **Install dependencies**

   ```bash
   bun install
   ```

3. **Run on Android**
   _(Note: This project uses custom native code, so you must use a Development Build, not Expo Go)_
   ```bash
   bunx expo run:android
   ```

## 🤝 Contributing

PRs and issues are welcome. This is a small project and I'd love help improving it.

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to get started.

## 📄 License

GPL-3.0 — see [LICENSE](LICENSE).

## ❤️ Kind Donations ❤️

- [Fallon Lawler](https://ko-fi.com/fallonlawler)
- Yuvananda Praveen
- [onemynul](https://github.com/onemynul)

Thanks a whole lot for your supports😇
