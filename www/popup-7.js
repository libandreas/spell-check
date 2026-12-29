'use strict';

const uiCatalogs = new Map();

async function readUiCatalog(language) {
	if (!uiCatalogs.has(language)) {
		const response = await fetch(chrome.runtime.getURL(`_locales/${language}/messages.json`));
		if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
		const entries = await response.json();
		uiCatalogs.set(language, Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, entry.message])));
	}
	return uiCatalogs.get(language);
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
	if (!languageSelect) {
		return;
	}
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
		if (message.type === 'capture-page' && sender.url === chrome.runtime.getURL('www/index.html')) {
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
	function renderPopupLanguage() {
		document.title = uiMessage('extensionName');
		for (const element of document.querySelectorAll('[data-i18n]')) {
			element.textContent = uiMessage(element.dataset.i18n);
		}
		const close = document.getElementById('close-settings');
		close.title = uiMessage('close');
		close.setAttribute('aria-label', close.title);
		const licenseInput = document.getElementById('license-key-input');
		licenseInput.placeholder = uiMessage('licensePlaceholder');
		licenseInput.setAttribute('aria-label', uiMessage('licenseKey'));
		const status = document.getElementById('license-key-status');
		if (!status.dataset.licenseStatus && !status.dataset.usageText) status.textContent = uiMessage('loading');
		document.getElementById('dictate-help').textContent = uiMessage('dictateHelp');
		const browserLanguage = navigator.language.replace(/_/g, '-');
		const names = new Intl.DisplayNames([uiLanguage], { type: 'language' });
		const languageSelect = document.getElementById('default-language');
		languageSelect.value = popupLanguagePreference;
		if (languageSelect.selectedIndex < 0) languageSelect.value = 'auto';
		for (const option of languageSelect.options) {
			if (option.value === 'auto') {
				option.textContent = uiMessage('automatic', `${names.of(browserLanguage.split('-')[0])}, ${browserLanguage}`);
			} else {
				option.dataset.english ??= option.textContent;
				option.textContent = uiLanguage === 'el' ? names.of(option.value) : option.dataset.english;
			}
		}
	}
	document.addEventListener('DOMContentLoaded', async () => {
		await uiLanguageReady;
		try {
			renderPopupLanguage();
		} finally {
			document.body.setAttribute('aria-busy', 'false');
		}
		uiLanguageEvents.addEventListener('change', renderPopupLanguage);
		initializeDefaultLanguageSetting();
		void initializeSpeechSynthesisSetting();
		const hideToolbar = document.getElementById('disable-selection-floating-toolbar');
		const toolbarKey = '.skia/selection-floating-toolbar-disabled.txt';
		getStorageData(toolbarKey).then(value => {
			hideToolbar.checked = value === '1';
		}).catch(error => trigger_error(error.message)).finally(() => { hideToolbar.disabled = false; });
		hideToolbar.addEventListener('change', async () => {
			hideToolbar.disabled = true;
			try {
				await setStorageData(toolbarKey, hideToolbar.checked ? '1' : '0');
			} catch (error) {
				hideToolbar.checked = !hideToolbar.checked;
				trigger_error(error.message);
			} finally {
				hideToolbar.disabled = false;
			}
		});
		document.getElementById('close-settings').addEventListener('click', () => window.close());
		const pageButton = document.getElementById('extract-page-button');
		const desktopButton = document.getElementById('extract-text-button');
		pageButton.addEventListener('click', extractText);
		desktopButton.addEventListener('click', extractText);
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
	if (!tab) throw new Error(uiMessage('noTab'));
	const target = await chrome.tabs.sendMessage(tab.id, { type: 'prepare-page-selection' }, { frameId: 0 });
	const imageData = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
	const [current] = await chrome.tabs.query({ active: true, windowId });
	if (current?.id !== tab.id) throw new Error(uiMessage('tabChanged'));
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
