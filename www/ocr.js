'use strict';

// Standalone screenshot OCR with local Tesseract resources.
function getOcrLanguagesForLocale(locale) {
	const normalizedLocale = String(locale || 'en-US').replace(/_/g, '-').toLowerCase();
	const primaryLanguage = normalizedLocale.split('-')[0];
	let additionalLanguage = '';
	if (primaryLanguage === 'el') additionalLanguage = 'ell';
	else if (primaryLanguage === 'bg') additionalLanguage = 'bul';
	else if (primaryLanguage === 'es') additionalLanguage = 'spa';
	else if (primaryLanguage === 'fr') additionalLanguage = 'fra';
	else if (primaryLanguage === 'de') additionalLanguage = 'deu';
	else if (primaryLanguage === 'da') additionalLanguage = 'dan';
	else if (primaryLanguage === 'id') additionalLanguage = 'ind';
	else if (primaryLanguage === 'hu') additionalLanguage = 'hun';
	else if (primaryLanguage === 'pt') additionalLanguage = 'por';
	else if (primaryLanguage === 'ro') additionalLanguage = 'ron';
	else if (['he', 'iw', 'yi'].includes(primaryLanguage)) additionalLanguage = 'heb';
	else if (primaryLanguage === 'tr') additionalLanguage = 'tur';
	else if (primaryLanguage === 'ja') additionalLanguage = 'jpn';
	else if (primaryLanguage === 'zh' && !normalizedLocale.includes('hant') && !/-(tw|hk|mo)(-|$)/.test(normalizedLocale)) additionalLanguage = 'chi_sim';
	return additionalLanguage ? `eng+${additionalLanguage}` : 'eng';
}

chrome.runtime.onConnect.addListener(port => {
	if (port.name !== 'selection-ocr' || port.sender?.id !== chrome.runtime.id) return;
	const controller = new AbortController();
	port.onDisconnect.addListener(() => controller.abort());
	async function extract({ imageData, locale }) {
		port.onMessage.removeListener(extract);
		const signal = controller.signal;
		try {
			if (!imageData?.startsWith('data:image/png;base64,')) throw new Error('Expected a PNG selection.');
			const text = await ocrImageDirectViaTesseract(imageData, {
				locale, signal,
				onProgress: progress => {
					if (!signal.aborted) port.postMessage({ progress });
				}
			});
			signal.throwIfAborted();
			if (text) {
				const field = document.createElement('textarea');
				field.value = text;
				document.body.appendChild(field);
				try {
					field.select();
					if (!document.execCommand('copy')) throw new Error('Could not copy the recognised text.');
				} finally {
					field.remove();
				}
			}
			port.postMessage({ copied: Boolean(text), text });
		} catch (error) {
			if (!signal.aborted) port.postMessage({ error: error.message });
		}
	}
	port.onMessage.addListener(extract);
});

async function ocrImageDirectViaTesseract(imageUrl, options = {}) {
	const normalizedImageUrl = String(imageUrl || '').trim();
	const requestId = `ocr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	if (!normalizedImageUrl) throw new Error('No image URL provided');
	if (typeof Tesseract === 'undefined') throw new Error('Tesseract library not loaded');
	const paths = {
		workerPath: chrome.runtime.getURL('www/worker.min.js'),
		corePath: chrome.runtime.getURL('www'),
		langPath: chrome.runtime.getURL('tessdata')
	};
	let stage = 'language-selection';
	let workerStatus = '';
	const blockedResources = [];
	const onSecurityPolicyViolation = event => {
		blockedResources.push(`${event.effectiveDirective}: ${event.blockedURI} (${event.disposition})`);
	};
	document.addEventListener('securitypolicyviolation', onSecurityPolicyViolation);
	let worker;
	let timer;
	try {
		options.onProgress?.(0);
		const locale = options.locale || navigator.languages?.[0] || navigator.language || 'en-US';
		const langs = getOcrLanguagesForLocale(locale);
		stage = 'package-loading';
		const { signal } = options;
		const result = await new Promise((resolve, reject) => {
			signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			timer = setTimeout(() => reject(new Error('Text recognition timed out.')), 120000);
			Tesseract.createWorker(langs, Tesseract.OEM.LSTM_ONLY, {
				logger: message => {
					workerStatus = String(message?.status || '').trim();
					if (message?.status === 'recognizing text' && Number.isFinite(message.progress)) {
						stage = 'recognition';
						options.onProgress?.(Math.max(0, Math.min(100, Math.round(message.progress * 100))));
					}
				},
				workerPath: paths.workerPath,
				corePath: paths.corePath,
				langPath: paths.langPath,
				legacyCore: true,
				workerBlobURL: false,
				errorHandler: reject
			}).then(async instance => {
				if (signal.aborted || !timer) return instance.terminate();
				worker = instance;
				return worker.recognize(normalizedImageUrl, {}, { text: true });
			}).then(resolve, reject);
		});
		return String(result?.data?.text || '').replace(/\r\n?/g, '\n').normalize('NFC').trim();
	} catch (error) {
		if (options.signal.aborted) throw error;
		const details = [
			`OCR failed during ${stage}.`,
			`Original error: ${error == null ? 'Tesseract rejected the operation without an error message.' : String(error)}`
		];
		if (error && typeof error === 'object') {
			for (const key of new Set(['name', 'message', 'stack', 'filename', 'lineno', 'colno', 'type', 'code', 'cause', ...Object.getOwnPropertyNames(error)])) {
				const value = error[key];
				if (value !== undefined && value !== null && value !== '') details.push(`${key}: ${String(value)}`);
			}
		}
		if (workerStatus) details.push(`Last worker status: ${workerStatus}`);
		details.push(`Worker: ${paths.workerPath}`, `Core: ${paths.corePath}`, `Language data: ${paths.langPath}`);
		if (blockedResources.length) details.push(`Security policy blocks: ${blockedResources.join('; ')}`);
		const diagnosticMessage = details.join('\n');
		console.error(`[OCR] requestId=${requestId}\n${diagnosticMessage}`);
		throw new Error(diagnosticMessage, { cause: error });
	} finally {
		clearTimeout(timer);
		timer = null;
		document.removeEventListener('securitypolicyviolation', onSecurityPolicyViolation);
		if (worker) await worker.terminate();
	}
}
