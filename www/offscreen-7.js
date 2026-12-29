'use strict';

let capturing = false;

chrome.runtime.onMessage.addListener((message, sender, respond) => {
	if (message.type !== 'dictation-permission-state' || sender.tab || sender.id !== chrome.runtime.id) return false;
	navigator.permissions.query({ name: 'microphone' }).then(
		permission => respond({ state: permission.state }),
		error => respond({ error: `${error.name}: ${error.message}` })
	);
	return true;
});

let activeDictationPort = null;
chrome.runtime.onConnect.addListener(port => {
	if (port.name !== 'dictate' || port.sender?.id !== chrome.runtime.id || !port.sender.tab) return;
	if (activeDictationPort) {
		port.postMessage({ errorKey: 'speechBusy' });
		return;
	}
	activeDictationPort = port;
	let recognition;
	let stream;
	let stopTimer;
	let endTimer;
	let text = '';
	function finish(result) {
		if (activeDictationPort !== port) return;
		activeDictationPort = null;
		clearTimeout(stopTimer);
		clearTimeout(endTimer);
		stream?.getTracks().forEach(track => track.stop());
		if (recognition) {
			recognition.onend = recognition.onerror = recognition.onstart = null;
			if (!result || result.error || result.errorKey) recognition.abort();
		}
		if (result) port.postMessage(result);
	}
	port.onDisconnect.addListener(() => finish());
	port.onMessage.addListener(async message => {
		if (activeDictationPort !== port) return;
		if (message.type === 'stop') {
			if (!recognition || stopTimer) return;
			stopTimer = setTimeout(() => {
				try {
					recognition.stop();
					endTimer = setTimeout(() => finish({ errorKey: 'speechTimeout' }), 15000);
				} catch (error) {
					finish({ error: error.message });
				}
			}, 800);
			return;
		}
		if (message.type !== 'start' || recognition) return;
		try {
			const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
			if (!Recognition) return finish({ errorKey: 'speechUnavailable' });
			recognition = new Recognition();
			recognition.lang = message.language;
			if (message.nativeLocal) recognition.processLocally = true;
			recognition.continuous = true;
			stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			if (activeDictationPort !== port) {
				stream.getTracks().forEach(track => track.stop());
				return;
			}
			recognition.onstart = () => port.postMessage({ started: true });
			recognition.onresult = event => {
				text = Array.from(event.results).filter(result => result.isFinal)
					.map(result => result[0].transcript).join(' ').trim();
			};
			recognition.onerror = event => {
				if (message.nativeLocal && event.error === 'language-not-supported') {
					finish({ errorKey: 'offlineSpeechUnsupported', errorValue: message.language });
				} else {
					finish({ error: event.error });
				}
			};
			recognition.onend = () => finish(text ? { text } : { errorKey: 'speechEmpty' });
			recognition.start(stream.getAudioTracks()[0]);
		} catch (error) {
			finish({ error: `${error.name}: ${error.message}` });
		}
	});
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
	if (message.type !== 'start-ocr' || ![chrome.runtime.getURL('www/popup.html'), chrome.runtime.getURL('www/popup-el.html')].includes(sender.url)) return;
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
