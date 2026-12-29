'use strict';

let creatingDocument;

async function ensureToolsDocument(trace) {
	if (creatingDocument) {
		trace?.('offscreen creation already pending');
		return creatingDocument;
	}
	if (await chrome.offscreen.hasDocument()) {
		trace?.('offscreen reused');
		return;
	}
	if (!creatingDocument) {
		trace?.('creating www/offscreen-7.html');
		creatingDocument = chrome.offscreen.createDocument({
			url: 'www/offscreen-7.html',
			reasons: ['DISPLAY_MEDIA', 'USER_MEDIA', 'WEB_RTC', 'WORKERS', 'DOM_PARSER', 'CLIPBOARD'],
			justification: 'Use the microphone or a paired phone microphone for dictation, capture screens for OCR and check spelling.'
		}).finally(() => { creatingDocument = null; });
	}
	return creatingDocument;
}

async function prepareDictation(sourceTabId, forceSetup = false) {
	await ensureToolsDocument();
	const query = { type: 'dictation-ready-state', target: 'offscreen' };
	if (!forceSetup) {
		const state = await chrome.runtime.sendMessage(query);
		if (state.error) throw new Error(state.error);
		if (state.ready) return { success: true };
	}

	const settings = await chrome.storage.sync.get(languageKey);
	const setupPath = interfaceLanguage(settings[languageKey]) === 'el' ? 'www/setup-7-el.html' : 'www/setup-7.html';
	const setup = await chrome.tabs.create({ url: chrome.runtime.getURL(setupPath) });
	const closed = await new Promise(resolve => {
		function finish(value) {
			clearTimeout(timer);
			chrome.tabs.onRemoved.removeListener(onRemoved);
			resolve(value);
		}
		function onRemoved(tabId) {
			if (tabId === setup.id || tabId === sourceTabId) finish(tabId === setup.id);
		}
		const timer = setTimeout(() => finish(false), 180000);
		chrome.tabs.onRemoved.addListener(onRemoved);
	});
	if (!closed) return { cancelled: true };
	const current = await chrome.runtime.sendMessage(query);
	if (current.error) throw new Error(current.error);
	if (!current.ready || !(await chrome.tabs.get(sourceTabId)).active) return { cancelled: true };
	return { success: true };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
	if (sender.id !== chrome.runtime.id) return false;
	if (message.type === 'prepare-dictation' && sender.tab) {
		prepareDictation(sender.tab.id, message.forceSetup === true).then(respond, error => respond({ error: error.message }));
		return true;
	}
	if (message.type === 'prepare-phone-mic') {
		ensureToolsDocument().then(() => chrome.runtime.sendMessage({ type: 'phone-mic-init', target: 'offscreen' }))
			.then(respond, error => respond({ error: error.message }));
		return true;
	}
	if (message.type === 'disconnect-phone-mic') {
		chrome.storage.local.remove(PHONE_PAIRED_STORAGE_KEY).catch(() => {});
		ensureToolsDocument().then(() => chrome.runtime.sendMessage({ type: 'phone-mic-disconnect', target: 'offscreen' }))
			.then(respond, error => respond({ error: error.message }));
		return true;
	}
	if (message.type === 'phone-mic-status' && !sender.tab) {
		if (message.connected) chrome.storage.local.set({ [PHONE_PAIRED_STORAGE_KEY]: true }).catch(() => {});
		return false;
	}
	if (message.type === 'set-mic-source') {
		ensureToolsDocument().then(() => chrome.runtime.sendMessage({ type: 'set-mic-source', source: message.source, target: 'offscreen' }))
			.then(respond, error => respond({ error: error.message }));
		return true;
	}
	if (message.type === 'insert-phone-dictation' && message.target === 'service-worker' && !sender.tab) {
		(async () => {
			const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
			if (!tab?.id) return { success: false, reason: 'no-editable-field', error: 'No active tab.' };
			return chrome.tabs.sendMessage(tab.id, {
				type: 'SPEAKLEAF_PHONE_DICTATION',
				text: message.text || '',
				action: message.action || null
			}, { frameId: 0 });
		})().then(respond, error => respond({ success: false, reason: 'no-editable-field', error: error.message }));
		return true;
	}
	if (message.type !== 'prepare-ocr') return false;
	ensureToolsDocument().then(() => respond({ success: true }), error => respond({ error: error.message }));
	return true;
});

const SELECT_ACTION_MENU_ID = 'select-action';
let contextMenuUpdate = Promise.resolve();
const spellCheckRequestTargets = new Map();

const selectionActions = {
	listen: 'listen',
	'translated-listen': 'translatedListen',
	'stop-listening': 'stopListening',
	'spell-check': 'spellCheck',
	translate: 'translate'
};

const languageKey = '.skia/language.txt';
const uiCatalogs = new Map();

async function getUiCatalog() {
	const settings = await chrome.storage.sync.get(languageKey);
	const language = interfaceLanguage(settings[languageKey]);
	if (!uiCatalogs.has(language)) {
		const response = await fetch(chrome.runtime.getURL(`_locales/${language}/messages.json`));
		if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
		const entries = await response.json();
		uiCatalogs.set(language, Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, entry.message])));
	}
	return { language, messages: uiCatalogs.get(language) };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
	if (sender.id !== chrome.runtime.id || message.type !== 'get-ui-catalog') return false;
	getUiCatalog().then(respond, error => respond({ error: error.message }));
	return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
	if (area === 'sync' && changes[languageKey]) void updateInterfaceLanguage();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (message.type !== 'SPEAKLEAF_CONTEXT_MENU_STATE' || sender.id !== chrome.runtime.id || !sender.tab) return false;
	const update = contextMenuUpdate.then(async () => {
		const reading = message.hasText;
		await chrome.contextMenus.update('translate', { title: message.translateLabel, visible: message.hasText && message.editable });
		await chrome.contextMenus.update('spell-check', { visible: message.hasText && message.editable });
		const visible = {
			listen: reading && !message.speaking,
			'translated-listen': reading && !message.speaking,
			'stop-listening': message.speaking === true
		};
		await Promise.all(Object.entries(visible).map(([action, show]) => {
			const properties = { visible: Boolean(show) };
			if (action === 'translated-listen') properties.title = message.listenLabel;
			return chrome.contextMenus.update(action, properties);
		}));
	});
	contextMenuUpdate = update.catch(error => {
		console.error(`[Select Action] Menu update failed: ${error.message}`);
	});
	update.then(() => sendResponse({ success: true }), error => sendResponse({ success: false, error: error.message }));
	return true;
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
	if (!Object.hasOwn(selectionActions, info.menuItemId) || typeof tab?.id !== 'number') return;
	chrome.tabs.sendMessage(tab.id, {
		type: 'SPEAKLEAF_CONTEXT_ACTION', action: info.menuItemId
	}, { frameId: info.frameId ?? 0 }).catch(error => {
		console.error(`[Select Action] Action delivery failed: ${error.message}`);
	});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (message.type === 'CERES_SPELL_CHECK_LOG' && message.target === 'service-worker') {
		const destination = spellCheckRequestTargets.get(message.requestId);
		if (destination) chrome.tabs.sendMessage(destination.tabId, { ...message, target: 'spell-check-client' },
			{ frameId: destination.frameId }).catch(error => console.warn(`[Spell Check] Log delivery failed: ${error.message}`));
		return false;
	}
	if (message.type === 'CERES_SPELL_CHECK' && message.target === 'service-worker') {
		if (sender.id !== chrome.runtime.id || !sender.tab) return false;
		(async () => {
			spellCheckRequestTargets.set(message.requestId, { tabId: sender.tab.id, frameId: sender.frameId });
			const started = performance.now();
			const trace = stage => {
				chrome.tabs.sendMessage(sender.tab.id, {
					type: 'CERES_SPELL_CHECK_LOG', target: 'spell-check-client', level: 'timing', requestId: message.requestId,
					text: `service worker | ${stage} | elapsedMs=${(performance.now() - started).toFixed(1)}`
				}, { frameId: sender.frameId }).catch(error => console.warn(`[Spell Check] request=${message.requestId} | ${error.message}`));
			};
			try {
				if (typeof message.text !== 'string' || !message.text.trim()) throw new Error((await getUiCatalog()).messages.selectText);
				trace('received');
				await ensureToolsDocument(trace);
				trace('offscreen ready');
				const result = await chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
				trace('offscreen returned');
				return result;
			} finally {
				spellCheckRequestTargets.delete(message.requestId);
			}
		})().then(sendResponse, error => sendResponse({ success: false, requestId: message.requestId, error: error.message }));
		return true;
	}

});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (message.type === 'CERES_SPELL_LANGUAGE' && message.target === 'service-worker') {
		if (sender.id !== chrome.runtime.id || sender.tab) return false;
		chrome.i18n.detectLanguage(message.text).then(detection => {
			sendResponse({ success: true, language: detection.languages[0]?.language });
		}, error => sendResponse({ success: false, error: error.message }));
		return true;
	}
	return false;
});

function createContextMenus() {
	contextMenuUpdate = contextMenuUpdate.then(async () => {
		const { messages } = await getUiCatalog();
		await chrome.contextMenus.removeAll();
		chrome.contextMenus.create({
			id: SELECT_ACTION_MENU_ID,
			title: messages.selectAction,
			contexts: ['selection']
		});
		for (const [id, key] of Object.entries(selectionActions)) {
			chrome.contextMenus.create({
				id, title: messages[key], parentId: SELECT_ACTION_MENU_ID,
				contexts: ['selection'],
				visible: id !== 'stop-listening'
			});
		}
	}).catch(error => {
		console.error(`[Context Menu] Could not update actions: ${error.message}`);
	});
	return contextMenuUpdate;
}
async function updateInterfaceLanguage() {
	const settings = await chrome.storage.sync.get(languageKey);
	await Promise.all([
		chrome.action.setPopup({ popup: popupPath(settings[languageKey]) }),
		createContextMenus()
	]);
}
const PHONE_PAIRED_STORAGE_KEY = 'speak-leaf:phone-paired';
async function restorePhonePeerIfPaired() {
	try {
		const data = await chrome.storage.local.get(PHONE_PAIRED_STORAGE_KEY);
		if (!data[PHONE_PAIRED_STORAGE_KEY]) return;
		await ensureToolsDocument();
		await chrome.runtime.sendMessage({ type: 'phone-mic-init', target: 'offscreen' });
	} catch (error) {
		console.warn(`[Phone Mic] Auto-restore failed: ${error.message}`);
	}
}
chrome.runtime.onStartup.addListener(() => {
	void updateInterfaceLanguage();
	void restorePhonePeerIfPaired();
});
chrome.runtime.onInstalled.addListener(() => {
	void updateInterfaceLanguage();
	void restorePhonePeerIfPaired();
});
