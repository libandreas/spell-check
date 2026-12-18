const SPEECH_SYNTHESIS_KEY = '.skia/speech-synthesis.txt';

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
		throw new Error('Speech synthesis is unavailable in this browser.');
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
					console.warn('[Speech] ' + utterance.lang + ': ' + event.error);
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
