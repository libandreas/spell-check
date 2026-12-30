'use strict';

const APP_HOST_PORT = 3214;
// Temporary desktop pairing diagnostic. Keep signaling server reconnects enabled.
const DESKTOP_MANUAL_PAIRING = false;
const isExtensionContext = typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id);

const DEFAULT_LANGUAGE_STORAGE_KEY = '.skia/language.txt';
const APP_GUMROAD_PRODUCT_IDS = ['d_Dl_OOQ1VBU5kZc3p7p0A=='];
const MSG_MANAGER_TRIAL_DAYS = 14;
const APP_MARKETPLACE_PURCHASE_URL = 'https://andreaspa.gumroad.com/l/spell-check';
const MSG_MANAGER_TRIAL_APP_NAME = 'Speak Leaf';
const APP_MARKETPLACE_REVIEW_URL = isExtensionContext
	? `https://chromewebstore.google.com/detail/${chrome.runtime.id}?authuser=0`
	: 'https://chromewebstore.google.com/detail/efdpbbahefidcplnbhgghgimfmfalhmd?authuser=0';
const MSG_MANAGER_REVIEW_PROMPT_FIRST_THRESHOLD = 2;
const MSG_MANAGER_REVIEW_PROMPT_SECOND_THRESHOLD = 5;
const MSG_MANAGER_REVIEW_PROMPT_THIRD_THRESHOLD = 10;
const MSG_MANAGER_REVIEW_PROMPT_FOURTH_THRESHOLD = 30;

const ODYSSEY_LISTEN_LINK_CLASS = 'odyssey-listen-link';

let translatedReading = null;

const ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS = 'odyssey-translated-listen-link';

const isSettingsPopup = isExtensionContext && location.protocol === 'chrome-extension:' && document.body?.classList.contains('spell-settings-popup');
let uiLanguage = (isSettingsPopup || !isExtensionContext ? (document.documentElement.lang || navigator.language || 'en') : chrome.i18n.getUILanguage()).startsWith('el') ? 'el' : 'en';
let MSG_MANAGER_UI_LANGUAGE = uiLanguage;
let uiMessages;
let uiRequest = 0;
const uiLanguageEvents = new EventTarget();
let extensionRefreshMessage, listenLabel, stopLabel, loadingLabel, processingLabel;
let FLOATING_TRANSLATE_DEFAULT_LABEL, DICTATE_DEFAULT_LABEL;

function uiMessage(key, value) {
	if (!uiMessages) return isExtensionContext ? chrome.i18n.getMessage(key, value) : key;
	const text = uiMessages[key];
	return value === undefined ? text : text.replaceAll('$1', () => value);
}

function updateActionLabels() {
	extensionRefreshMessage = uiMessage('refreshPage');
	listenLabel = '🔊 ' + uiMessage('listen');
	stopLabel = '⏹️ ' + uiMessage('stop');
	loadingLabel = '⏳ ' + uiMessage('loading');
	processingLabel = '⏳ ' + uiMessage('processing');
	FLOATING_TRANSLATE_DEFAULT_LABEL = '🌍 ' + uiMessage('translate');
	DICTATE_DEFAULT_LABEL = '🎙️ ' + uiMessage('dictate');
}

async function loadUiLanguage() {
	const request = ++uiRequest;
	const catalog = await chrome.runtime.sendMessage({ type: 'get-ui-catalog' });
	if (request !== uiRequest) return;
	if (catalog.error) throw new Error(catalog.error);
	uiLanguage = MSG_MANAGER_UI_LANGUAGE = catalog.language;
	uiMessages = catalog.messages;
	if (location.protocol === 'chrome-extension:') document.documentElement.lang = uiLanguage === 'el' ? 'el-GR' : 'en';
	updateActionLabels();
	uiLanguageEvents.dispatchEvent(new Event('change'));
}

const uiLanguageReady = isSettingsPopup || !isExtensionContext ? null : loadUiLanguage().catch(error => console.error(`[Language] ${error.message}`));
if (!isSettingsPopup && isExtensionContext) {
	updateActionLabels();
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area === 'sync' && changes[DEFAULT_LANGUAGE_STORAGE_KEY]) {
			loadUiLanguage().catch(error => console.error(`[Language] ${error.message}`));
		}
	});
}

function traceDesktopSignaling(peer) {
	const socket = peer.socket;
	if (!socket) return;
	// PeerJS 1.5.5 can return from send() before calling WebSocket.send().
	// Trace only this peer's transport, including its replacement after reconnect.
	const send = socket.send;
	let transport;
	socket.send = function (message) {
		const ws = this._socket;
		const label = `type=${message.type} to=${message.dst || 'server'} connection=${message.payload?.connectionId || '-'}`;
		console.debug(`[PeerJS] send requested ${label} readyState=${ws?.readyState ?? 'absent'} disconnected=${this._disconnected}`);
		if (ws && ws !== transport) {
			transport = ws;
			const sendFrame = ws.send;
			ws.send = function (frame) {
				const result = sendFrame.call(this, frame);
				try {
					const data = JSON.parse(frame);
					if (data.type !== 'HEARTBEAT') {
						console.debug(`[WebSocket] send returned type=${data.type} to=${data.dst || 'server'} connection=${data.payload?.connectionId || '-'} readyState=${this.readyState} bufferedBytes=${this.bufferedAmount}`);
					}
				} catch (error) {
					console.warn('[WebSocket] Frame diagnostics ' + formatOriginalError(error));
				}
				return result;
			};
		}
		try {
			return send.call(this, message);
		} catch (error) {
			console.error(`[PeerJS] send failed ${label} ${formatOriginalError(error)}`);
			throw error;
		}
	};
}

if (!isExtensionContext) {
	// Capture desktop console messages before PeerJS and the host bridges start.
	(() => {
		const panel = document.getElementById('debug-logs');
		if (!panel) return;
		const output = document.getElementById('debug-output');
		document.getElementById('copy-debug-logs').addEventListener('click', async () => {
			try {
				await navigator.clipboard.writeText(output.textContent);
				trigger_correct('Debug logs copied.');
			} catch (error) {
				trigger_error(error);
				window.getSelection()?.selectAllChildren(output);
			}
		});
		const report = console.error.bind(console);
		panel.addEventListener('toggle', () => {
			if (panel.open) output.scrollTop = output.scrollHeight;
		});
		for (const level of ['debug', 'log', 'info', 'warn', 'error']) {
			const original = console[level].bind(console);
			console[level] = (...args) => {
				original(...args);
				try {
					const message = args.map(value => {
						if (value instanceof Error || value instanceof DOMException) return formatOriginalError(value);
						// Keep raw objects (including SDP and dictation packets) in DevTools only.
						return typeof value === 'object' && value !== null ? Object.prototype.toString.call(value) : String(value);
					}).join(' ');
					const follow = panel.open && output.scrollHeight - output.clientHeight - output.scrollTop < 8;
					output.append(new Date().toISOString() + ' [' + level + '] ' + message + '\n');
					if (output.childNodes.length > 500) output.firstChild.remove();
					if (follow) output.scrollTop = output.scrollHeight;
				} catch (error) {
					report('[Debug logs] ' + formatOriginalError(error));
				}
			};
		}
		window.addEventListener('error', event => console.error(`[Window] ${event.message} @ ${event.filename}:${event.lineno}:${event.colno}`));
		window.addEventListener('unhandledrejection', event => console.error('[Unhandled rejection]', event.reason));
		for (const state of ['online', 'offline']) window.addEventListener(state, () => console.info('[Network] ' + state));
	})();

	document.addEventListener('DOMContentLoaded', () => {
		const reviewLink = document.getElementById('marketplace-review-link');
		if (reviewLink) reviewLink.href = APP_MARKETPLACE_REVIEW_URL;
	});

	// Storage callbacks required by the shared license and trial manager on desktop.
	window.initStorage = function initStorage() {
		return window.localStorage;
	};
	window.getStorageData = function getStorageData(key) {
		return localStorage.getItem(key);
	};
	window.setStorageData = function setStorageData(key, value) {
		localStorage.setItem(key, value);
	};
}

const FLOATING_TRANSLATE_LABEL_DEBOUNCE_MS = 2000;

let activeTranslatedListenLink = null;

let activeTranslateLink = null;

let translateActionInFlight = false;

let translateLabelDetectTimer = null;

let translateLabelDetectRequestId = 0;

let translateLabelSelectionText = '';

const SPEECH_SYNTHESIS_KEY = '.skia/speech-synthesis.txt';
const NATIVE_LOCAL_SPEECH_KEY = '.skia/native-local-speech.txt';

async function prepareNativeSpeech(language, onProgress) {
	const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
	if (!Recognition?.available || !('processLocally' in Recognition.prototype)) {
		throw new Error(uiMessage('offlineSpeechUnavailable'));
	}
	const options = { langs: [language], processLocally: true };
	const status = await Recognition.available(options);
	if (status === 'available') return;
	if (status === 'unavailable') throw new Error(uiMessage('offlineSpeechUnsupported', language));
	onProgress(uiMessage('downloading', language));
	if (!await Recognition.install(options)) throw new Error(uiMessage('offlineSpeechInstallFailed', language));
}

/**
 * Clean text for speech synthesis.
 * @param {string} text
 * @returns {string}
 */
function cleanTextForSpeech(text) {
	let cleanedText = text;

	cleanedText = cleanedText.replace(/&(?:amp;)?(?:lt|gt);|[<>]/gi, ' ');
	cleanedText = cleanedText.replace(/\b(?:[\w+-]+:\/\/|www\.|mailto:|tel:|data:)\S+/gi, ' ');
	// Keep decimal numbers when removing filenames and domains.
	cleanedText = cleanedText.replace(/\b[\w-]+(?:\.[\w-]+)*\.[a-z][a-z0-9]*\b/gi, ' ');
	// Include emoji modifiers, flags, keycaps and the joiners in combined emoji.
	cleanedText = cleanedText.replace(/[0-9#*]\uFE0F?\u20E3|[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u2190-\u21FF\u2300-\u23FF\u2600-\u27BF\u2B00-\u2BFF]/gu, ' ');
	cleanedText = cleanedText.replace(/[\uFE0E\uFE0F\u200B\u200D]/g, '');
	cleanedText = cleanedText.replace(/["“”„«»]|(?<!\p{L})['‘’]|['‘’](?!\p{L})/gu, '');

	// Keep decimal separators and times intact.
	cleanedText = cleanedText.replace(/([,.:;!?)\]])(?!\d)/g, '$1 ');

	// Ensure space before opening punctuation (parentheses, brackets)
	cleanedText = cleanedText.replace(/([(\[])/g, ' $1');

	// Preserve a pause between lines after removing symbols and empty blocks.
	return cleanedText.replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

/**
 * Clean HTML for speech synthesis by removing specific elements.
 * @param {string} html
 * @returns {string}
 */
function cleanHtmlForSpeech(html) {
	const tempDiv = document.createElement('div');
	tempDiv.innerHTML = html;

	// Exclude tool output, code and quoted suggestions from speech.
	tempDiv.querySelectorAll('[status], code, pre, blockquote, script, style, noscript, [hidden], [aria-hidden="true"]').forEach(element => {
		element.replaceWith(document.createTextNode(' '));
	});
	// textContent alone joins adjacent paragraphs and list items into one word.
	tempDiv.querySelectorAll('br, hr').forEach(element => element.replaceWith('\n'));
	tempDiv.querySelectorAll('p, div, li, h1, h2, h3, h4, h5, h6, td, th, section, article').forEach(element => {
		element.before('\n');
		element.after('\n');
	});
	return cleanTextForSpeech(tempDiv.textContent);
}

const DETECTED_LANGUAGE_TO_SPEECH_LOCALE = Object.freeze({
	ar: 'ar-SA',
	bg: 'bg-BG',
	bn: 'bn-IN',
	cs: 'cs-CZ',
	cy: 'cy-GB',
	da: 'da-DK',
	de: 'de-DE',
	el: 'el-GR',
	en: 'en-US',
	es: 'es-ES',
	et: 'et-EE',
	eu: 'eu-ES',
	fa: 'fa-IR',
	fi: 'fi-FI',
	fil: 'fil-PH',
	fr: 'fr-FR',
	gl: 'gl-ES',
	gu: 'gu-IN',
	he: 'he-IL',
	hi: 'hi-IN',
	hr: 'hr-HR',
	hu: 'hu-HU',
	hy: 'hy-AM',
	id: 'id-ID',
	is: 'is-IS',
	it: 'it-IT',
	ja: 'ja-JP',
	jv: 'jv-ID',
	ka: 'ka-GE',
	kk: 'kk-KZ',
	km: 'km-KH',
	kn: 'kn-IN',
	ko: 'ko-KR',
	ky: 'ky-KG',
	lo: 'lo-LA',
	lt: 'lt-LT',
	lv: 'lv-LV',
	mk: 'mk-MK',
	ml: 'ml-IN',
	mn: 'mn-MN',
	mr: 'mr-IN',
	ms: 'ms-MY',
	my: 'my-MM',
	nb: 'nb-NO',
	ne: 'ne-NP',
	nl: 'nl-NL',
	nn: 'nn-NO',
	no: 'no-NO',
	pa: 'pa-IN',
	pl: 'pl-PL',
	pt: 'pt-PT',
	ro: 'ro-RO',
	ru: 'ru-RU',
	si: 'si-LK',
	sk: 'sk-SK',
	sl: 'sl-SI',
	sq: 'sq-AL',
	sr: 'sr-RS',
	su: 'su-ID',
	sv: 'sv-SE',
	sw: 'sw-KE',
	ta: 'ta-IN',
	te: 'te-IN',
	th: 'th-TH',
	tl: 'fil-PH',
	tr: 'tr-TR',
	uk: 'uk-UA',
	ur: 'ur-PK',
	uz: 'uz-UZ',
	vi: 'vi-VN',
	zh: 'zh-CN',
	'zh-Hant': 'zh-TW'
});

function getSpeechLanguageFromDetectedLanguage(languageCode, fallback = 'en-US') {
	const normalizedLanguageCode = normalizeDetectedLanguageCode(languageCode);
	if (!normalizedLanguageCode) {
		return String(fallback || 'en-US');
	}

	const exactLocale = DETECTED_LANGUAGE_TO_SPEECH_LOCALE[normalizedLanguageCode];
	if (exactLocale) {
		return exactLocale;
	}

	const primaryCode = normalizedLanguageCode.split('-')[0];
	return DETECTED_LANGUAGE_TO_SPEECH_LOCALE[primaryCode] || normalizedLanguageCode;
}

function selectReadingVoice(utterance, voices, locale) {
	const primary = getPrimaryLanguageCode(locale);
	const matches = voices.filter(voice => getPrimaryLanguageCode(voice.lang) === primary);
	const voice = matches.find(voice => normalizeLanguageCode(voice.lang) === locale)
		|| matches.find(voice => voice.default) || matches[0];
	if (!voice && voices.length && primary !== 'en') {
		return selectReadingVoice(utterance, voices, 'en-US');
	}
	utterance.lang = voice ? normalizeLanguageCode(voice.lang) : locale;
	if (voice) utterance.voice = voice;
}

function expandReadingNumbers(text, language, lpc = false) {
	const greek = language === 'el';
	const units = greek
		? 'μηδέν ένα δύο τρία τέσσερα πέντε έξι επτά οκτώ εννέα δέκα έντεκα δώδεκα δεκατρία δεκατέσσερα δεκαπέντε δεκαέξι δεκαεπτά δεκαοκτώ δεκαεννέα'.split(' ')
		: 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
	const tens = greek
		? ['', '', 'είκοσι','τριάντα','σαράντα','πενήντα','εξήντα','εβδομήντα','ογδόντα','ενενήντα']
		: ['', '', 'twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'];
	const hundreds = ['','','διακόσια','τριακόσια','τετρακόσια','πεντακόσια','εξακόσια','επτακόσια','οκτακόσια','εννιακόσια'];
	const feminine = {1:'μία',3:'τρεις',4:'τέσσερις',13:'δεκατρείς',14:'δεκατέσσερις'};

	function cardinal(value, thousands = false) {
		if (value < 20) return greek && thousands && feminine[value] ? feminine[value] : units[value];
		if (value < 100) return tens[Math.floor(value / 10)] + (value % 10 ? ' ' + cardinal(value % 10, thousands) : '');
		if (value < 1000) {
			const digit = Math.floor(value / 100);
			let head = units[digit] + ' hundred';
			if (greek) {
				head = digit === 1 ? (value === 100 ? 'εκατό' : 'εκατόν') : hundreds[digit];
				if (thousands) head = head.replace(/σια$/, 'σιες');
			}
			return head + (value % 100 ? ' ' + cardinal(value % 100, thousands) : '');
		}
		const scale = value >= 1e9 ? 1e9 : value >= 1e6 ? 1e6 : 1000;
		const count = Math.floor(value / scale);
		let head;
		if (!greek) head = cardinal(count) + (scale === 1000 ? ' thousand' : scale === 1e6 ? ' million' : ' billion');
		else if (scale === 1000) head = count === 1 ? 'χίλια' : cardinal(count, true) + ' χιλιάδες';
		else if (scale === 1e6) head = count === 1 ? 'ένα εκατομμύριο' : cardinal(count) + ' εκατομμύρια';
		else head = count === 1 ? 'ένα δισεκατομμύριο' : cardinal(count) + ' δισεκατομμύρια';
		return head + (value % scale ? ' ' + cardinal(value % scale) : '');
	}

	const pattern = /(?<![\p{L}\d])(?:(?:\+\d{1,3}[ -]?)?\d{3}[ -]\d{3}[ -]\d{4}|(?:[01]?\d|2[0-3]):[0-5]\d|€?[−-]?\d+(?:[.,]\d+)*(?:[ \u00a0]?[€%])?)(?![\p{L}\d])/gu;
	return text.replace(pattern, (token, offset) => {
		if (token.includes(':')) {
			const [hour, minute] = token.split(':').map(Number);
			if (!minute) return cardinal(hour) + (greek ? ' ακριβώς' : lpc ? ' o clock' : " o'clock");
			return cardinal(hour) + (greek ? ' και ' : minute < 10 ? ' oh ' : ' ') + cardinal(minute);
		}
		const before = text.slice(Math.max(0, offset - 32), offset).toLowerCase();
		const digits = token.replace(/\D/g, '');
		if (/(?:pin|code|phone|tel|otp|κωδικός|κωδικοσ|κωδικό|κωδικος|τηλέφωνο|τηλεφωνο|τηλ|πιν)[:. ]*$/u.test(before)
			|| before.endsWith('+') || /^\+/.test(token) || /^\d+[ -]\d/.test(token)
			|| /^0\d/.test(token) || digits.length > 12 || /^(?:[26]\d{9}|1\d{10})$/.test(token)) {
			return digits.split('').map(d => units[d]).join(' ');
		}
		const raw = token.replace(/[€% −-]/g, '').trim();
		const grouped = greek ? /^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/ : /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
		const normalized = grouped.test(raw) ? raw.replace(greek ? /\./g : /,/g, '') : raw;
		const parts = normalized.split(/[.,]/);
		if (parts.length > 2) return token;
		const [integer, fraction] = parts;
		let result = /[−-]/.test(token) ? (greek ? 'μείον ' : 'minus ') : '';
		result += cardinal(Number(integer));
		if (fraction) {
			result += greek ? ' κόμμα ' : ' point ';
			result += greek && fraction.length === 2 && fraction[0] !== '0'
				? cardinal(Number(fraction)) : [...fraction].map(d => units[d]).join(' ');
		}
		if (token.includes('%')) result += greek ? ' τοις εκατό' : ' percent';
		if (token.includes('€')) result += greek ? ' ευρώ' : raw === '1' ? ' euro' : ' euros';
		return result;
	});
}

async function createReadingUtterance(text, language) {
	const [engine, detected] = await Promise.all([
		getStorageData(SPEECH_SYNTHESIS_KEY),
		language || detectLanguage(text)
	]);
	const languageCode = getSpeechLanguageFromDetectedLanguage(detected);
	if (engine === 'lpc') return { engine, text, lang: languageCode };
	const locale = languageCode === 'und' ? 'en-US' : languageCode;
	const synthesis = window.speechSynthesis;
	if (!synthesis?.speak || typeof SpeechSynthesisUtterance !== 'function') {
		throw new Error(uiMessage('speechSynthesisUnavailable'));
	}
	const primary = getPrimaryLanguageCode(locale);
	if ((primary === 'el' || primary === 'en') && /\d/.test(text)) {
		text = expandReadingNumbers(text, primary);
	}
	const utterance = new SpeechSynthesisUtterance(text);
	utterance.lang = locale;
	return utterance;
}

function getSkiaSpeechController() {
	if (window.__skiaSpeechController) return window.__skiaSpeechController;

	const listeners = new Set();
	const state = { owner: null, active: false, isStopping: false, sessionId: 0 };
	let current = null;
	let submitted = false;
	let playback = null;

	function notify() {
		for (const listener of listeners) {
			try { listener({ ...state }); }
			catch (error) { console.error('[Speech] ' + error.message); }
		}
	}

	const controller = {
		getState() {
			return { ...state };
		},
		isActive(owner = null) {
			return state.active && (!owner || state.owner === owner);
		},
		start(owner) {
			if (current) this.stop();
			state.sessionId++;
			state.owner = owner;
			state.active = true;
			notify();
			return state.sessionId;
		},
		speak(owner, utterance) {
			this.start(owner);
			const onEnd = utterance.onend;
			const onError = utterance.onerror;
			const synthesis = utterance.engine === 'lpc' ? null : window.speechSynthesis;
			const traceReading = owner === 'translated-listen';
			let voiceTimer;
			let started = false;
			const finish = (callback, event) => {
				if (current !== utterance) return;
				clearTimeout(voiceTimer);
				synthesis?.removeEventListener('voiceschanged', playWhenReady);
				playback = null;
				current = null;
				submitted = false;
				utterance.onstart = utterance.onend = utterance.onerror = null;
				state.owner = null;
				state.active = state.isStopping = false;
				notify();
				callback?.(event);
			};
			current = utterance;
			const onStart = utterance.onstart;
			if (utterance.engine === 'lpc') {
				playback = new AbortController();
				const { signal } = playback;
				signal.addEventListener('abort', () => finish(onError, { error: 'canceled' }), { once: true });
				playLpcReading(utterance, signal).then(
					() => finish(onEnd),
					error => finish(onError, { error: error.message || String(error) })
				);
				return;
			}
			utterance.onstart = event => {
				started = true;
				onStart?.(event);
			};
			utterance.onend = event => finish(onEnd, event);
			utterance.onerror = event => {
				if (current !== utterance) return;
				// A listed voice can be unavailable at playback time. Never replay a partial reading.
				if (!started && !state.isStopping && getPrimaryLanguageCode(utterance.lang) !== 'en'
					&& (event.error === 'voice-unavailable' || event.error === 'language-unavailable')) {
					if (traceReading) console.warn(`[Listen in] fallback=${utterance.lang}->en-US error=${event.error}`);
					else console.warn('[Speech] ' + utterance.lang + ': ' + event.error);
					try {
						const english = new SpeechSynthesisUtterance(utterance.text);
						english.lang = 'en-US';
						english.volume = utterance.volume;
						english.onstart = onStart;
						english.onend = onEnd;
						english.onerror = onError;
						finish(null);
						this.speak(owner, english);
					} catch (error) {
						finish(onError, { error: error.message || String(error) });
					}
					return;
				}
				finish(onError, event);
			};
			// An empty voiceschanged event does not mean the list is ready.
			function playWhenReady() {
				if (current !== utterance) return;
				try {
					const voices = synthesis.getVoices();
					if (!voices.length) return;
					clearTimeout(voiceTimer);
					synthesis.removeEventListener('voiceschanged', playWhenReady);
					selectReadingVoice(utterance, voices, utterance.lang);
					submitted = true;
					synthesis.speak(utterance);
				} catch (error) {
					finish(onError, { error: error.message || String(error) });
				}
			}
			voiceTimer = setTimeout(() => {
				finish(onError, { error: 'No browser voices became available within 5 seconds.' });
			}, 5000);
			synthesis.addEventListener('voiceschanged', playWhenReady);
			playWhenReady();
		},
		stop(owner = null) {
			if (owner && state.owner && state.owner !== owner) return false;
			state.sessionId++;
			if (current) {
				state.isStopping = true;
				const utterance = current;
				try {
					// While waiting for voices there is nothing in the browser queue to cancel.
					if (playback) playback.abort();
					else if (submitted) window.speechSynthesis.cancel();
				} finally {
					// Cancellation does not always dispatch an event in the browser.
					utterance.onerror?.({ error: 'canceled' });
				}
			} else {
				state.owner = null;
				state.active = false;
				notify();
			}
			return true;
		},
		subscribe(listener) {
			if (typeof listener !== 'function') return () => {};
			listeners.add(listener);
			listener({ ...state });
			return () => listeners.delete(listener);
		}
	};

	window.addEventListener('pagehide', () => controller.stop());
	window.__skiaSpeechController = controller;
	return controller;
}

function getGlobalSpeechController() {
	if (typeof getSkiaSpeechController === 'function') {
		return getSkiaSpeechController();
	}
	return null;
}

function createSpellCheckHighlightRange(root, startOffset, endOffset, targetDocument, targetWindow) {
	const walker = targetDocument.createTreeWalker(root, targetWindow.NodeFilter.SHOW_TEXT);
	const range = targetDocument.createRange();
	let currentOffset = 0;
	let startPoint = null;
	let endPoint = null;
	let textNode = walker.nextNode();

	while (textNode) {
		const nextOffset = currentOffset + (textNode.textContent || '').length;
		if (!startPoint && startOffset >= currentOffset && startOffset <= nextOffset) {
			startPoint = { node: textNode, offset: startOffset - currentOffset };
		}
		if (endOffset >= currentOffset && endOffset <= nextOffset) {
			endPoint = { node: textNode, offset: endOffset - currentOffset };
			break;
		}
		currentOffset = nextOffset;
		textNode = walker.nextNode();
	}

	if (!startPoint || !endPoint) return null;
	range.setStart(startPoint.node, startPoint.offset);
	range.setEnd(endPoint.node, endPoint.offset);
	return range;
}

function showSpellCheckCorrectionHighlights(highlightContext, corrections) {
	if (highlightContext?.control) {
		showSpellCheckControlHighlights(highlightContext, corrections);
		return;
	}
	const targetDocument = highlightContext?.targetDocument;
	const targetWindow = targetDocument?.defaultView;
	const highlightRegistry = targetWindow?.CSS?.highlights;
	if (!highlightRegistry || typeof targetWindow.Highlight !== 'function' || !Array.isArray(corrections) || corrections.length === 0) {
		return;
	}

	const ranges = corrections.map((correction) => {
		const sourceStart = highlightContext.startOffset + correction.start;
		const sourceEnd = highlightContext.startOffset + correction.end;
		const start = highlightContext.characterOffsets ? highlightContext.characterOffsets.get(sourceStart) : sourceStart;
		const end = highlightContext.characterOffsets ? highlightContext.characterOffsets.get(sourceEnd - 1) + 1 : sourceEnd;
		if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) {
			console.warn(`[Highlight] Missing position | start=${sourceStart} | end=${sourceEnd}`);
			return null;
		}
		try {
			const range = createSpellCheckHighlightRange(highlightContext.root, start, end, targetDocument, targetWindow);
			if (range && correction.correctedWord && range.toString().replace(/\s/gu, '') !== correction.correctedWord.replace(/\s/gu, '')) return null;
			return range;
		} catch (error) {
			console.error(`[Highlight] start=${start} | end=${end} | ${error.message}`);
			return null;
		}
	}).filter(Boolean);

	if (ranges.length === 0) return;

	const highlightRoot = highlightContext.root.getRootNode();
	if (highlightRoot instanceof targetWindow.ShadowRoot && !highlightRoot.querySelector('style[data-speakleaf-corrections]')) {
		const style = targetDocument.createElement('style');
		style.dataset.speakleafCorrections = '';
		style.textContent = Array.from({ length: 10 }, (_, index) => {
			const step = index + 1;
			const opacity = (step * 0.035).toFixed(3);
			return `::highlight(ceres-spell-correction-${step}) { background-color: rgba(34, 197, 94, ${opacity}); }`;
		}).join('\n');
		highlightRoot.append(style);
	}
	const highlight = new targetWindow.Highlight(...ranges);
	const prefix = 'ceres-spell-correction';
	for (let step = 1; step <= 10; step++) highlightRegistry.delete(`${prefix}-${step}`);
	highlightRegistry.set(`${prefix}-10`, highlight);
	targetWindow.setTimeout(() => {
		let step = 10;
		const timer = targetWindow.setInterval(() => {
			const name = `${prefix}-${step}`;
			if (highlightRegistry.get(name) !== highlight) {
				targetWindow.clearInterval(timer);
				return;
			}
			highlightRegistry.delete(name);
			step--;
			if (step > 0 && highlightContext.root.isConnected) highlightRegistry.set(`${prefix}-${step}`, highlight);
			else targetWindow.clearInterval(timer);
		}, 40);
	}, 1000);
}

async function clearSpellCheckSelection(selectionInfo) {
	if (selectionInfo?.type === 'remote-iframe') {
		const result = await replaceRemoteIframeSelection('', '', selectionInfo, { clearSpellCheckSelection: true });
		if (!result?.success) throw new Error(result?.message || uiMessage('clearSelectionFailed'));
	} else {
		const targetWindow = selectionInfo?.iframeWindow || selectionInfo?.element?.ownerDocument?.defaultView || window;
		suppressProgrammaticSelectionTracking('spell-check-no-corrections');
		if (selectionInfo?.type === 'input-textarea' && selectionInfo.element?.isConnected) {
			const caret = selectionInfo.element.selectionEnd;
			selectionInfo.element.setSelectionRange(caret, caret);
		}
		targetWindow.getSelection()?.removeAllRanges();
	}
	suppressProgrammaticSelectionTracking('spell-check-no-corrections');
	window.getSelection()?.removeAllRanges();
	storedSelectionInfo = null;
}

async function executeSelectionAction(action, link = null, capturedSelection) {
	const requestId = action === 'spell-check' ? crypto.randomUUID() : null;
	let originalLabel;
	let showingInitialProgress = false;
	let request;
	try {
		const speechController = getGlobalSpeechController();
		if (action === 'listen') {
			if (!translatedReading) await handleVirtualListenAction(link, capturedSelection);
			return;
		}
		if (action === 'translated-listen' && activeReading) {
			speechController.stop('listen');
			activeReading?.finish();
		}
		if (action === 'stop-listening' || (action === 'translated-listen' && (translatedReading || speechController.isActive(action)))) {
			translatedReading = null;
			speechController.stop();
			activeReading?.finish();
			const translatedLink = activeTranslatedListenLink;
			activeTranslatedListenLink = null;
			if (translatedLink) await syncTranslatedListenLinkContent(translatedLink);
			return;
		}
		if (link?.dataset.selectionActionPending === '1') return;
		if (action === 'translated-listen') {
			request = {};
			translatedReading = request;
		}
		if (link) {
			originalLabel = link.innerText;
			link.dataset.selectionActionPending = '1';
			link.innerText = ['listen', 'translated-listen'].includes(action) ? loadingLabel : processingLabel;
			showingInitialProgress = true;
		}
		const selection = capturedSelection === undefined
			? await refreshSelectionForVirtualTextAction(action, { requireElement: false })
			: capturedSelection;
		if (!selection?.text?.trim()) throw new Error(uiMessage('selectText'));
		const editable = !!(selection.isEditable || selection.remoteIsEditable);
		if (['spell-check', 'translate'].includes(action) && !editable) throw new Error(uiMessage('selectEditable'));
		const snapshot = { ...selection, range: selection.range?.cloneRange() };
		if (action === 'spell-check') {
			await handleVirtualSpellCheckAction(link, snapshot, requestId);
		} else if (action === 'translate') {
			if (translateActionInFlight) return;
			await handleVirtualTranslateAction(link, snapshot);
		} else if (action === 'translated-listen') {
			if (translatedReading !== request) return;
			await handleVirtualTranslatedListenAction(link, snapshot, request);
		}
	} catch (error) {
		console.error(`[Select Action] ${action} failed: ${error.message}`);
		trigger_error(error.message);
	} finally {
		if (request && translatedReading === request) translatedReading = null;
		if (showingInitialProgress) {
			delete link.dataset.selectionActionPending;
			if (link.innerText === processingLabel || (link.innerText === loadingLabel &&
				link !== activeTranslatedListenLink)) link.innerText = originalLabel;
		}
	}
}

let activeReading = null;

async function handleVirtualListenAction(link, capturedSelection) {
	const controller = getSkiaSpeechController();
	if (activeReading) {
		controller.stop('listen');
		activeReading?.finish();
		return;
	}
	if (link && capturedSelection === undefined && shouldSkipVirtualAction(link, 'listen', 500)) return;

	const request = {
		finish() {
			if (activeReading !== request) return;
			activeReading = null;
			if (link) {
				delete link.dataset.readingOwner;
				const owners = floatingButton.dataset;
				link.dataset.toolbarOwner = owners.spellSelectionOwner || owners.voiceSelectionOwner || '';
			link.innerText = listenLabel;
			}
			hideFloatingButton();
		}
	};
	activeReading = request;
	if (link) {
		link.dataset.readingOwner = FLOATING_ACTION_OWNER;
		link.innerText = loadingLabel;
	}
	try {
		const selection = capturedSelection === undefined
			? await refreshSelectionForVirtualTextAction('listen', { requireElement: false })
			: capturedSelection;
		if (activeReading !== request) return;
		const text = selection?.html ? cleanHtmlForSpeech(selection.html) : cleanTextForSpeech(selection?.text || '');
		if (!text.trim()) {
			request.finish();
			trigger_notice(uiMessage('readFirst'));
			return;
		}
		if (!await checkUserTrial()) {
			request.finish();
			return;
		}
		if (activeReading !== request) return;
		const language = getSpeechLanguageFromDetectedLanguage(await detectLanguage(text), navigator.language || 'en-US');
		const utterance = await createReadingUtterance(text, language);
		if (activeReading !== request) return;
		utterance.onstart = () => {
			if (link && activeReading === request) link.innerText = stopLabel;
		};
		utterance.onend = () => {
			if (activeReading !== request) return;
			request.finish();
		};
		utterance.onerror = event => {
			request.finish();
			if (event.error !== 'canceled' && event.error !== 'interrupted') trigger_error(event.error);
		};
		controller.speak('listen', utterance);
	} catch (error) {
		request.finish();
		trigger_error(error.message || String(error));
	}
}

async function getTranslatedListenButtonDescriptor() {
	let preferredLanguageCode = navigator.language || 'en-US';
	try {
		const preferredLanguage = await getUserPreferredLanguage();
		preferredLanguageCode = normalizeLanguageCode(preferredLanguage?.code || preferredLanguageCode) || 'en-US';
	} catch (_) {
		preferredLanguageCode = normalizeLanguageCode(preferredLanguageCode) || 'en-US';
	}

	const displayLanguage = getLanguageDisplayName(preferredLanguageCode, uiLanguage);
	return {
		code: preferredLanguageCode,
		translateLabel: uiMessage('translateIn', displayLanguage),
		label: '🔊 ' + uiMessage('listenIn', displayLanguage),
		title: uiMessage('translateRead', displayLanguage)
	};
}

async function syncTranslatedListenLinkContent(link) {
	if (!link) return;
	const descriptor = await getTranslatedListenButtonDescriptor();
	link.title = descriptor.title;
	if (activeTranslatedListenLink !== link) link.innerText = descriptor.label;
}

async function handleVirtualTranslatedListenAction(link, selectionInfo, request) {
	const speechController = getGlobalSpeechController();
	const textToTranslate = selectionInfo?.html ? cleanHtmlForSpeech(selectionInfo.html)
		: cleanTextForSpeech(selectionInfo?.text || '');
	if (!textToTranslate.trim()) {
		trigger_notice(uiMessage('readFirst'));
		return;
	}
	if (!await checkUserTrial()) return;
	const descriptor = await getTranslatedListenButtonDescriptor();
	if (translatedReading !== request) return;
	activeTranslatedListenLink = link;
	if (link) link.innerText = loadingLabel;
	const onStart = () => {
		if (link && activeTranslatedListenLink === link) link.innerText = stopLabel;
	};
	try {
		const translationResult = await window.translateText(textToTranslate, {
			targetLanguage: descriptor.code, preventAutoFlip: true, traceReading: true
		});
		if (translatedReading !== request) return;
		if (link && activeTranslatedListenLink === link) link.innerText = loadingLabel;
		const translatedText = String(translationResult && typeof translationResult === 'object'
			? translationResult.text || '' : translationResult || '').trim();
		const spokenText = cleanTextForSpeech(translatedText);
		if (!spokenText) {
			activeTranslatedListenLink = null;
			await syncTranslatedListenLinkContent(link);
			return;
		}
		const utterance = await createReadingUtterance(spokenText, descriptor.code);
		if (translatedReading !== request || activeTranslatedListenLink !== link) return;
		utterance.onend = async () => {
			if (activeTranslatedListenLink === link) {
				activeTranslatedListenLink = null;
				await syncTranslatedListenLinkContent(link);
			}
			hideFloatingButton();
		};
		utterance.onerror = async event => {
			if (event.error !== 'canceled' && event.error !== 'interrupted') trigger_error(event.error);
			if (activeTranslatedListenLink === link) {
				activeTranslatedListenLink = null;
				await syncTranslatedListenLinkContent(link);
			}
			hideFloatingButton();
		};
		utterance.onstart = onStart;
		speechController.speak('translated-listen', utterance);
	} catch (error) {
		if (translatedReading !== request) return;
		console.error('[Ceres][Listen In] Failed to translate and read selection: ' + (error?.message || error));
		trigger_error(uiMessage('readFailed', error?.message || String(error)));
		activeTranslatedListenLink = null;
		await syncTranslatedListenLinkContent(link);
		hideFloatingButton();
	}
}

function stopTranslateLabelDetection() {
	if (translateLabelDetectTimer) {
		clearTimeout(translateLabelDetectTimer);
		translateLabelDetectTimer = null;
	}
	translateLabelDetectRequestId++;
	translateLabelSelectionText = '';
}

function scheduleTranslateLabelDetection(link, textToDetect, shouldShowTranslate) {
	if (!shouldShowTranslate || !link || !textToDetect || activeTranslateLink === link) {
		if (!shouldShowTranslate) stopTranslateLabelDetection();
		return;
	}
	const selectionText = String(textToDetect).trim();
	if (!selectionText) {
		stopTranslateLabelDetection();
		return;
	}
	if (selectionText === translateLabelSelectionText) return;
	translateLabelSelectionText = selectionText;
	const requestId = ++translateLabelDetectRequestId;
	if (translateLabelDetectTimer) clearTimeout(translateLabelDetectTimer);
	translateLabelDetectTimer = setTimeout(async () => {
		translateLabelDetectTimer = null;
		try {
			const languagePair = await resolveTranslateLanguagePair(selectionText);
			if (requestId !== translateLabelDetectRequestId || selectionText !== translateLabelSelectionText || !link.isConnected || activeTranslateLink === link) return;
			link.innerText = '🌍 ' + uiMessage('translateIn', getLanguageDisplayName(languagePair.targetLanguageCode, uiLanguage));
		} catch (error) {
			if (requestId === translateLabelDetectRequestId && activeTranslateLink !== link) link.innerText = FLOATING_TRANSLATE_DEFAULT_LABEL;
		}
	}, FLOATING_TRANSLATE_LABEL_DEBOUNCE_MS);
}

async function handleVirtualTranslateAction(link, selectionInfo) {
	if (translateActionInFlight || activeTranslateLink) return;
	translateActionInFlight = true;
	const originalText = link?.innerText;
	try {
		const textToTranslate = selectionInfo?.text || '';
		if (!textToTranslate.trim()) {
			trigger_notice(uiMessage('translateFirst'));
			return;
		}
		if (!await checkUserTrial()) return;
		saveSelectionToLocalStorage();
		activeTranslateLink = link;
		if (link) link.innerText = loadingLabel;
		const translationResult = await window.translateText(textToTranslate);
		const translatedText = translationResult && typeof translationResult === 'object' ? translationResult.text : translationResult;
		const translatedHtml = translationResult && typeof translationResult === 'object' ? translationResult.html : translationResult;
		if (translatedHtml || translatedText) {
			const result = await replaceCurrentSelectionFromFloatingToolbar(translatedText, translatedHtml || translatedText, selectionInfo);
			if (!result.success) throw new Error(result.message);
			await checkUserReviewPrompt();
		}
	} catch (error) {
		console.error('[Ceres][UI][Translate] Action failed: ' + (error?.message || error));
		trigger_error(uiMessage('translationFailed', error?.message || String(error)));
	} finally {
		if (link) link.innerText = originalText;
		activeTranslateLink = null;
		translateActionInFlight = false;
	}
}

let activeDictation = null;

async function handleDictateAction(link) {
	if (activeDictation) {
		activeDictation.stop();
		return;
	}
	let finish;
	const recording = new Promise(resolve => { finish = resolve; });
	let port;
	let startingTimer;
	let recordingActive = false;
	let cancelled = false;
	function stop() {
		if (!recordingActive) return;
		recordingActive = false;
		link.innerText = '⏳ ' + uiMessage('dictateProgress');
		try {
			port.postMessage({ type: 'stop' });
		} catch (error) {
			finish({ error: error.message });
		}
	}
	function cancel() {
		cancelled = true;
		port?.disconnect();
		finish({ cancelled: true });
	}
	function interact(event) {
		if (!event.isTrusted || event.isComposing) return;
		if (event.type === 'keydown' && event.key !== 'Escape' && event.key !== 'Enter') return;
		if (event.key !== 'Escape' && !recordingActive) return;
		event.preventDefault();
		event.stopImmediatePropagation();
		if (event.repeat) return;
		if (event.key === 'Escape') cancel();
		else stop();
	}
	activeDictation = { stop };
	link.innerText = '⏳ ' + uiMessage('dictateWait');
	document.addEventListener('keydown', interact, true);
	window.addEventListener('pagehide', cancel);
	try {
		const selection = await refreshSelectionForVirtualTextAction('dictate', { requireElement: false });
		if (!selection?.isCaretOnly || !(selection.isEditable || selection.remoteIsEditable)) {
			throw new Error(uiMessage('placeCursor'));
		}
		const snapshot = { ...selection, range: selection.range?.cloneRange() };
		if (cancelled || !await checkUserTrial()) return;
		const language = await getUserPreferredLanguage();
		const nativeLocal = await getStorageData(NATIVE_LOCAL_SPEECH_KEY) === '1';
		if (cancelled) return;
		if (nativeLocal) {
			await prepareNativeSpeech(language.code, text => {
				if (!cancelled) link.innerText = '⏳ ' + text;
			});
			if (cancelled) return;
		}
		const response = await chrome.runtime.sendMessage({ type: 'prepare-dictation' });
		if (cancelled || response.cancelled) return;
		if (!response.success) throw new Error(response.error);
		port = chrome.runtime.connect({ name: 'dictate' });
		port.onDisconnect.addListener(() => {
			finish({ error: chrome.runtime.lastError?.message || uiMessage('micDisconnected') });
		});
		startingTimer = setTimeout(() => finish({ errorKey: 'micTimeout' }), 15000);
		port.onMessage.addListener(result => {
			clearTimeout(startingTimer);
			if (result.started) {
				recordingActive = true;
				link.innerText = '⏹️ ' + uiMessage('dictateStop');
				document.addEventListener('click', interact, true);
			} else {
				finish(result);
			}
		});
		port.postMessage({ type: 'start', language: language.code, nativeLocal });
		const speech = await recording;
		recordingActive = false;
		if (cancelled || speech.cancelled) return;
		if (speech.needsSetup) {
			await chrome.runtime.sendMessage({ type: 'prepare-dictation', forceSetup: true });
			return;
		}
		if (speech.errorKey) throw new Error(uiMessage(speech.errorKey, speech.errorValue));
		if (speech.error) throw new Error(speech.error);
		const result = await replaceCurrentSelectionFromFloatingToolbar(speech.text, null, snapshot, {
			useCapturedSelection: true, preserveExactText: true, expectedText: '',
			allowCaretFocusRecovery: false, verifyInsertion: true
		});
		if (!result.success) throw new Error(result.message);
		await checkUserReviewPrompt();
	} finally {
		clearTimeout(startingTimer);
		document.removeEventListener('keydown', interact, true);
		document.removeEventListener('click', interact, true);
		window.removeEventListener('pagehide', cancel);
		port?.disconnect();
		activeDictation = null;
		link.innerText = DICTATE_DEFAULT_LABEL;
	}
}

function initializeSpellActions() {
	if (!floatingButton.querySelector('.' + ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS)) {
		const translatedListenLink = document.createElement('a');
		translatedListenLink.dataset.toolbarOwner = FLOATING_ACTION_OWNER;
		translatedListenLink.href = '#';
		translatedListenLink.className = ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS;
		translatedListenLink.setAttribute('tabindex', '-1');
		translatedListenLink.style.display = 'none';
		translatedListenLink.style.pointerEvents = 'none';
		floatingButton.appendChild(translatedListenLink);
		void syncTranslatedListenLinkContent(translatedListenLink);
	}
	if (!floatingButton.querySelector('.odyssey-translate-link')) {
		const translateLink = document.createElement('a');
		translateLink.dataset.toolbarOwner = FLOATING_ACTION_OWNER;
		translateLink.href = '#';
		translateLink.id = 'odyssey-translate-link';
		translateLink.className = 'odyssey-translate-link';
		translateLink.innerText = FLOATING_TRANSLATE_DEFAULT_LABEL;
		translateLink.title = uiMessage('translateSelection');
		translateLink.setAttribute('tabindex', '-1');
		translateLink.style.display = 'none';
		translateLink.style.pointerEvents = 'none';
		floatingButton.appendChild(translateLink);
	}

	if (!floatingButton.querySelector('.odyssey-transcript-link')) {
		const transcriptLink = document.createElement('a');
		transcriptLink.dataset.toolbarOwner = FLOATING_ACTION_OWNER;
		transcriptLink.href = '#';
		transcriptLink.className = 'odyssey-transcript-link';
		transcriptLink.innerText = DICTATE_DEFAULT_LABEL;
		transcriptLink.title = uiMessage('dictate');
		transcriptLink.tabIndex = -1;
		transcriptLink.style.display = 'none';
		transcriptLink.style.pointerEvents = 'none';
		floatingButton.appendChild(transcriptLink);
	}
	if (!floatingButton.querySelector('.odyssey-spell-check-link')) {
		const spellCheckLink = document.createElement('a');
		spellCheckLink.dataset.toolbarOwner = FLOATING_ACTION_OWNER;
		spellCheckLink.href = '#';
		spellCheckLink.className = 'odyssey-spell-check-link';
		spellCheckLink.innerText = '🍃 ' + uiMessage('spellCheck');
		spellCheckLink.title = uiMessage('checkSelection');
		spellCheckLink.setAttribute('tabindex', '-1');
		spellCheckLink.style.display = 'none';
		spellCheckLink.style.pointerEvents = 'none';
		floatingButton.appendChild(spellCheckLink);
	}
}

function showSpellActions(hasText, editable, effectiveText) {
	const transcriptLink = floatingButton.querySelector('.odyssey-transcript-link');
	if (transcriptLink) {
		transcriptLink.style.display = activeDictation || (editable && !hasText && storedSelectionInfo?.isCaretOnly) ? '' : 'none';
	}
	const translatedListenLink = floatingButton.querySelector('.' + ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS);
	if (translatedListenLink) {
		translatedListenLink.style.display = hasText ? '' : 'none';
		if (activeTranslatedListenLink !== translatedListenLink) void syncTranslatedListenLinkContent(translatedListenLink);
	}
	const translateLink = floatingButton.querySelector('.odyssey-translate-link');
	if (translateLink) {
		const showTranslate = hasText && editable;
		translateLink.style.display = showTranslate ? '' : 'none';
		scheduleTranslateLabelDetection(translateLink, effectiveText, showTranslate);
	}

	const spellCheckLink = floatingButton.querySelector('.odyssey-spell-check-link');
	if (spellCheckLink) {
		spellCheckLink.style.display = hasText && editable ? '' : 'none';
	}
}

async function runSpellToolbarAction(link) {
	if (link.classList.contains('odyssey-transcript-link')) {
		await handleDictateAction(link);
		return;
	}
	const className = link.className;
	const action = className.includes('odyssey-spell-check-link') ? 'spell-check'
		: className.includes(ODYSSEY_LISTEN_LINK_CLASS) ? 'listen'
		: className.includes(ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS) ? 'translated-listen'
		: className.includes('odyssey-translate-link') ? 'translate' : null;
	if (!action) return;
	const stopping = action === 'translated-listen' && getGlobalSpeechController().isActive(action);
	if (action !== 'listen' && !stopping && shouldSkipVirtualAction(link, action, 1200)) {
		return;
	}
	await executeSelectionAction(action, link);
}

let selectionMenuRequest = 0;

async function updateSelectionContextMenu(selectionInfo) {
	const request = ++selectionMenuRequest;
	try {
		const descriptor = await getTranslatedListenButtonDescriptor();
		if (request !== selectionMenuRequest) return;
		const speechController = getGlobalSpeechController();
		const response = await chrome.runtime.sendMessage({
			type: 'SPEAKLEAF_CONTEXT_MENU_STATE',
			hasText: Boolean(selectionInfo?.text?.trim()),
			editable: !!selectionInfo?.isEditable,
			translateLabel: descriptor.translateLabel,
			listenLabel: descriptor.label.replace(/^🔊\s*/, ''),
			speaking: speechController.isActive('listen') || speechController.isActive('translated-listen')
		});
		if (!response?.success) throw new Error(response?.error || 'Could not update Select Action.');
	} catch (error) {
		console.error(`[Select Action] Menu update failed: ${error.message}`);
	}
}

if (isExtensionContext && location.protocol !== 'chrome-extension:') {
	document.addEventListener(`odyssey-selection-changed-${chrome.runtime.id}`, event => {
		if (!document.hasFocus() || document.hidden) return;
		const selection = event.detail?.selectionInfo;
		if (selection?.type === 'remote-iframe') return;
		void updateSelectionContextMenu(selection);
	});


	const CAPTIONS_FONT_SIZE_KEY = '.skia/captions-font-size.txt';
	const CAPTIONS_BOLD_KEY = '.skia/captions-bold.txt';
	const CAPTIONS_TRANSLATE_ENABLED_KEY = '.skia/captions-translate-enabled.txt';
	const CAPTIONS_TRANSLATE_LANG_KEY = '.skia/captions-translate-lang.txt';
	const CAPTIONS_DUB_ENABLED_KEY = '.skia/captions-dub-enabled.txt';
	const CAPTIONS_DUCK_GAIN = 0.03;
	const CAPTIONS_MIN_FONT = 18;
	const CAPTIONS_MAX_FONT = 60;
	const CAPTIONS_DEFAULT_FONT = 32;
	const CAPTIONS_FONT_STEP = 4;
	const CAPTIONS_LANGUAGE_OPTIONS = [
		['auto', 'Auto'],
		['el', 'Ελληνικά'],
		['en', 'English'],
		['de', 'Deutsch'],
		['es', 'Español'],
		['fr', 'Français'],
		['it', 'Italiano'],
		['pt', 'Português'],
		['bg', 'Български'],
		['da', 'Dansk'],
		['he', 'עברית'],
		['hu', 'Magyar'],
		['id', 'Bahasa Indonesia'],
		['ja', '日本語'],
		['ro', 'Română'],
		['tr', 'Türkçe'],
		['zh', '中文']
	];

	let captionsBarElement = null;
	let captionsTextElement = null;
	let captionsBoldButton = null;
	let captionsTranslateButton = null;
	let captionsSelectElement = null;
	let captionsDubButton = null;
	let captionsFontSize = CAPTIONS_DEFAULT_FONT;
	let captionsBold = false;
	let captionsTranslateEnabled = false;
	let captionsDubEnabled = false;
	let captionsDubSpeaking = false;
	let captionsPendingDub = null;
	let captionsDubSessionSeq = 0;
	let captionsTargetLang = 'auto';
	let captionsResolvedSourceLang = 'en';
	let captionsResolvedTargetLang = '';
	let captionsTranslatorLoadingPair = '';
	let captionsModelLoadPromises = new Map();
	let captionsModelRetryState = new Map();
	let captionsSettingsPromise = null;
	let captionsLastRawText = '';
	let captionsLastSourceLang = '';
	let captionsLastState = 'stopped';
	let captionsTranslateSeq = 0;
	let captionsCueTimer = null;
	let captionsClearTimer = null;
	let captionsCueQueue = [];
	let captionsLiveCps = 0;
	let captionsLastDurationMs = 0;
	let captionsLastAutoLangSwitchAt = 0;
	const CAPTIONS_SPEECH_LOCALE_MAP = {
		en: 'en-US', el: 'el-GR', de: 'de-DE', es: 'es-ES', fr: 'fr-FR', it: 'it-IT',
		pt: 'pt-BR', bg: 'bg-BG', da: 'da-DK', he: 'he-IL', iw: 'he-IL', hu: 'hu-HU',
		id: 'id-ID', ja: 'ja-JP', ro: 'ro-RO', tr: 'tr-TR', zh: 'zh-CN', ru: 'ru-RU',
		nl: 'nl-NL', pl: 'pl-PL', ar: 'ar-SA', ko: 'ko-KR', uk: 'uk-UA', sv: 'sv-SE'
	};
	const CAPTIONS_CLAUSE_STARTERS = new Set([
		'and', 'but', 'or', 'so', 'because', 'while', 'when', 'where', 'which', 'that', 'who', 'if', 'although', 'though', 'however', 'then', 'since', 'until', 'unless', 'before', 'after',
		'και', 'αλλά', 'όμως', 'γιατί', 'επειδή', 'όταν', 'ενώ', 'αν', 'εάν', 'ότι', 'πως', 'που', 'ώστε', 'αφού', 'μόλις', 'πριν', 'ή', 'ούτε', 'δηλαδή', 'οπότε'
	]);

	function getCaptionsTranslateButtonLabel() {
		const lang = captionsTargetLang !== 'auto'
			? captionsTargetLang
			: (captionsResolvedTargetLang || (uiLanguage === 'el' ? 'el' : 'en'));
		const displayName = typeof getLanguageDisplayName === 'function'
			? getLanguageDisplayName(lang, uiLanguage)
			: (CAPTIONS_LANGUAGE_OPTIONS.find(([code]) => code === lang)?.[1] || lang);
		return uiMessage('translateIn', displayName);
	}

	function syncCaptionsTranslateControls() {
		if (captionsSelectElement && captionsSelectElement.value !== captionsTargetLang) {
			captionsSelectElement.value = captionsTargetLang;
		}
		if (captionsTranslateButton) {
			captionsTranslateButton.classList.toggle('active', captionsTranslateEnabled);
			captionsTranslateButton.setAttribute('aria-pressed', captionsTranslateEnabled ? 'true' : 'false');
			if (!captionsTranslatorLoadingPair) {
				const label = getCaptionsTranslateButtonLabel();
				captionsTranslateButton.textContent = label;
				captionsTranslateButton.title = label;
			}
		}
		if (captionsDubButton) {
			const isGreekUi = /^el(?:[-_]|$)/i.test(uiLanguage || navigator.language || '');
			const dubAvailable = captionsTranslateEnabled;
			captionsDubButton.classList.toggle('unavailable', !dubAvailable);
			captionsDubButton.setAttribute('aria-disabled', dubAvailable ? 'false' : 'true');
			captionsDubButton.title = dubAvailable
				? (isGreekUi ? 'Ζωντανή μεταγλώττιση' : 'Live dubbing')
				: (isGreekUi ? 'Ενεργοποιήστε τη μετάφραση για να ξεκινήσει η ζωντανή μεταγλώττιση' : 'Enable translation to start live dubbing');
		}
	}

	async function resolveCaptionsLanguagePair(sampleText = '') {
		const manualTarget = captionsTargetLang && captionsTargetLang !== 'auto' ? captionsTargetLang : '';
		if (typeof resolveTranslateLanguagePair === 'function') {
			const pair = await resolveTranslateLanguagePair(sampleText, {
				sourceLanguage: sampleText ? undefined : (captionsLastSourceLang || undefined),
				targetLanguage: manualTarget || undefined,
				preventAutoFlip: Boolean(manualTarget)
			});
			captionsResolvedSourceLang = pair.sourceLanguageCode;
			captionsResolvedTargetLang = pair.targetLanguageCode;
			syncCaptionsTranslateControls();
			return pair;
		}
		const fallbackSource = (captionsLastSourceLang || 'en').split(/[-_]/)[0].toLowerCase();
		const fallbackTarget = manualTarget || (fallbackSource === (uiLanguage === 'el' ? 'el' : 'en') ? 'en' : (uiLanguage === 'el' ? 'el' : 'en'));
		captionsResolvedSourceLang = fallbackSource;
		captionsResolvedTargetLang = fallbackTarget;
		syncCaptionsTranslateControls();
		return { sourceLanguageCode: fallbackSource, targetLanguageCode: fallbackTarget };
	}

	function applyCaptionsFontSize(size) {
		const clamped = Math.max(CAPTIONS_MIN_FONT, Math.min(CAPTIONS_MAX_FONT, Math.round(size)));
		captionsFontSize = clamped;
		if (captionsBarElement) {
			captionsBarElement.style.setProperty('--captions-font-size', `${clamped}px`);
		}
		if (captionsTextElement) {
			captionsTextElement.style.setProperty('font-size', `${clamped}px`, 'important');
		}
		return clamped;
	}

	function applyCaptionsBold(enabled) {
		captionsBold = Boolean(enabled);
		if (captionsTextElement) {
			captionsTextElement.style.setProperty('font-weight', captionsBold ? '700' : '400', 'important');
		}
		if (captionsBoldButton) {
			captionsBoldButton.classList.toggle('active', captionsBold);
			captionsBoldButton.setAttribute('aria-pressed', captionsBold ? 'true' : 'false');
		}
		return captionsBold;
	}

	function applyCaptionsDubState(enabled) {
		captionsDubEnabled = Boolean(enabled);
		if (captionsDubButton) {
			captionsDubButton.classList.toggle('active', captionsDubEnabled);
			captionsDubButton.setAttribute('aria-pressed', captionsDubEnabled ? 'true' : 'false');
		}
		chrome.runtime.sendMessage({
			type: 'set-captions-volume',
			gain: captionsDubEnabled ? CAPTIONS_DUCK_GAIN : 1
		}).catch(() => {});
		if (!captionsDubEnabled) {
			stopLiveDubberSpeech();
		}
		return captionsDubEnabled;
	}

	function stopLiveDubberSpeech() {
		captionsDubSessionSeq += 1;
		captionsPendingDub = null;
		captionsDubSpeaking = false;
		const controller = getGlobalSpeechController();
		controller?.stop('live-dubber');
	}

	function computeAdaptiveDubRate() {
		if (!captionsLiveCps) return 1.05;
		// Adapt naturally to speaker tempo (~14 CPS -> 1.0x, slower -> 0.92x, faster -> up to 1.32x).
		const rate = 0.85 + (captionsLiveCps / 14) * 0.18;
		return Math.max(0.9, Math.min(1.32, Number(rate.toFixed(2))));
	}

	async function playLiveDubItem(item) {
		if (!captionsDubEnabled || captionsLastState !== 'active' || !item?.text) {
			captionsDubSpeaking = false;
			return;
		}
		const controller = getGlobalSpeechController();
		if (!controller) {
			captionsDubSpeaking = false;
			return;
		}
		const spokenText = typeof cleanTextForSpeech === 'function'
			? cleanTextForSpeech(item.text)
			: String(item.text).trim();
		if (!spokenText) {
			captionsDubSpeaking = false;
			if (captionsPendingDub) {
				const next = captionsPendingDub;
				captionsPendingDub = null;
				void playLiveDubItem(next);
			}
			return;
		}

		const seq = ++captionsDubSessionSeq;
		captionsDubSpeaking = true;
		try {
			const utterance = await createReadingUtterance(spokenText, item.lang || undefined);
			if (seq !== captionsDubSessionSeq || !captionsDubEnabled || captionsLastState !== 'active') {
				captionsDubSpeaking = false;
				return;
			}
			if (utterance && utterance.engine !== 'lpc') {
				utterance.rate = computeAdaptiveDubRate();
			}
			const finishOne = () => {
				if (seq !== captionsDubSessionSeq) return;
				captionsDubSpeaking = false;
				if (captionsDubEnabled && captionsLastState === 'active' && captionsPendingDub) {
					const next = captionsPendingDub;
					captionsPendingDub = null;
					void playLiveDubItem(next);
				}
			};
			utterance.onend = finishOne;
			utterance.onerror = event => {
				if (event?.error && event.error !== 'canceled' && event.error !== 'interrupted') {
					console.warn(`[Captions][Dubber] Speech error: ${event.error}`);
				}
				finishOne();
			};
			controller.speak('live-dubber', utterance);
		} catch (error) {
			if (seq === captionsDubSessionSeq) {
				captionsDubSpeaking = false;
				console.warn(`[Captions][Dubber] Failed to speak caption: ${error?.message || error}`);
			}
		}
	}

	function speakLiveDubberText(text, lang) {
		if (!captionsDubEnabled || captionsLastState !== 'active') return;
		const clean = String(text || '').replace(/\s+/g, ' ').trim();
		if (!clean) return;
		const item = { text: clean, lang: lang || '' };
		if (captionsDubSpeaking) {
			// Keep only the single latest phrase pending so voice stays tightly synced with live audio.
			captionsPendingDub = item;
			return;
		}
		void playLiveDubItem(item);
	}

	function loadCaptionsSettings() {
		if (captionsSettingsPromise) return captionsSettingsPromise;
		captionsSettingsPromise = (async () => {
			try {
				const [savedSize, savedBold, savedEnabled, savedLang, savedDub] = await Promise.all([
					getStorageData(CAPTIONS_FONT_SIZE_KEY),
					getStorageData(CAPTIONS_BOLD_KEY),
					getStorageData(CAPTIONS_TRANSLATE_ENABLED_KEY),
					getStorageData(CAPTIONS_TRANSLATE_LANG_KEY),
					getStorageData(CAPTIONS_DUB_ENABLED_KEY)
				]);
				const parsedSize = Number(savedSize);
				if (Number.isFinite(parsedSize) && parsedSize >= CAPTIONS_MIN_FONT && parsedSize <= CAPTIONS_MAX_FONT) {
					applyCaptionsFontSize(parsedSize);
				}
				applyCaptionsBold(savedBold === '1');
				if (typeof savedLang === 'string' && CAPTIONS_LANGUAGE_OPTIONS.some(([code]) => code === savedLang)) {
					captionsTargetLang = savedLang;
				} else {
					captionsTargetLang = 'auto';
				}
				captionsTranslateEnabled = savedEnabled === '1';
				applyCaptionsDubState(captionsTranslateEnabled && savedDub === '1');
				await resolveCaptionsLanguagePair(captionsLastRawText);
			} catch (error) {
				console.warn(`[Captions] Failed to load settings: ${error?.message || error}`);
			}
		})();
		return captionsSettingsPromise;
	}

	function getReadyCaptionsTranslator(sourceLang, targetLang) {
		if (typeof getOrCreateTranslateTranslator !== 'function' || typeof normalizeTranslatorApiLanguageCode !== 'function') {
			return null;
		}
		const normSource = normalizeTranslatorApiLanguageCode(sourceLang || 'en');
		const normTarget = normalizeTranslatorApiLanguageCode(targetLang);
		if (normSource === normTarget) return null;

		const pairKey = `${normSource}->${normTarget}`;
		if (typeof translateTranslatorInstanceCache !== 'undefined' && translateTranslatorInstanceCache.has(pairKey)) {
			return translateTranslatorInstanceCache.get(pairKey);
		}
		if (captionsModelLoadPromises.has(pairKey)) {
			return null;
		}
		const retryState = captionsModelRetryState.get(pairKey);
		if (retryState && Date.now() < retryState.retryAt) {
			return null;
		}

		const pairLabel = `${normSource} → ${normTarget}`;
		captionsTranslatorLoadingPair = pairLabel;
		if (captionsTranslateButton) {
			captionsTranslateButton.textContent = '⏳ ' + uiMessage('loadingPair', pairLabel);
		}

		const loadPromise = getOrCreateTranslateTranslator(normSource, normTarget)
			.then(translator => {
				captionsModelRetryState.delete(pairKey);
				if (captionsTranslatorLoadingPair === pairLabel) {
					captionsTranslatorLoadingPair = '';
					syncCaptionsTranslateControls();
				}
				// Translate ONLY the latest live caption once ready (never an old stale one!).
				if (captionsBarElement && captionsLastState === 'active' && captionsTranslateEnabled && captionsLastRawText) {
					void renderCaptionText(captionsLastRawText);
				}
				return translator;
			})
			.catch(error => {
				if (captionsTranslatorLoadingPair === pairLabel) {
					captionsTranslatorLoadingPair = '';
				}
				syncCaptionsTranslateControls();
				const errMsg = error?.message || String(error);
				const now = Date.now();
				const prev = captionsModelRetryState.get(pairKey);
				const shouldNotify = !prev || prev.lastError !== errMsg || now - prev.notifiedAt >= 15000;
				captionsModelRetryState.set(pairKey, {
					retryAt: now + 5000,
					lastError: errMsg,
					notifiedAt: shouldNotify ? now : (prev?.notifiedAt || now)
				});
				if (shouldNotify) {
					trigger_error(uiMessage('translationFailed', errMsg));
				}
				console.warn(`[Captions] Translator init failed (${pairKey}), will retry in 5s: ${errMsg}`);
				return null;
			})
			.finally(() => {
				captionsModelLoadPromises.delete(pairKey);
			});

		captionsModelLoadPromises.set(pairKey, loadPromise);
		return null;
	}

	function removeCaptionsBar() {
		stopLiveDubberSpeech();
		clearTimeout(captionsCueTimer);
		captionsCueTimer = null;
		clearTimeout(captionsClearTimer);
		captionsClearTimer = null;
		captionsCueQueue = [];
		captionsLiveCps = 0;
		captionsLastDurationMs = 0;
		captionsTranslateSeq += 1;
		captionsTranslatorLoadingPair = '';
		captionsModelRetryState.clear();
		captionsLastRawText = '';
		captionsLastState = 'stopped';
		if (captionsBarElement) {
			captionsBarElement.remove();
			captionsBarElement = null;
			captionsTextElement = null;
			captionsBoldButton = null;
			captionsTranslateButton = null;
			captionsSelectElement = null;
			captionsDubButton = null;
		}
	}

	function ensureCaptionsBar() {
		if (captionsBarElement && captionsBarElement.isConnected) return;
		const isGreekUi = /^el(?:[-_]|$)/i.test(uiLanguage || navigator.language || '');

		captionsBarElement = document.createElement('div');
		captionsBarElement.id = 'speakleaf-captions-bar';
		captionsBarElement.className = 'speakleaf-captions-bar';
		captionsBarElement.setAttribute('role', 'status');
		captionsBarElement.setAttribute('aria-live', 'polite');

		const spacer = document.createElement('div');
		spacer.className = 'speakleaf-captions-spacer';
		spacer.setAttribute('aria-hidden', 'true');

		captionsTextElement = document.createElement('div');
		captionsTextElement.className = 'speakleaf-captions-text';
		applyCaptionsFontSize(captionsFontSize);

		const controls = document.createElement('div');
		controls.className = 'speakleaf-captions-controls';
		controls.addEventListener('click', event => event.stopPropagation());
		controls.addEventListener('mousedown', event => event.stopPropagation());

		const decreaseBtn = document.createElement('button');
		decreaseBtn.type = 'button';
		decreaseBtn.className = 'speakleaf-captions-btn';
		decreaseBtn.textContent = '−';
		decreaseBtn.setAttribute('aria-label', isGreekUi ? 'Μείωση μεγέθους γραμμάτων' : 'Decrease text size');
		decreaseBtn.title = isGreekUi ? 'Επιλέξτε μέγεθος (Μείωση)' : 'Text size (Decrease)';
		decreaseBtn.addEventListener('click', () => {
			const next = applyCaptionsFontSize(captionsFontSize - CAPTIONS_FONT_STEP);
			setStorageData(CAPTIONS_FONT_SIZE_KEY, String(next)).catch(error => {
				console.warn(`[Captions] Failed to save font size: ${error?.message || error}`);
			});
		});

		const increaseBtn = document.createElement('button');
		increaseBtn.type = 'button';
		increaseBtn.className = 'speakleaf-captions-btn';
		increaseBtn.textContent = '+';
		increaseBtn.setAttribute('aria-label', isGreekUi ? 'Αύξηση μεγέθους γραμμάτων' : 'Increase text size');
		increaseBtn.title = isGreekUi ? 'Επιλέξτε μέγεθος (Αύξηση)' : 'Text size (Increase)';
		increaseBtn.addEventListener('click', () => {
			const next = applyCaptionsFontSize(captionsFontSize + CAPTIONS_FONT_STEP);
			setStorageData(CAPTIONS_FONT_SIZE_KEY, String(next)).catch(error => {
				console.warn(`[Captions] Failed to save font size: ${error?.message || error}`);
			});
		});

		captionsBoldButton = document.createElement('button');
		captionsBoldButton.type = 'button';
		captionsBoldButton.className = 'speakleaf-captions-btn speakleaf-captions-bold-btn';
		captionsBoldButton.textContent = 'B';
		captionsBoldButton.setAttribute('aria-label', isGreekUi ? 'Έντονα γράμματα' : 'Bold text');
		captionsBoldButton.title = isGreekUi ? 'Έντονα γράμματα' : 'Bold text';
		applyCaptionsBold(captionsBold);
		captionsBoldButton.addEventListener('click', () => {
			const next = applyCaptionsBold(!captionsBold);
			setStorageData(CAPTIONS_BOLD_KEY, next ? '1' : '0').catch(error => {
				console.warn(`[Captions] Failed to save bold setting: ${error?.message || error}`);
			});
		});

		captionsTranslateButton = document.createElement('button');
		captionsTranslateButton.type = 'button';
		captionsTranslateButton.className = 'speakleaf-captions-btn speakleaf-captions-translate-btn';
		captionsTranslateButton.addEventListener('click', async () => {
			captionsTranslateEnabled = !captionsTranslateEnabled;
			captionsModelRetryState.clear();
			if (!captionsTranslateEnabled) {
				captionsTranslatorLoadingPair = '';
				if (captionsDubEnabled) {
					applyCaptionsDubState(false);
					setStorageData(CAPTIONS_DUB_ENABLED_KEY, '0').catch(() => {});
				}
			}
			syncCaptionsTranslateControls();
			setStorageData(CAPTIONS_TRANSLATE_ENABLED_KEY, captionsTranslateEnabled ? '1' : '0').catch(error => {
				console.warn(`[Captions] Failed to save translate toggle: ${error?.message || error}`);
			});
			const pair = await resolveCaptionsLanguagePair(captionsLastRawText);
			if (captionsTranslateEnabled) {
				getReadyCaptionsTranslator(pair.sourceLanguageCode, pair.targetLanguageCode);
			}
			if (captionsLastState === 'active' && captionsLastRawText) {
				void renderCaptionText(captionsLastRawText);
			}
		});

		const pickerWrap = document.createElement('div');
		pickerWrap.className = 'speakleaf-captions-picker-wrap';
		pickerWrap.title = isGreekUi ? 'Επιλογή γλώσσας μετάφρασης' : 'Choose translation language';

		const pickerFace = document.createElement('span');
		pickerFace.className = 'speakleaf-captions-btn speakleaf-captions-picker-face';
		pickerFace.setAttribute('aria-hidden', 'true');
		pickerFace.textContent = '🌍 ▾';

		captionsSelectElement = document.createElement('select');
		captionsSelectElement.id = 'speakleaf-captions-select';
		captionsSelectElement.className = 'speakleaf-captions-select-overlay';
		captionsSelectElement.setAttribute('aria-label', isGreekUi ? 'Επιλογή γλώσσας μετάφρασης' : 'Choose translation language');
		for (const [code, label] of CAPTIONS_LANGUAGE_OPTIONS) {
			const option = document.createElement('option');
			option.value = code;
			option.textContent = code === 'auto' ? (isGreekUi ? 'Αυτόματα' : 'Auto') : label;
			captionsSelectElement.appendChild(option);
		}
		captionsSelectElement.addEventListener('change', async () => {
			captionsTargetLang = captionsSelectElement.value || 'auto';
			captionsTranslateEnabled = true;
			captionsModelRetryState.clear();
			captionsTranslatorLoadingPair = '';
			syncCaptionsTranslateControls();
			Promise.all([
				setStorageData(CAPTIONS_TRANSLATE_LANG_KEY, captionsTargetLang),
				setStorageData(CAPTIONS_TRANSLATE_ENABLED_KEY, '1')
			]).catch(error => {
				console.warn(`[Captions] Failed to save translation language: ${error?.message || error}`);
			});
			const pair = await resolveCaptionsLanguagePair(captionsLastRawText);
			getReadyCaptionsTranslator(pair.sourceLanguageCode, pair.targetLanguageCode);
			if (captionsLastState === 'active' && captionsLastRawText) {
				void renderCaptionText(captionsLastRawText);
			}
		});

		pickerWrap.append(pickerFace, captionsSelectElement);

		captionsDubButton = document.createElement('button');
		captionsDubButton.type = 'button';
		captionsDubButton.className = 'speakleaf-captions-btn speakleaf-captions-dub-btn';
		captionsDubButton.textContent = '🔊';
		captionsDubButton.setAttribute('aria-label', isGreekUi ? 'Ζωντανή μεταγλώττιση' : 'Live dubbing');
		captionsDubButton.title = isGreekUi ? 'Ζωντανή μεταγλώττιση' : 'Live dubbing';
		captionsDubButton.classList.toggle('active', captionsDubEnabled);
		captionsDubButton.setAttribute('aria-pressed', captionsDubEnabled ? 'true' : 'false');
		captionsDubButton.addEventListener('click', () => {
			if (!captionsTranslateEnabled) {
				const msg = isGreekUi
					? 'Ενεργοποιήστε τη μετάφραση για να ξεκινήσει η ζωντανή μεταγλώττιση.'
					: 'Enable translation to start live dubbing.';
				trigger_error(msg);
				return;
			}
			const next = applyCaptionsDubState(!captionsDubEnabled);
			setStorageData(CAPTIONS_DUB_ENABLED_KEY, next ? '1' : '0').catch(error => {
				console.warn(`[Captions] Failed to save live dubbing setting: ${error?.message || error}`);
			});
		});

		const closeBtn = document.createElement('button');
		closeBtn.type = 'button';
		closeBtn.className = 'speakleaf-captions-btn speakleaf-captions-close-btn';
		closeBtn.textContent = '×';
		closeBtn.setAttribute('aria-label', isGreekUi ? 'Κλείσιμο υπότιτλων' : 'Close captions');
		closeBtn.title = isGreekUi ? 'Κλείσιμο υπότιτλων' : 'Close captions';
		closeBtn.addEventListener('click', () => {
			removeCaptionsBar();
			chrome.runtime.sendMessage({ type: 'stop-captions' }).catch(() => {});
		});

		syncCaptionsTranslateControls();
		controls.append(decreaseBtn, increaseBtn, captionsBoldButton, captionsTranslateButton, pickerWrap, captionsDubButton, closeBtn);
		captionsBarElement.append(spacer, captionsTextElement, controls);

		(document.body || document.documentElement).appendChild(captionsBarElement);
	}

	function splitSentenceIntoMovieCues(text) {
		const clean = String(text || '').replace(/\s+/g, ' ').trim();
		if (!clean) return [];
		const maxCueChars = 84;
		if (clean.length <= maxCueChars) return [clean];

		const words = clean.split(' ');
		const cueCount = Math.ceil(clean.length / 78);
		const cues = [];
		let start = 0;

		for (let part = 0; part < cueCount && start < words.length; part++) {
			const remainingParts = cueCount - part;
			const remainingWords = words.slice(start);
			const remainingText = remainingWords.join(' ');
			if (remainingParts === 1 || remainingText.length <= maxCueChars) {
				cues.push(remainingText);
				break;
			}

			const idealLen = Math.min(maxCueChars, Math.round(remainingText.length / remainingParts));
			let len = 0;
			let bestEnd = start + 1;
			let bestScore = Infinity;

			for (let i = start; i < words.length - 1; i++) {
				len += (i > start ? 1 : 0) + words[i].length;
				if (len > maxCueChars && i > start) break;
				const distance = Math.abs(len - idealLen);
				let bonus = 0;
				if (/[.!?;\u037e]$/.test(words[i])) bonus -= 22;
				else if (/[,:]$/.test(words[i])) bonus -= 14;
				const nextWord = (words[i + 1] || '').toLowerCase().replace(/^[^a-z\u0370-\u03ff]+|[^a-z\u0370-\u03ff]+$/g, '');
				if (nextWord && CAPTIONS_CLAUSE_STARTERS.has(nextWord)) bonus -= 10;
				const score = distance + bonus;
				if (score < bestScore) {
					bestScore = score;
					bestEnd = i + 1;
				}
			}

			cues.push(words.slice(start, bestEnd).join(' '));
			start = bestEnd;
		}
		return cues;
	}

	function formatBalancedCaptionLines(text) {
		const clean = String(text || '').replace(/\s+/g, ' ').trim();
		if (!clean) return '';
		const maxLineChars = 42;
		if (clean.length <= maxLineChars) return clean;
		const words = clean.split(' ');
		if (words.length < 2) return clean;

		const target = clean.length / 2;
		let bestIndex = 1;
		let bestScore = Infinity;
		let runningLen = 0;

		for (let i = 0; i < words.length - 1; i++) {
			runningLen += (i > 0 ? 1 : 0) + words[i].length;
			const secondLen = clean.length - runningLen - 1;
			const balanceDiff = Math.abs(runningLen - target);
			const overflowPenalty = Math.max(0, runningLen - maxLineChars) * 6 + Math.max(0, secondLen - maxLineChars) * 6;
			const punctuationBonus = /[,.;:!?\u037e]$/.test(words[i]) ? -12 : 0;
			const nextWord = (words[i + 1] || '').toLowerCase().replace(/^[^a-z\u0370-\u03ff]+|[^a-z\u0370-\u03ff]+$/g, '');
			const conjBonus = nextWord && CAPTIONS_CLAUSE_STARTERS.has(nextWord) ? -8 : 0;
			const score = balanceDiff + overflowPenalty + punctuationBonus + conjBonus;
			if (score < bestScore) {
				bestScore = score;
				bestIndex = i + 1;
			}
		}

		return `${words.slice(0, bestIndex).join(' ')}\n${words.slice(bestIndex).join(' ')}`;
	}

	function computeAdaptiveCueDurationMs(cueText, totalChars, spokenDurationMs, liveCps) {
		const len = Math.max(1, cueText.length);
		if (spokenDurationMs > 0 && totalChars > 0) {
			return Math.max(400, Math.round((len / totalChars) * spokenDurationMs));
		}
		if (liveCps > 0) {
			return Math.max(400, Math.round((len / liveCps) * 1000));
		}
		return Math.max(600, Math.round((len / 14) * 1000));
	}

	function scheduleCaptionClear(cueText, liveCps = 0) {
		clearTimeout(captionsClearTimer);
		captionsClearTimer = null;
		if (!captionsTextElement || captionsLastState !== 'active' || !cueText) return;
		const readingCps = liveCps > 0 ? Math.min(liveCps, 15) : 13;
		const readingMs = Math.round((cueText.length / readingCps) * 1000) + 2500;
		const clearDelayMs = Math.max(4500, Math.min(8000, readingMs));
		captionsClearTimer = setTimeout(() => {
			captionsClearTimer = null;
			if (!captionsTextElement || captionsLastState !== 'active') return;
			if (captionsDubSpeaking) {
				scheduleCaptionClear(cueText, liveCps);
				return;
			}
			captionsLastRawText = '';
			captionsTextElement.textContent = '';
		}, clearDelayMs);
	}

	function pumpCaptionCueQueue(totalChars, spokenDurationMs, liveCps) {
		if (!captionsTextElement || captionsLastState !== 'active' || !captionsCueQueue.length || captionsCueTimer) return;
		const nextItem = captionsCueQueue[0];
		captionsCueTimer = setTimeout(() => {
			captionsCueTimer = null;
			if (!captionsTextElement || captionsLastState !== 'active' || !captionsCueQueue.length) return;
			const item = captionsCueQueue.shift();
			captionsTextElement.textContent = formatBalancedCaptionLines(item.text);
			if (captionsCueQueue.length) {
				pumpCaptionCueQueue(totalChars, spokenDurationMs, liveCps);
			} else {
				scheduleCaptionClear(item.text, liveCps);
			}
		}, nextItem.waitMs);
	}

	function displayMovieSentence(finalText, spokenDurationMs = 0, liveCps = 0) {
		if (!captionsTextElement || captionsLastState !== 'active') return;
		const cues = splitSentenceIntoMovieCues(finalText);
		if (!cues.length) return;
		clearTimeout(captionsCueTimer);
		captionsCueTimer = null;
		clearTimeout(captionsClearTimer);
		captionsClearTimer = null;
		captionsCueQueue = [];

		captionsTextElement.textContent = formatBalancedCaptionLines(cues[0]);
		if (cues.length <= 1) {
			scheduleCaptionClear(cues[0], liveCps);
			return;
		}

		// Pace multi-part cues strictly from the speaker's actual spoken duration & live speed (no hardcoded reading time).
		const totalChars = cues.reduce((sum, item) => sum + item.length, 0);
		let prevHoldMs = computeAdaptiveCueDurationMs(cues[0], totalChars, spokenDurationMs, liveCps);
		for (let i = 1; i < cues.length; i++) {
			captionsCueQueue.push({ text: cues[i], waitMs: prevHoldMs });
			prevHoldMs = computeAdaptiveCueDurationMs(cues[i], totalChars, spokenDurationMs, liveCps);
		}
		pumpCaptionCueQueue(totalChars, spokenDurationMs, liveCps);
	}

	async function renderCaptionText(rawText, spokenDurationMs = captionsLastDurationMs, liveCps = captionsLiveCps) {
		await loadCaptionsSettings();
		if (!captionsBarElement || !captionsTextElement) return;
		const pair = await resolveCaptionsLanguagePair(rawText);
		if (!captionsBarElement || !captionsTextElement) return;

		// Auto-correct SpeechRecognition language if detected spoken text clearly mismatches recognition locale
		// (e.g. Greek recognition running on an English video whose page title was auto-translated).
		const recPrimary = String(captionsLastSourceLang || '').split(/[-_]/)[0].toLowerCase();
		const detectedPrimary = String(pair.sourceLanguageCode || '').split(/[-_]/)[0].toLowerCase();
		if (rawText.length >= 12 && recPrimary && detectedPrimary && recPrimary !== detectedPrimary &&
			Date.now() - captionsLastAutoLangSwitchAt > 10000) {
			const nextLocale = CAPTIONS_SPEECH_LOCALE_MAP[detectedPrimary];
			if (nextLocale && nextLocale !== captionsLastSourceLang) {
				captionsLastAutoLangSwitchAt = Date.now();
				console.log(`[Captions] auto-switch-recognition-lang | from=${captionsLastSourceLang} | to=${nextLocale} | sample="${rawText.slice(0, 40)}"`);
				captionsLastSourceLang = nextLocale;
				chrome.runtime.sendMessage({ type: 'set-captions-source-language', language: nextLocale }).catch(() => {});
			}
		}

		if (!captionsTranslateEnabled || pair.sourceLanguageCode === pair.targetLanguageCode) {
			captionsTranslateSeq += 1;
			displayMovieSentence(rawText, spokenDurationMs, liveCps);
			return;
		}

		// Non-blocking check: if the translator model is not downloaded/loaded in memory yet,
		// keep showing live original captions in real time while downloading in the background!
		const readyTranslator = getReadyCaptionsTranslator(pair.sourceLanguageCode, pair.targetLanguageCode);
		if (!readyTranslator) {
			captionsTranslateSeq += 1;
			displayMovieSentence(rawText, spokenDurationMs, liveCps);
			return;
		}

		const seq = ++captionsTranslateSeq;
		try {
			const translated = String(await readyTranslator.translate(rawText) || '').trim();
			if (seq !== captionsTranslateSeq || !captionsTextElement || captionsLastState !== 'active') return;
			const finalDisplay = translated || rawText;
			displayMovieSentence(finalDisplay, spokenDurationMs, liveCps);
			if (translated) {
				speakLiveDubberText(translated, pair.targetLanguageCode);
			}
		} catch (error) {
			if (seq !== captionsTranslateSeq || !captionsTextElement || captionsLastState !== 'active') return;
			console.warn(`[Captions] Translation failed: ${error?.message || error}`);
			displayMovieSentence(rawText, spokenDurationMs, liveCps);
		}
	}

	function updateCaptionsBar(state, text, isFinal = false, language = '', durationMs = 0, liveCps = 0) {
		if (window !== window.top) return;
		if (state === 'stopped') {
			removeCaptionsBar();
			return;
		}
		const wasStopped = captionsLastState === 'stopped';
		captionsLastState = state;
		if (language) captionsLastSourceLang = language;
		if (durationMs > 0) captionsLastDurationMs = durationMs;
		if (liveCps > 0) captionsLiveCps = liveCps;
		ensureCaptionsBar();
		loadCaptionsSettings().then(async () => {
			if (!captionsBarElement) return;
			if (wasStopped && captionsDubEnabled) {
				applyCaptionsDubState(true);
			}
			const pair = await resolveCaptionsLanguagePair(captionsLastRawText);
			if (captionsTranslateEnabled) {
				getReadyCaptionsTranslator(pair.sourceLanguageCode, pair.targetLanguageCode);
			}
		});
		captionsBarElement.hidden = false;
		captionsBarElement.dataset.state = state;

		if (state === 'idle' || !text) {
			clearTimeout(captionsCueTimer);
			captionsCueTimer = null;
			clearTimeout(captionsClearTimer);
			captionsClearTimer = null;
			captionsCueQueue = [];
			captionsTranslateSeq += 1;
			captionsLastRawText = '';
			captionsTextElement.textContent = '';
			return;
		}

		if (state === 'loading') {
			clearTimeout(captionsCueTimer);
			captionsCueTimer = null;
			clearTimeout(captionsClearTimer);
			captionsClearTimer = null;
			captionsCueQueue = [];
			captionsTranslateSeq += 1;
			captionsLastRawText = '';
			captionsTextElement.textContent = text;
			return;
		}

		captionsLastRawText = text;
		void renderCaptionText(text, captionsLastDurationMs, captionsLiveCps);
	}

	async function restoreActiveCaptionsOnLoad() {
		if (window !== window.top) return;
		try {
			const status = await chrome.runtime.sendMessage({ type: 'captions-status', pageReload: true });
			if (status?.active) {
				console.log(`[Captions] restored-on-load | state=${status.state} | lang=${status.language || ''}`);
				updateCaptionsBar(status.state || 'loading', status.text || uiMessage('captionsLoading'), status.isFinal, status.language);
			}
		} catch (_) {}
	}

	if (window === window.top) {
		if (document.readyState === 'loading') {
			document.addEventListener('DOMContentLoaded', () => { void restoreActiveCaptionsOnLoad(); }, { once: true });
		} else {
			void restoreActiveCaptionsOnLoad();
		}
	}

	chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
		if (message.type === 'SPEAKLEAF_CAPTIONS_LOG') {
			if (window !== window.top) return false;
			if (message.level === 'error') console.error(message.text);
			else if (message.level === 'warn') console.warn(message.text);
			else console.log(message.text);
			return false;
		}
		if (message.type === 'SPEAKLEAF_CAPTIONS_UPDATE') {
			if (window !== window.top) return false;
			updateCaptionsBar(message.state, message.text, message.isFinal, message.language, message.durationMs, message.liveCps);
			sendResponse({ ok: true });
			return false;
		}
		if (message.type === 'SPEAKLEAF_PHONE_DICTATION') {
			if (window !== window.top) return false;
			(async () => {
				if (!await checkUserTrial()) return { success: false, trialExpired: true };
				const targetSelection = storedSelectionInfo?.type === 'remote-iframe' ? storedSelectionInfo : null;
				if (message.action === 'enter') {
					const activeEl = typeof getDeepActiveElement === 'function' ? getDeepActiveElement(document) : document.activeElement;
					if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) {
						const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
						const notCancelled = activeEl.dispatchEvent(new KeyboardEvent('keydown', opts));
						activeEl.dispatchEvent(new KeyboardEvent('keypress', opts));
						activeEl.dispatchEvent(new KeyboardEvent('keyup', opts));
						if (notCancelled) {
							if (activeEl.tagName === 'INPUT' && activeEl.form) {
								activeEl.form.requestSubmit();
								return { success: true };
							}
							const nlResult = await replaceCurrentSelectionFromFloatingToolbar('\n', null, targetSelection, {
								useCapturedSelection: false, preserveExactText: true, expectedText: '',
								allowCaretFocusRecovery: true, verifyInsertion: false, highlightInsertedText: false
							});
							return nlResult.success ? { success: true } : { success: false, reason: 'no-editable-field', error: nlResult.message };
						}
						return { success: true };
					}
					return { success: false, reason: 'no-editable-field', error: 'No editable target available' };
				}
				const result = await replaceCurrentSelectionFromFloatingToolbar(message.text || '', null, targetSelection, {
					useCapturedSelection: false, preserveExactText: true, expectedText: '',
					allowCaretFocusRecovery: true, verifyInsertion: true, highlightInsertedText: false
				});
				if (!result.success) {
					const noTarget = /no editable|no target|no selection/i.test(result.message || '');
					return { success: false, reason: noTarget ? 'no-editable-field' : 'typing-failed', error: result.message };
				}
				return { success: true };
			})().then(sendResponse, error => sendResponse({ success: false, reason: 'typing-failed', error: error.message }));
			return true;
		}
		if (message.type !== 'SPEAKLEAF_CONTEXT_ACTION' || !['spell-check', 'translate', 'listen', 'translated-listen', 'stop-listening'].includes(message.action)) return false;
		contextMenuSelection.then(async selection => {
			const classes = {
				'spell-check': 'odyssey-spell-check-link',
				translate: 'odyssey-translate-link',
				listen: ODYSSEY_LISTEN_LINK_CLASS,
				'translated-listen': ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS
			};
			const className = classes[message.action];
			const link = className && !selectionFloatingToolbarDisabled
				? floatingButton?.querySelector(`.${className}[data-toolbar-owner="${FLOATING_ACTION_OWNER}"]`) : null;
			await executeSelectionAction(message.action, link || null, selection);
			sendResponse({ success: true });
		}).catch(error => sendResponse({ success: false, error: error.message }));
		return true;
	});
	window.addEventListener('skia-translate-progress', event => {
		const status = event.detail?.status;
		const pair = event.detail?.languagePair;
		if (captionsTranslateButton && captionsTranslatorLoadingPair && (!pair || pair === captionsTranslatorLoadingPair)) {
			if (status === 'downloading') {
				const progress = Math.max(0, Math.min(100, Number(event.detail.progress) || 0));
				captionsTranslateButton.textContent = '⏳ ' + uiMessage('downloading', `${pair || captionsTranslatorLoadingPair} ${progress.toFixed(0)}%`);
			} else if (status === 'loading-memory' || status === 'loading') {
				captionsTranslateButton.textContent = '⏳ ' + uiMessage('loadingPair', pair || captionsTranslatorLoadingPair);
			} else if (status === 'connecting') {
				captionsTranslateButton.textContent = '⏳ ' + uiMessage('connecting');
			} else if (status === 'processing') {
				captionsTranslateButton.textContent = '⏳ ' + uiMessage('translating');
			}
		}
		const activeLink = activeTranslateLink || activeTranslatedListenLink;
		if (!activeLink) return;
		if (status === 'downloading') {
			const progress = Math.max(0, Math.min(100, Number(event.detail.progress) || 0));
			activeLink.innerText = '⏳ ' + uiMessage('downloading', `${pair} ${progress.toFixed(0)}%`);
		} else if (status === 'loading-memory' || status === 'loading') {
			activeLink.innerText = pair ? '⏳ ' + uiMessage('loadingPair', pair) : loadingLabel;
		} else if (status === 'connecting') {
			activeLink.innerText = '⏳ ' + uiMessage('connecting');
		} else if (status === 'processing') {
			activeLink.innerText = '⏳ ' + uiMessage('translating');
		}
	});
}
