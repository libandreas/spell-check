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
	async function extract({ imageData, locale, width, height }) {
		port.onMessage.removeListener(extract);
		const signal = controller.signal;
		try {
			if (!imageData?.startsWith('data:image/png;base64,')) throw new Error('Expected a PNG selection.');
			const { text, words } = await ocrImageDirectViaTesseract(imageData, {
				locale, signal, width, height,
				onProgress: progress => {
					if (!signal.aborted) port.postMessage({ progress });
				}
			});
			signal.throwIfAborted();
			port.postMessage({ text, words });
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
				return worker.recognize(normalizedImageUrl, { rotateAuto: false }, {
					text: true, blocks: true, hocr: false, tsv: false, box: false, unlv: false, osd: false, pdf: false
				});
			}).then(resolve, reject);
		});
		const text = String(result?.data?.text || '').replace(/\r\n?/g, '\n').normalize('NFC').trim();
		const imageWidth = Math.max(1, Number(options.width) || 1);
		const imageHeight = Math.max(1, Number(options.height) || 1);
		const words = [];
		for (const block of result?.data?.blocks || []) {
			for (const paragraph of block.paragraphs || []) {
				for (const line of paragraph.lines || []) {
					const lineWords = (line.words || []).filter(word => String(word.text || '').trim());
					for (const [index, word] of lineWords.entries()) {
						const { x0, y0, x1, y1 } = word.bbox;
						words.push({
							text: String(word.text).normalize('NFC').trim(),
							x: x0 / imageWidth,
							y: y0 / imageHeight,
							width: Math.max(1, x1 - x0) / imageWidth,
							height: Math.max(1, y1 - y0) / imageHeight,
							lineEnd: index === lineWords.length - 1
						});
					}
				}
			}
		}
		return { text, words };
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
