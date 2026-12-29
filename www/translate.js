/** Translate plain text with Chrome's on-device Translator API. */
const TRANSLATOR_API_UNAVAILABLE_ERROR_CODE = 'TRANSLATOR_API_UNAVAILABLE';
let TRANSLATOR_API_UNSUPPORTED_MESSAGE = uiMessage('translatorUnavailable');
uiLanguageEvents.addEventListener('change', () => {
	TRANSLATOR_API_UNSUPPORTED_MESSAGE = uiMessage('translatorUnavailable');
});
const TRANSLATOR_API_SUPPORTED_LANGUAGE_CODES = new Set([
	'ar', 'bg', 'bn', 'cs', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'hi',
	'hr', 'hu', 'id', 'it', 'iw', 'ja', 'kn', 'ko', 'lt', 'mr', 'nl', 'no',
	'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'vi', 'zh', 'zh-Hant'
]);
const translateTranslatorInstanceCache = new Map();
const translateTranslatorCreatePromiseCache = new Map();

function emitTranslateProgress(status, progress = null, details = {}) {
	try {
		window.dispatchEvent(new CustomEvent('skia-translate-progress', {
			detail: { status, progress, ...details }
		}));
	} catch (_) {
		// Ignore UI progress dispatch errors.
	}
}

async function resolveTranslateLanguagePair(inputText, options = {}) {
	const browserLanguage = normalizeLanguageCode(navigator.language || 'en-US') || 'en-US';
	const explicitTargetLanguage = normalizeLanguageCode(options.targetLanguage || '');
	const preventAutoFlip = options.preventAutoFlip === true;
	let preferredLanguageCode = browserLanguage;

	try {
		const preferredLanguage = await getUserPreferredLanguage();
		preferredLanguageCode = normalizeLanguageCode(preferredLanguage?.code || '') || browserLanguage;
	} catch (_) {
		preferredLanguageCode = browserLanguage;
	}

	let sourceLanguageCode = normalizeLanguageCode(options.sourceLanguage || '') || 'en';
	if (!options.sourceLanguage && inputText) {
		try {
			sourceLanguageCode = normalizeLanguageCode(await detectLanguage(inputText)) || 'en';
		} catch (error) {
			if (options.traceReading) console.warn(`[Listen in] detection failed=${error} code=${error?.code ?? ''} fallback=en`);
			sourceLanguageCode = 'en';
		}
	}

	sourceLanguageCode = normalizeTranslatorApiLanguageCode(sourceLanguageCode);
	let targetLanguageCode = normalizeTranslatorApiLanguageCode(explicitTargetLanguage || preferredLanguageCode);
	if (
		!preventAutoFlip &&
		getPrimaryLanguageCode(sourceLanguageCode) &&
		getPrimaryLanguageCode(sourceLanguageCode) === getPrimaryLanguageCode(targetLanguageCode)
	) {
		targetLanguageCode = 'en-US';
	}

	return { sourceLanguageCode, targetLanguageCode };
}

function normalizeTranslateDownloadProgress(loaded, total) {
	const loadedValue = Number(loaded);
	const totalValue = Number(total);
	if (Number.isFinite(loadedValue) && Number.isFinite(totalValue) && totalValue > 0) {
		return Math.max(0, Math.min(100, (loadedValue / totalValue) * 100));
	}
	if (Number.isFinite(loadedValue) && loadedValue >= 0 && loadedValue <= 1) {
		return Math.max(0, Math.min(100, loadedValue * 100));
	}
	return Number.isFinite(loadedValue) ? Math.max(0, Math.min(100, loadedValue)) : 0;
}

function normalizeTranslatorApiLanguageCode(languageCode) {
	const normalizedCode = normalizeLanguageCode(languageCode);
	if (!normalizedCode) return 'en';

	const primaryCode = getPrimaryLanguageCode(normalizedCode);
	if (['zh-hant', 'zh-tw', 'zh-hk', 'zh-mo'].includes(normalizedCode.toLowerCase())) return 'zh-Hant';
	if (primaryCode === 'he' || primaryCode === 'iw') return 'iw';
	if (primaryCode === 'nb' || primaryCode === 'nn') return 'no';
	return TRANSLATOR_API_SUPPORTED_LANGUAGE_CODES.has(primaryCode) ? primaryCode : 'en';
}

function isTranslatorAvailabilityUnavailable(availability) {
	const normalizedAvailability = String(availability || '').trim().toLowerCase();
	return normalizedAvailability === 'unavailable' || normalizedAvailability === 'no';
}

function isTranslatorAvailabilityDownloadable(availability) {
	return ['downloadable', 'downloading', 'after-download'].includes(String(availability || '').trim().toLowerCase());
}

function createTranslatorApiError(message, availability = null) {
	const error = new Error(message);
	error.code = TRANSLATOR_API_UNAVAILABLE_ERROR_CODE;
	error.availability = availability;
	return error;
}

function getTranslatorPairDetails(sourceLanguage, targetLanguage) {
	const source = normalizeTranslatorApiLanguageCode(sourceLanguage) || 'unknown';
	const target = normalizeTranslatorApiLanguageCode(targetLanguage) || 'unknown';
	return {
		sourceLanguage: source,
		targetLanguage: target,
		languagePair: `${source} → ${target}`
	};
}

async function getOrCreateTranslateTranslator(sourceLanguage, targetLanguage) {
	const normalizedSourceLanguage = normalizeTranslatorApiLanguageCode(sourceLanguage);
	const normalizedTargetLanguage = normalizeTranslatorApiLanguageCode(targetLanguage);
	if (normalizedSourceLanguage === normalizedTargetLanguage) return null;
	if (typeof Translator === 'undefined' || typeof Translator.create !== 'function') {
		throw createTranslatorApiError(TRANSLATOR_API_UNSUPPORTED_MESSAGE);
	}

	const pairKey = `${normalizedSourceLanguage}->${normalizedTargetLanguage}`;
	if (translateTranslatorInstanceCache.has(pairKey)) {
		return translateTranslatorInstanceCache.get(pairKey);
	}
	if (translateTranslatorCreatePromiseCache.has(pairKey)) {
		return translateTranslatorCreatePromiseCache.get(pairKey);
	}

	const createPromise = (async () => {
		let shouldMonitorDownload = false;
		if (typeof Translator.availability === 'function') {
			const availability = await Translator.availability({
				sourceLanguage: normalizedSourceLanguage,
				targetLanguage: normalizedTargetLanguage
			});
			if (availability === null || isTranslatorAvailabilityUnavailable(availability)) {
		throw createTranslatorApiError(`${TRANSLATOR_API_UNSUPPORTED_MESSAGE} (${availability})`, availability);
			}
			if (isTranslatorAvailabilityDownloadable(availability)) {
				shouldMonitorDownload = true;
				emitTranslateProgress('downloading', 0, getTranslatorPairDetails(normalizedSourceLanguage, normalizedTargetLanguage));
			}
		}

		const translator = await Translator.create({
			sourceLanguage: normalizedSourceLanguage,
			targetLanguage: normalizedTargetLanguage,
			...(shouldMonitorDownload ? {
				monitor(monitor) {
					monitor.addEventListener('downloadprogress', (event) => {
						emitTranslateProgress(
							'downloading',
							normalizeTranslateDownloadProgress(event?.loaded, event?.total),
							getTranslatorPairDetails(normalizedSourceLanguage, normalizedTargetLanguage)
						);
					});
				}
			} : {})
		});
		if (translator && typeof translator.ready?.then === 'function') {
			await translator.ready;
		}

		translateTranslatorInstanceCache.set(pairKey, translator);
		return translator;
	})();

	translateTranslatorCreatePromiseCache.set(pairKey, createPromise);
	try {
		return await createPromise;
	} finally {
		translateTranslatorCreatePromiseCache.delete(pairKey);
	}
}

async function translateWithOnDeviceApi(inputText, sourceLanguage, targetLanguage) {
	const translatorSourceLanguage = normalizeTranslatorApiLanguageCode(sourceLanguage);
	const translatorTargetLanguage = normalizeTranslatorApiLanguageCode(targetLanguage);
	if (translatorSourceLanguage === translatorTargetLanguage) return inputText.trim();

	const translator = await getOrCreateTranslateTranslator(sourceLanguage, targetLanguage);
	emitTranslateProgress('processing');
	return String(await translator.translate(inputText) || '').trim();
}

async function translateTextOnDevice(inputText, languagePair) {
	emitTranslateProgress('loading', null, getTranslatorPairDetails(languagePair.sourceLanguageCode, languagePair.targetLanguageCode));
	const translatedText = await translateWithOnDeviceApi(
		inputText,
		languagePair.sourceLanguageCode,
		languagePair.targetLanguageCode
	);
		if (!translatedText) throw new Error(uiMessage('translationEmpty'));

	const translatedElement = document.createElement('div');
	translatedElement.textContent = translatedText;
	const translatedHtml = translatedElement.innerHTML.replace(/\r\n|\r|\n/g, '<br>');
	emitTranslateProgress('done');
	return { text: translatedText, html: translatedHtml, model: 'Translate', usage: null };
}

window.translateText = async function translateText(text, options = {}) {
	const inputText = typeof text === 'string' ? text.trim() : '';
	if (!inputText) {
		emitTranslateProgress('done');
		return null;
	}
	if (typeof Translator === 'undefined' || typeof Translator.create !== 'function') {
		emitTranslateProgress('done');
		trigger_notice(TRANSLATOR_API_UNSUPPORTED_MESSAGE);
		return null;
	}

	try {
		const languagePair = await resolveTranslateLanguagePair(inputText, options);
		const result = await translateTextOnDevice(inputText, languagePair);
		return { ...result, targetLanguageCode: languagePair.targetLanguageCode };
	} catch (error) {
		emitTranslateProgress('done');
		trigger_error(error?.message || String(error));
		return null;
	}
};
