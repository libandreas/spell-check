'use strict';

function interfaceLanguage(selected) {
	const locale = !selected || selected === 'auto' ? chrome.i18n.getUILanguage() : selected;
	return /^el(?:[-_]|$)/i.test(locale) ? 'el' : 'en';
}

function popupPath(selected) {
	return interfaceLanguage(selected) === 'el' ? 'www/popup-el.html' : 'www/popup.html';
}

async function initializeSpeechSynthesisSetting() {
	const radios = document.querySelectorAll('input[name="speech-synthesis"]');
	if (!radios.length) return;
	let selected = 'browser';
	function display(value) {
		selected = value === 'lpc' ? 'lpc' : 'browser';
		for (const radio of radios) radio.checked = radio.value === selected;
	}
	try {
		display(await getStorageData(SPEECH_SYNTHESIS_KEY));
	} catch (error) {
		trigger_error(error.message);
	}
	for (const radio of radios) {
		radio.disabled = false;
		radio.addEventListener('change', async () => {
			if (!radio.checked) return;
			for (const input of radios) input.disabled = true;
			try {
				await setStorageData(SPEECH_SYNTHESIS_KEY, radio.value);
				display(radio.value);
			} catch (error) {
				display(selected);
				trigger_error(error.message);
			} finally {
				for (const input of radios) input.disabled = false;
			}
		});
	}
	if (isChromeExtension()) {
		chrome.storage.onChanged.addListener((changes, area) => {
			if (area === 'local' && changes[SPEECH_SYNTHESIS_KEY]) display(changes[SPEECH_SYNTHESIS_KEY].newValue);
		});
	}
}

function initializeDefaultLanguageSetting() {
	const languageSelect = document.getElementById('default-language');
	const auto = languageSelect.querySelector('[value="auto"]');
	const browserLanguage = navigator.language.replace(/_/g, '-');
	const names = new Intl.DisplayNames([document.documentElement.lang], { type: 'language' });
	auto.textContent += ` (${names.of(browserLanguage.split('-')[0])}, ${browserLanguage})`;
	function applySelection(selected) {
		const path = popupPath(selected);
		if (location.pathname !== '/' + path) {
			location.replace(chrome.runtime.getURL(path));
			return;
		}
		languageSelect.value = selected || 'auto';
		if (languageSelect.selectedIndex < 0) languageSelect.value = 'auto';
	}
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area === 'sync' && changes[DEFAULT_LANGUAGE_STORAGE_KEY]) applySelection(changes[DEFAULT_LANGUAGE_STORAGE_KEY].newValue);
	});
	getStorageData(DEFAULT_LANGUAGE_STORAGE_KEY).then(applySelection, error => trigger_error(error.message));
	languageSelect.addEventListener('change', () => {
		saveDefaultLanguagePreference().catch(err => console.error(`[View] Failed to save default language preference: ${err?.message || err}`));
	});
}

async function saveDefaultLanguagePreference() {
	const languageSelect = document.getElementById('default-language');
	if (!languageSelect) {
		return;
	}

	const selectedLanguage = String(languageSelect.value || '').trim();
	const safeLanguage = Array.from(languageSelect.options).some((option) => option.value === selectedLanguage) ? selectedLanguage : 'auto';
	if (safeLanguage !== selectedLanguage) {
		languageSelect.value = safeLanguage;
	}

	await setStorageData(DEFAULT_LANGUAGE_STORAGE_KEY, safeLanguage);
	console.log(`[View] setting-changed | setting=language | value=${safeLanguage}`);
}

// Receive the result independently of the toolbar popup's lifetime.
if (typeof document === 'undefined') {
	importScripts('selection-worker-7.js');
	chrome.runtime.onMessage.addListener((message, sender, respond) => {
		let capture;
		if (message.type === 'capture-page' && [chrome.runtime.getURL('www/popup.html'), chrome.runtime.getURL('www/popup-el.html')].includes(sender.url)) {
			capture = capturePage(message.windowId);
		} else if (message.type === 'ocr-result' && sender.url === chrome.runtime.getURL('www/offscreen-7.html')) {
			capture = finishCapture(message);
		} else {
			return false;
		}
		capture.then(() => respond({}), async error => {
			const detail = error.message;
			console.error(`[Screenshot OCR] capture-failed | message=${detail}`);
			try {
				await chrome.storage.session.set({ captureError: detail });
				await chrome.action.setBadgeText({ text: '!' });
			} finally {
				respond({ error: detail });
			}
		});
		return true;
	});
} else {
	document.addEventListener('DOMContentLoaded', async () => {
		initializeDefaultLanguageSetting();
		void initializeSpeechSynthesisSetting();
		const hideToolbar = document.getElementById('disable-selection-floating-toolbar');
		const toolbarKey = '.skia/selection-floating-toolbar-disabled.txt';
		for (const [checkbox, key] of [
			[hideToolbar, toolbarKey],
			[document.getElementById('native-local-speech'), NATIVE_LOCAL_SPEECH_KEY]
		]) {
			if (!checkbox) continue;
			getStorageData(key).then(value => {
				checkbox.checked = value === '1';
			}).catch(error => trigger_error(error.message)).finally(() => { checkbox.disabled = false; });
			checkbox.addEventListener('change', async () => {
				checkbox.disabled = true;
				try {
					await setStorageData(key, checkbox.checked ? '1' : '0');
				} catch (error) {
					checkbox.checked = !checkbox.checked;
					trigger_error(error.message);
				} finally {
					checkbox.disabled = false;
				}
			});
		}
		document.getElementById('close-settings').addEventListener('click', () => window.close());
		const pageButton = document.getElementById('extract-page-button');
		const desktopButton = document.getElementById('extract-text-button');
		const captionsButton = document.getElementById('captions-button');
		const liveTranslationButton = document.getElementById('live-translation-button');
		pageButton.addEventListener('click', extractText);
		desktopButton.addEventListener('click', extractText);
		if (captionsButton) {
			const isGreek = /^el(?:[-_]|$)/i.test(document.documentElement.lang);
			const startLabel = isGreek ? 'Ζωντανοί υπότιτλοι' : 'Live captions';
			const stopLabel = isGreek ? 'Διακοπή ζωντανών υπότιτλων' : 'Stop live captions';
			const startLiveTransLabel = isGreek ? 'Ζωντανή μετάφραση' : 'Live translation';
			const stopLiveTransLabel = isGreek ? 'Διακοπή ζωντανής μετάφρασης' : 'Stop live translation';
			const loadingLabel = isGreek ? 'Φόρτωση…' : 'Loading…';
			let captionsActive = false;
			let dubbingActive = false;
			const updateCaptionButtons = (active, dubbing = false) => {
				captionsActive = Boolean(active);
				dubbingActive = captionsActive && Boolean(dubbing);
				captionsButton.textContent = captionsActive ? stopLabel : startLabel;
				captionsButton.classList.toggle('captions-active', captionsActive);
				if (liveTranslationButton) {
					liveTranslationButton.textContent = dubbingActive ? stopLiveTransLabel : startLiveTransLabel;
					liveTranslationButton.classList.toggle('captions-active', dubbingActive);
				}
			};
			try {
				const { id: windowId } = await chrome.windows.getCurrent();
				const [activeTab] = await chrome.tabs.query({ active: true, windowId });
				if (activeTab?.id) {
					const status = await chrome.runtime.sendMessage({ type: 'captions-status', tabId: activeTab.id });
					updateCaptionButtons(Boolean(status?.active), Boolean(status?.dubbing));
				}
			} catch (_) {}
			const runCaptionButton = async (button, liveTranslation) => {
				const prevActive = captionsActive;
				const prevDubbing = dubbingActive;
				captionsButton.disabled = true;
				if (liveTranslationButton) liveTranslationButton.disabled = true;
				button.textContent = loadingLabel;
				try {
					removeError();
					const { id: windowId } = await chrome.windows.getCurrent();
					const result = await chrome.runtime.sendMessage({
						type: 'toggle-captions',
						windowId,
						liveTranslation
					});
					if (result?.error) {
						updateCaptionButtons(prevActive, prevDubbing);
						showCaptureError(result.error);
					} else {
						updateCaptionButtons(Boolean(result?.active), Boolean(result?.dubbing));
						if (liveTranslation ? result?.dubbing : result?.active) window.close();
					}
				} catch (error) {
					updateCaptionButtons(prevActive, prevDubbing);
					showCaptureError(error.message);
				} finally {
					captionsButton.disabled = false;
					if (liveTranslationButton) liveTranslationButton.disabled = false;
				}
			};
			captionsButton.addEventListener('click', () => runCaptionButton(captionsButton, false));
			if (liveTranslationButton) {
				liveTranslationButton.addEventListener('click', () => runCaptionButton(liveTranslationButton, true));
			}
		}
		async function extractText(event) {
			const fromPage = event.currentTarget === pageButton;
			pageButton.disabled = desktopButton.disabled = true;
			try {
				removeError();
				const { id: windowId } = await chrome.windows.getCurrent();
				let sourceTabId;
				if (!fromPage) {
					const [source] = await chrome.tabs.query({ active: true, windowId });
					sourceTabId = source?.id;
					const ready = await chrome.runtime.sendMessage({ type: 'prepare-ocr' });
					if (ready.error) throw new Error(ready.error);
				}
				const result = await chrome.runtime.sendMessage({ type: fromPage ? 'capture-page' : 'start-ocr', windowId, sourceTabId });
				if (result.error) showCaptureError(result.error);
				else if (fromPage) window.close();
			} catch (error) {
				showCaptureError(error.message);
			} finally {
				pageButton.disabled = desktopButton.disabled = false;
			}
		}
		const { captureError } = await chrome.storage.session.get('captureError');
		if (captureError) showCaptureError(captureError);
	});
}

async function showCaptureError(detail) {
	const message = document.createElement('span');
	message.textContent = detail;
	trigger_error(message.innerHTML);
	await chrome.storage.session.remove('captureError');
	await chrome.action.setBadgeText({ text: '' });
}

async function capturePage(windowId) {
	const [tab] = await chrome.tabs.query({ active: true, windowId });
	const { messages } = await getUiCatalog();
	if (!tab) throw new Error(messages.noTab);
	const url = tab.url || '';
	const restricted = !url || !/^https?:|^file:/i.test(url)
		|| /^https:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
	if (restricted) throw new Error(messages.ocrRestrictedPage);
	let target;
	try {
		target = await chrome.tabs.sendMessage(tab.id, { type: 'prepare-page-selection' }, { frameId: 0 });
	} catch (error) {
		if (/Receiving end does not exist/i.test(error?.message || '')) {
			throw new Error(messages.ocrReloadPage);
		}
		throw error;
	}
	const imageData = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
	const [current] = await chrome.tabs.query({ active: true, windowId });
	if (current?.id !== tab.id) throw new Error(messages.tabChanged);
	const result = await chrome.tabs.sendMessage(tab.id, {
		type: 'select-page-area', imageData, token: target.token
	}, { frameId: 0 });
	if (result.error) throw new Error(result.error);
}

async function finishCapture({ windowId, sourceTabId, imageData, error }) {
	if (error) throw new Error(error);
	const captureKey = `ocr-capture-${crypto.randomUUID()}`;
	await chrome.storage.session.set({ [captureKey]: { imageData, windowId, sourceTabId } });
	try {
		const source = (await chrome.tabs.query({ windowId })).find(tab => tab.id === sourceTabId);
		const options = { windowId, url: chrome.runtime.getURL(`www/ocr.html?capture=${captureKey}`) };
		if (source) {
			options.openerTabId = source.id;
			// Keep the source adjacent for manual closes with the tab's X.
			options.index = source.index;
		}
		await chrome.tabs.create(options);
	} catch (error) {
		await chrome.storage.session.remove(captureKey);
		throw error;
	}
	await chrome.windows.update(windowId, { focused: true });
}
