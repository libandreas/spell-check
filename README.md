# Easier web browsing for everyone

Accessibility and assistive tools designed for people who find reading, writing or typing difficult, including dyslexia, low vision, motor challenges or older adults. Listen to text on screen, fix spelling, dictate with your voice, translate in place and extract text from images. Core tools run locally on your device with no account or API key.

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
