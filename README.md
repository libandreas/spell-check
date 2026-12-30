# Easier web browsing for everyone

Accessibility and assistive tools designed for people who find reading, writing, typing or following spoken audio difficult, including dyslexia, low vision, hearing loss, motor challenges or older adults. Listen to text on screen, follow live captions and live dubbing on any tab, fix spelling, dictate with your voice, translate in place and extract text from images. Core tools run locally on your device with no account or API key.

## Read aloud

Listen to selected text or a translation in your preferred language. Passages that switch between English and other languages play smoothly without changing voices manually.

If a browser voice is missing for your preferred language, switch from **Browser** to **LPC** in the speech synthesis settings and try again.

## Spell checking

Highlight a word or a whole paragraph to fix typos, joined or split words and sentence capitalization directly in place, with every change clearly marked.

Works offline in 11 languages: Bulgarian, Danish, English, French, German, Greek, Indonesian, Portuguese, Romanian, Spanish, and Turkish.

## Dictation

Click inside any text box and speak using your computer’s microphone or your phone, with optional offline speech recognition. With the desktop app (Windows, macOS, Linux), you can also dictate from your phone straight into any program on your computer.

## Translate

Write a reply in your language, select it and click **Translate** to replace it in place using your browser’s built-in translator (works offline for supported language pairs).

## Live captions

Turn on **Live captions** from the extension popup to display real-time subtitles on any browser tab playing audio, including videos, livestreams, podcasts, online courses, webinars and calls, without site-specific hacks or meeting bots.

* **Movie-style readability**: Full-width translucent caption bar at the bottom of the page with balanced two-line cues, selectable text, and pacing that follows the speaker’s actual voice pauses and tempo.
* **Live controls**: Adjust text size (`−` / `+`), toggle bold (`B`), and translate captions on the fly into your preferred language (with automatic language detection and a target language picker). Text size, bold and translation settings are saved automatically.
* **Works locally**: Uses your browser’s speech recognition (with optional offline on-device recognition in Settings) and built-in on-device translation.

## Live dubbing

Start **Live translation** from the extension popup or click the speaker button on the captions bar to hear translated captions spoken aloud in real time over any tab playing audio.

* **Clean audio separation**: Lowers the original tab audio while speaking the translation at full volume from an isolated offscreen audio context, preventing audio feedback into speech recognition.
* **Adaptive speed**: Automatically adjusts speech speed upward (from `1.0x` up to `1.55x`, never slower than normal) to keep up with the speaker when translations run longer.
* **Flexible voices**: Supports both your browser’s built-in speech synthesis voices and the bundled local **LPC** synthesizer.

### Offline and nearly offline, with no paid AI APIs

Most live video dubbing extensions stream your tab audio to external servers powered by paid cloud models such as Gemini Live, OpenAI Realtime, ElevenLabs, or third-party LLMs and cloud speech APIs. Those services typically require accounts, API keys, per-minute credits or monthly subscriptions, and route your audio through third-party backends.

This extension uses **no Gemini Live, no LLM, no paid cloud API, no per-minute usage cap, and no backend server of our own**. Translation runs locally via the browser’s built-in on-device translator, and voice output runs locally through browser voices or the bundled LPC engine. When local offline speech recognition is enabled in Settings, live captions and live dubbing run **offline on your device**; when standard browser speech recognition is used, the workflow runs **nearly offline**, with only speech recognition handled directly by your browser’s speech provider.

## Public source code and proprietary components

The public source covers the user interface, browser integration, translation features, and OCR workflow. The following components are private and excluded from this repository.

* Context-aware spell checking
* Multilingual speech synthesis
* Intelligent text insertion and paste simulation
* License validation and trial management

The repository also excludes all spelling dictionaries, including English and Greek, OCR language data, screenshots, and internal experiments. **The public files alone cannot build a fully functional extension.** Install the packaged extension to use all features.

### Source code and licensing

The extension is proprietary. Public access to selected files does not grant permission to copy, modify, or redistribute them. Copying, extracting, modifying, or redistributing the private components without prior written permission from the copyright holder is prohibited.

Third-party libraries and dictionaries retain their respective licenses. Their licenses do not extend to the extension’s proprietary code.

## Using the extension

1. Install the [Chrome extension](https://chromewebstore.google.com/detail/efdpbbahefidcplnbhgghgimfmfalhmd).
2. Select text on a webpage. For spelling corrections, select text in an editable field.
3. Choose **Spell Check**, **Translate**, or **Listen** from the floating toolbar.

Open the extension popup to choose your preferred language or manage the floating toolbar. Translation is available for supported language pairs.

## Copy text from your desktop

Copy text from anywhere on your desktop. Grab an error message from a desktop app, a quote from a scanned page, or a line of code from a paused video.

Click **Extract Text**, choose your entire screen, a window, or a browser tab, and click **Share**. In the OCR tab, drag over the words you want. The extension copies the recognized text to your clipboard.

### How OCR works

The extension crops the screenshot to the area you select. [Tesseract.js](https://github.com/naptha/tesseract.js) runs the open-source [Tesseract OCR engine](https://github.com/tesseract-ocr/tesseract) in a local Web Worker using WebAssembly. The engine and language data are bundled with the extension, so recognition works offline and your screenshots stay on your computer.

### 15 supported OCR languages

Choose your recognition language in the extension popup. English is included alongside each selected language.

Bulgarian, Danish, English, French, German, Greek, Hebrew, Hungarian, Indonesian, Japanese, Portuguese, Romanian, Simplified Chinese, Spanish, and Turkish.

## Bug Reports and Issues
https://github.com/libandreas/spell-check/issues

## Website
https://libandreas.github.io/spell-check/

[Privacy policy](https://libandreas.github.io/spell-check/web/privacy-policy.html)
