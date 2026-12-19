'use strict';

let capturing = false;

chrome.runtime.onMessage.addListener((message, sender, respond) => {
	if (message.type !== 'start-ocr' || sender.url !== chrome.runtime.getURL('www/index-7.html')) return;
	if (capturing) {
		respond({ error: 'A capture is already in progress.' });
		return false;
	}
	capturing = true;
	captureFrame().then(async result => {
		if (result.cancelled) return {};
		return chrome.runtime.sendMessage({ type: 'ocr-result', windowId: message.windowId, sourceTabId: message.sourceTabId, ...result });
	}).then(respond, error => {
		console.error(`[Screenshot OCR] capture-failed | message=${error.message}`);
		respond({ error: error.message });
	}).finally(() => { capturing = false; });
	return true;
});

async function captureFrame() {
	let stream;
	let bitmap;
	let timeout;
	try {
		stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
		const capture = new ImageCapture(stream.getVideoTracks()[0]);
		bitmap = await Promise.race([
			capture.grabFrame(),
			new Promise((resolve, reject) => {
				timeout = setTimeout(() => reject(new Error('Timed out waiting for a screenshot.')), 10000);
			})
		]);
		const canvas = document.createElement('canvas');
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		canvas.getContext('2d').drawImage(bitmap, 0, 0);
		return { imageData: canvas.toDataURL('image/png') };
	} catch (error) {
		if (!stream && error.name === 'NotAllowedError') return { cancelled: true };
		return { error: String(error) };
	} finally {
		clearTimeout(timeout);
		bitmap?.close();
		stream?.getTracks().forEach(track => track.stop());
	}
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (message.target === 'offscreen' && message.type === 'CERES_SPELL_CHECK') {
		if (sender.id !== chrome.runtime.id || sender.tab) return false;
		(async () => {
			let previous = performance.now();
			const trace = stage => {
				const now = performance.now();
				void chrome.runtime.sendMessage({
					type: 'CERES_SPELL_CHECK_LOG', target: 'service-worker', level: 'timing', requestId: message.requestId,
					text: `offscreen | ${stage} | stepMs=${(now - previous).toFixed(1)}`
				}).catch(error => console.warn(`[Spell Check] request=${message.requestId} | ${error.message}`));
				previous = now;
			};
			trace('importing spell-check-engine.js');
			const { spellCheckText } = await import('./spell-check-engine.js');
			trace('module ready');
			const html = message.plainText ? '' : marked.parse(message.markdown);
			trace('input prepared');
			const result = await spellCheckText(message.text, html, message.requestId, false, trace);
			trace('engine complete');
			const rendered = document.createElement('div');
			if (!message.plainText) rendered.innerHTML = result.html;
			const response = {
				success: true,
				processingErrors: result.processingErrors,
				requestId: message.requestId,
				text: result.text,
				changed: result.changed,
				markdown: message.plainText ? null : suryadarsan.htmlToMd(result.html),
				highlightText: message.plainText ? result.text : rendered.textContent,
				corrections: result.corrections
			};
			trace('output formatted');
			return response;
		})().then(sendResponse, error => sendResponse({ success: false, requestId: message.requestId, error: error.message }));
		return true;
	}
	return false;
});
