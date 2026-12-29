'use strict';

(() => {
	if (window !== window.top) return;
	const OCR_SPEECH_OWNER = 'ocr-listen';
	const ocrMessage = uiMessage;
	if (location.href.startsWith(chrome.runtime.getURL('www/ocr.html'))) {
		uiLanguageReady.then(() => bindCapture(document, null));
		return;
	}

	let token;
	let dismiss;
	chrome.runtime.onMessage.addListener((message, sender, respond) => {
		if (sender.id !== chrome.runtime.id || sender.tab) return false;
		if (message.type === 'prepare-page-selection') {
			dismiss?.();
			token = crypto.randomUUID();
			respond({ token });
			return false;
		}
		if (message.type !== 'select-page-area') return false;
		if (!token || token !== message.token || document.hidden) {
			respond({ error: 'The page changed. Select the area again.' });
			return false;
		}
		token = null;
		openSelector(message.imageData).then(() => respond({}), error => respond({ error: error.message }));
		return true;
	});

	async function openSelector(imageData) {
		const host = document.createElement('div');
		host.style.cssText = 'position:fixed;inset:0 auto auto 0;width:0;height:0;margin:0;padding:0;border:0';
		const root = host.attachShadow({ mode: 'closed' });
		const style = document.createElement('style');
		style.textContent = `
			#ocr-result-panel[hidden] { display: none; }
			#ocr-result-panel { position: fixed; inset: 0; z-index: 20; display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box; background: rgba(15, 23, 42, 0.82); cursor: default; user-select: text; touch-action: auto; }
			.ocr-result-card { width: min(640px, 100%); max-height: 90vh; display: flex; flex-direction: column; gap: 12px; padding: 20px; box-sizing: border-box; background: #111827; color: #f9fafb; border: 1px solid #374151; border-radius: 14px; font: 16px/1.5 Arial, sans-serif; }
			.ocr-result-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
			#ocr-result-title { margin: 0; font-size: 1.2rem; font-weight: 700; color: #f9fafb; }
			#ocr-result-status { margin: 0; font-size: 0.95rem; color: #d1d5db; overflow-wrap: anywhere; }
			#ocr-result-status[data-state="error"] { color: #fca5a5; }
			#ocr-result-text { width: 100%; min-height: 140px; max-height: 45vh; padding: 12px; box-sizing: border-box; resize: vertical; background: #030712; color: #f9fafb; border: 1px solid #4b5563; border-radius: 8px; font: 16px/1.55 Arial, sans-serif; }
			.ocr-result-actions { display: flex; flex-wrap: wrap; gap: 10px; }
			.ocr-action-btn { min-height: 44px; padding: 10px 16px; border: 1px solid #4b5563; border-radius: 8px; background: #1f2937; color: #f9fafb; font: 16px/1.2 Arial, sans-serif; cursor: pointer; }
			.ocr-action-btn:hover:not(:disabled) { background: #374151; }
			.ocr-action-btn.primary { background: #2563eb; border-color: #3b82f6; color: #ffffff; }
			.ocr-action-btn.primary:hover:not(:disabled) { background: #1d4ed8; }
			.ocr-action-btn:disabled { opacity: 0.65; cursor: wait; }
			.ocr-action-btn:focus-visible, #ocr-result-text:focus-visible { outline: 3px solid #93c5fd; outline-offset: 2px; }
			@media (max-width: 768px) {
				.ocr-result-card { padding: 16px; }
				.ocr-result-actions { flex-direction: column; }
				.ocr-action-btn { width: 100%; }
			}
		`;
		const dialog = document.createElement('dialog');
		dialog.id = 'capture-area';
		dialog.style.cssText = 'position:fixed;inset:0;margin:0;padding:0;border:0;width:100%;height:100%;max-width:none;max-height:none;overflow:hidden;cursor:crosshair;touch-action:none;user-select:none;background:#0f172a';
		const image = new Image();
		image.id = 'screenshot';
		image.draggable = false;
		image.style.cssText = 'display:block;width:100%;height:100%;pointer-events:none;filter:brightness(.75)';
		image.src = imageData;
		await image.decode();
		// Clip any scrollbar captured in the bitmap without stretching the page content.
		image.style.width = Math.round(image.naturalWidth / devicePixelRatio) === innerWidth ? '100vw' : '100%';
		image.style.height = Math.round(image.naturalHeight / devicePixelRatio) === innerHeight ? '100vh' : '100%';
		const box = document.createElement('div');
		box.id = 'selection';
		box.hidden = true;
		box.style.cssText = 'position:absolute;box-sizing:border-box;border:2px solid #3b82f6;background:rgba(59,130,246,.14);pointer-events:none';
		const status = document.createElement('div');
		status.id = 'copy-result';
		status.setAttribute('role', 'status');
		status.style.cssText = 'position:absolute;left:12px;top:12px;padding:6px 10px;background:#0f172a;color:white;font:16px Arial,sans-serif;max-width:90vw;max-height:80vh;overflow:auto;overflow-wrap:anywhere;pointer-events:none';
		status.textContent = ocrMessage('ocrStatusReady');

		const resultPanel = document.createElement('div');
		resultPanel.id = 'ocr-result-panel';
		resultPanel.hidden = true;
		resultPanel.setAttribute('role', 'dialog');
		resultPanel.setAttribute('aria-modal', 'true');
		resultPanel.setAttribute('aria-labelledby', 'ocr-result-title');
		const card = document.createElement('div');
		card.className = 'ocr-result-card';
		const header = document.createElement('div');
		header.className = 'ocr-result-header';
		const title = document.createElement('h2');
		title.id = 'ocr-result-title';
		const closeButton = document.createElement('button');
		closeButton.id = 'ocr-close-btn';
		closeButton.className = 'ocr-action-btn';
		closeButton.type = 'button';
		header.append(title, closeButton);
		const textArea = document.createElement('textarea');
		textArea.id = 'ocr-result-text';
		textArea.readOnly = true;
		const resultStatus = document.createElement('p');
		resultStatus.id = 'ocr-result-status';
		resultStatus.setAttribute('role', 'status');
		resultStatus.setAttribute('aria-live', 'polite');
		const actions = document.createElement('div');
		actions.className = 'ocr-result-actions';
		const listenButton = document.createElement('button');
		listenButton.id = 'ocr-listen-btn';
		listenButton.className = 'ocr-action-btn primary';
		listenButton.type = 'button';
		const translateButton = document.createElement('button');
		translateButton.id = 'ocr-translate-btn';
		translateButton.className = 'ocr-action-btn';
		translateButton.type = 'button';
		const copyButton = document.createElement('button');
		copyButton.id = 'ocr-copy-btn';
		copyButton.className = 'ocr-action-btn';
		copyButton.type = 'button';
		const retryButton = document.createElement('button');
		retryButton.id = 'ocr-retry-btn';
		retryButton.className = 'ocr-action-btn';
		retryButton.type = 'button';
		actions.append(listenButton, translateButton, copyButton, retryButton);
		card.append(header, textArea, resultStatus, actions);
		resultPanel.append(card);

		dialog.append(image, box, status, resultPanel);
		root.append(style, dialog);
		document.documentElement.append(host);
		try {
			dialog.showModal();
			dismiss = bindCapture(root, host);
		} catch (error) {
			host.remove();
			throw error;
		}
	}

	function bindCapture(root, host) {
		const inline = Boolean(host);
		const screenshot = root.getElementById('screenshot');
		const captureArea = root.getElementById('capture-area');
		const selectionBox = root.getElementById('selection');
		const copyResult = root.getElementById('copy-result');
		const resultPanel = root.getElementById('ocr-result-panel');
		const resultTitle = root.getElementById('ocr-result-title');
		const resultText = root.getElementById('ocr-result-text');
		const resultStatus = root.getElementById('ocr-result-status');
		const listenButton = root.getElementById('ocr-listen-btn');
		const translateButton = root.getElementById('ocr-translate-btn');
		const copyButton = root.getElementById('ocr-copy-btn');
		const retryButton = root.getElementById('ocr-retry-btn');
		const closeButton = root.getElementById('ocr-close-btn');

		let closed = false;
		let port;
		let sourceTabId;
		let originalText = '';
		let translatedText = '';
		let showingTranslated = false;
		let activeReading = null;
		let translating = false;
		let panelSession = 0;
		function renderCaptureLanguage() {
			if (!inline) document.title = ocrMessage('ocrResultTitle');
			screenshot.alt = ocrMessage('screenshot');
			resultPanel.lang = uiLanguage;
			resultTitle.textContent = ocrMessage('ocrResultTitle');
			resultText.setAttribute('aria-label', ocrMessage('ocrResultTitle'));
			listenButton.textContent = activeReading ? '⏹️ ' + ocrMessage('ocrStop') : '🔊 ' + ocrMessage('ocrListen');
			updateTranslateButton();
			copyButton.textContent = '📋 ' + ocrMessage('ocrCopy');
			retryButton.textContent = '↺ ' + ocrMessage('ocrRetry');
			closeButton.textContent = '✕ ' + ocrMessage('ocrClose');
		}
		renderCaptureLanguage();
		uiLanguageEvents.addEventListener('change', renderCaptureLanguage);
		const initialX = window.scrollX;
		const initialY = window.scrollY;
		function keepScrollPosition() {
			if (window.scrollX !== initialX || window.scrollY !== initialY) {
				window.scrollTo({ left: initialX, top: initialY, behavior: 'instant' });
			}
		}

		function setResultStatus(text, isError = false) {
			resultStatus.textContent = text;
			resultStatus.dataset.state = isError ? 'error' : '';
		}

		function stopReading() {
			const reading = activeReading;
			activeReading = null;
			listenButton.textContent = '🔊 ' + ocrMessage('ocrListen');
			if (reading) {
				getGlobalSpeechController()?.stop(OCR_SPEECH_OWNER);
			}
		}

		function updateTranslateButton() {
			if (translating) return;
			translateButton.textContent = showingTranslated
				? '↩️ ' + ocrMessage('ocrOriginal')
				: '🌐 ' + ocrMessage('ocrTranslate');
		}

		function showResultPanel(text) {
			panelSession++;
			stopReading();
			originalText = text;
			translatedText = '';
			showingTranslated = false;
			translating = false;
			translateButton.disabled = false;
			updateTranslateButton();
			resultText.value = text;
			setResultStatus(ocrMessage('ocrCopied'));
			copyResult.hidden = true;
			resultPanel.hidden = false;
			if (inline) captureArea.style.cursor = 'default';
			listenButton.focus();
		}

		function hideResultPanel() {
			panelSession++;
			stopReading();
			resultPanel.hidden = true;
			originalText = '';
			translatedText = '';
			showingTranslated = false;
			translating = false;
			translateButton.disabled = false;
			updateTranslateButton();
			extracting = false;
			resetSelection();
			if (inline) captureArea.style.cursor = 'crosshair';
			showStatus(ocrMessage('ocrStatusReady'));
		}

		async function closeSelector(event) {
			if (closed) return;
			closed = true;
			uiLanguageEvents.removeEventListener('change', renderCaptureLanguage);
			stopReading();
			port?.disconnect();
			window.removeEventListener('pagehide', closeSelector);
			if (inline) {
				dismiss = null;
				window.removeEventListener('scroll', keepScrollPosition);
				captureArea.close();
				host.remove();
				if (event?.type !== 'pagehide') keepScrollPosition();
			} else if (event?.type !== 'pagehide') {
				try {
					const current = await chrome.tabs.getCurrent();
					if (current?.active && sourceTabId !== undefined) {
						const tabs = await chrome.tabs.query({ windowId: current.windowId });
						if (tabs.some(tab => tab.id === sourceTabId)) {
							await chrome.tabs.update(sourceTabId, { active: true });
						}
					}
				} catch (error) {
					console.error(`[Screenshot OCR] return to tab ${sourceTabId} failed | ${error.message}`);
				} finally {
					window.close();
				}
			}
		}

		function showStatus(text) {
			copyResult.style.left = '12px';
			copyResult.style.top = '12px';
			copyResult.textContent = text;
			copyResult.hidden = false;
		}

		listenButton.addEventListener('click', async () => {
			if (activeReading) {
				stopReading();
				return;
			}
			const spokenText = cleanTextForSpeech(resultText.value);
			if (!spokenText) {
				setResultStatus(ocrMessage('ocrNoText'), true);
				return;
			}
			const session = panelSession;
			const request = {};
			activeReading = request;
			listenButton.textContent = '⏳ ' + ocrMessage('ocrLoading');
			setResultStatus('');
			try {
				const allowed = await checkUserTrial(trial => {
					if (trial.expired && session === panelSession) {
						setResultStatus('The free trial period has ended.', true);
					}
				});
				if (!allowed) {
					if (activeReading === request) stopReading();
					return;
				}
				if (closed || session !== panelSession || activeReading !== request) return;
				const detected = await detectLanguage(spokenText);
				const language = getSpeechLanguageFromDetectedLanguage(detected, navigator.language || 'en-US');
				const utterance = await createReadingUtterance(spokenText, language);
				if (closed || session !== panelSession || activeReading !== request) return;
				const controller = getSkiaSpeechController();
				utterance.onstart = () => {
					if (activeReading === request) listenButton.textContent = '⏹️ ' + ocrMessage('ocrStop');
				};
				utterance.onend = () => {
					if (activeReading !== request) return;
					activeReading = null;
					listenButton.textContent = '🔊 ' + ocrMessage('ocrListen');
				};
				utterance.onerror = event => {
					if (activeReading !== request) return;
					activeReading = null;
					listenButton.textContent = '🔊 ' + ocrMessage('ocrListen');
					if (event.error !== 'canceled' && event.error !== 'interrupted') {
						console.error(`[Screenshot OCR] speech-failed | error=${event.error}`);
						setResultStatus(String(event.error), true);
					}
				};
				controller.speak(OCR_SPEECH_OWNER, utterance);
			} catch (error) {
				if (activeReading === request) stopReading();
				console.error(`[Screenshot OCR] speech-failed | message=${error.message}`);
				setResultStatus(error.message, true);
			}
		});

		translateButton.addEventListener('click', async () => {
			if (translating) return;
			stopReading();
			if (showingTranslated) {
				showingTranslated = false;
				resultText.value = originalText;
				updateTranslateButton();
				setResultStatus(ocrMessage('ocrOriginalShown'));
				return;
			}
			if (translatedText) {
				showingTranslated = true;
				resultText.value = translatedText;
				updateTranslateButton();
				setResultStatus(ocrMessage('ocrTranslated'));
				return;
			}
			if (!originalText.trim()) {
				setResultStatus(ocrMessage('ocrNoText'), true);
				return;
			}
			const session = panelSession;
			translating = true;
			translateButton.disabled = true;
			translateButton.textContent = '⏳ ' + ocrMessage('ocrTranslating');
			setResultStatus('');
			const onProgress = event => {
				if (!translating || session !== panelSession) return;
				const status = event.detail?.status;
				const pair = event.detail?.languagePair;
				if (status === 'downloading') {
					const progress = Math.max(0, Math.min(100, Number(event.detail.progress) || 0));
					translateButton.textContent = `⏳ ${pair} ${progress.toFixed(0)}%`;
				} else if (status === 'loading' || status === 'processing') {
					translateButton.textContent = '⏳ ' + ocrMessage('ocrTranslating');
				}
			};
			window.addEventListener('skia-translate-progress', onProgress);
			try {
				const allowed = await checkUserTrial(trial => {
					if (trial.expired && session === panelSession) {
						setResultStatus('The free trial period has ended.', true);
					}
				});
				if (!allowed) return;
				if (closed || resultPanel.hidden || session !== panelSession) return;
				if (typeof Translator === 'undefined' || typeof Translator.create !== 'function') {
					throw new Error(TRANSLATOR_API_UNSUPPORTED_MESSAGE);
				}
				const languagePair = await resolveTranslateLanguagePair(originalText);
				if (closed || resultPanel.hidden || session !== panelSession) return;
				const translation = await translateTextOnDevice(originalText, languagePair);
				if (closed || resultPanel.hidden || session !== panelSession) return;
				translatedText = translation.text;
				showingTranslated = true;
				resultText.value = translatedText;
				setResultStatus(ocrMessage('ocrTranslated'));
			} catch (error) {
				if (session !== panelSession) return;
				console.error(`[Screenshot OCR] translate-failed | message=${error.message}`);
				setResultStatus(error.message, true);
			} finally {
				window.removeEventListener('skia-translate-progress', onProgress);
				if (session === panelSession) {
					translating = false;
					translateButton.disabled = false;
					updateTranslateButton();
				}
			}
		});

		copyButton.addEventListener('click', async () => {
			try {
			if (!navigator.clipboard?.writeText) throw new Error(ocrMessage('clipboardUnavailable'));
				await navigator.clipboard.writeText(resultText.value);
				setResultStatus('✔️ ' + ocrMessage('ocrCopied'));
			} catch (error) {
				console.error(`[Screenshot OCR] copy-failed | message=${error.message}`);
				setResultStatus(error.message, true);
			}
		});

		retryButton.addEventListener('click', hideResultPanel);
		closeButton.addEventListener('click', () => closeSelector());

		window.addEventListener('pagehide', closeSelector);
		if (inline) {
			window.addEventListener('scroll', keepScrollPosition, { passive: true });
			captureArea.addEventListener('cancel', closeSelector);
			for (const type of ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointermove', 'pointerup']) {
				captureArea.addEventListener(type, event => event.stopPropagation());
			}
			captureArea.addEventListener('wheel', event => {
				if (!event.composedPath().includes(resultPanel)) event.preventDefault();
			}, { passive: false });
			captureArea.addEventListener('keydown', event => {
				event.stopPropagation();
				if (event.key === 'Escape') {
					event.preventDefault();
					closeSelector();
					return;
				}
				if (resultPanel.hidden) event.preventDefault();
			});
		} else {
			document.addEventListener('keydown', event => {
				if (event.key === 'Escape') closeSelector();
			});
		}

		let pointerId = null;
		let start = null;
		let selection = null;
		let extracting = false;

		function resetSelection() {
			if (pointerId !== null && captureArea.hasPointerCapture(pointerId)) captureArea.releasePointerCapture(pointerId);
			pointerId = null;
			selection = null;
			selectionBox.hidden = true;
		}

		function fitImage() {
			if (!screenshot.naturalWidth) return;
			const bounds = document.querySelector('main').getBoundingClientRect();
			const scale = Math.min(1, bounds.width / screenshot.naturalWidth, bounds.height / screenshot.naturalHeight);
			captureArea.style.width = `${screenshot.naturalWidth * scale}px`;
			captureArea.style.height = `${screenshot.naturalHeight * scale}px`;
			resetSelection();
		}

		if (!inline) new ResizeObserver(fitImage).observe(document.querySelector('main'));

		captureArea.addEventListener('pointerdown', event => {
			if (!event.isTrusted || event.button !== 0 || pointerId !== null || extracting || !resultPanel.hidden || event.composedPath().includes(resultPanel)) return;
			event.preventDefault();
			resetSelection();
			copyResult.hidden = true;
			const bounds = captureArea.getBoundingClientRect();
			start = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
			pointerId = event.pointerId;
			captureArea.setPointerCapture(pointerId);
		});

		function updateSelection(event) {
			const bounds = captureArea.getBoundingClientRect();
			const x = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
			const y = Math.max(0, Math.min(bounds.height, event.clientY - bounds.top));
			selection = { left: Math.min(start.x, x), top: Math.min(start.y, y), width: Math.abs(x - start.x), height: Math.abs(y - start.y) };
			selectionBox.style.left = `${selection.left}px`;
			selectionBox.style.top = `${selection.top}px`;
			selectionBox.style.width = `${selection.width}px`;
			selectionBox.style.height = `${selection.height}px`;
			selectionBox.hidden = false;
		}

		captureArea.addEventListener('pointermove', event => {
			if (event.pointerId === pointerId) updateSelection(event);
		});
		captureArea.addEventListener('pointercancel', resetSelection);
		captureArea.addEventListener('pointerup', async event => {
			if (!event.isTrusted || event.pointerId !== pointerId) return;
			updateSelection(event);
			captureArea.releasePointerCapture(pointerId);
			pointerId = null;
			if (selection.width < 5 || selection.height < 5) {
				resetSelection();
				return;
			}
			extracting = true;
			try {
				const bounds = screenshot.getBoundingClientRect();
				const scaleX = screenshot.naturalWidth / bounds.width;
				const scaleY = screenshot.naturalHeight / bounds.height;
				const left = Math.floor(selection.left * scaleX);
				const top = Math.floor(selection.top * scaleY);
				const right = Math.min(screenshot.naturalWidth, Math.ceil((selection.left + selection.width) * scaleX));
				const bottom = Math.min(screenshot.naturalHeight, Math.ceil((selection.top + selection.height) * scaleY));
				const canvas = document.createElement('canvas');
				canvas.width = right - left;
				canvas.height = bottom - top;
				canvas.getContext('2d').drawImage(screenshot, left, top, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
				if (!inline) removeError();
				copyResult.textContent = `${ocrMessage('ocrExtracting')} 0%`;
				copyResult.style.left = `${Math.max(0, Math.min(selection.left, bounds.width - 260))}px`;
				copyResult.style.top = `${Math.min(selection.top + selection.height + 4, bounds.height - 38)}px`;
				copyResult.hidden = false;
				const language = String(await getStorageData('.skia/language.txt') || '').trim();
				const locale = language && language !== 'auto' ? language : navigator.language;
				const ready = await chrome.runtime.sendMessage({ type: 'prepare-ocr' });
				if (ready.error) throw new Error(ready.error);
				if (closed) return;
				const result = await new Promise((resolve, reject) => {
					port = chrome.runtime.connect({ name: 'selection-ocr' });
				port.onDisconnect.addListener(() => reject(new Error(chrome.runtime.lastError?.message || ocrMessage('ocrDisconnected'))));
					port.onMessage.addListener(message => {
						if (message.error) reject(new Error(message.error));
						else if (message.progress !== undefined) copyResult.textContent = `${ocrMessage('ocrExtracting')} ${message.progress}%`;
						else resolve(message);
					});
					port.postMessage({ imageData: canvas.toDataURL('image/png'), locale });
				});
				if (closed) return;
				if (!result.copied || !result.text) {
					copyResult.hidden = true;
					if (!inline) removeError();
					showStatus(ocrMessage('ocrNoText'));
					extracting = false;
					resetSelection();
					return;
				}
				if (!inline) removeError();
				showResultPanel(result.text);
			} catch (error) {
				if (closed) return;
				console.error(`[Screenshot OCR] extraction-failed | message=${error.message}`);
				copyResult.hidden = true;
				if (!inline) removeError();
				showStatus(error.message);
				extracting = false;
				resetSelection();
			} finally {
				port?.disconnect();
				port = null;
			}
		});

		async function loadDesktopCapture() {
			try {
				const captureKey = new URLSearchParams(location.search).get('capture');
		if (!captureKey?.startsWith('ocr-capture-')) throw new Error(ocrMessage('captureMissing'));
				const stored = await chrome.storage.session.get(captureKey);
				await chrome.storage.session.remove(captureKey);
		if (!stored[captureKey]) throw new Error(ocrMessage('captureMissing'));
				sourceTabId = stored[captureKey].sourceTabId;
				const browserWindow = await chrome.windows.getCurrent();
		if (stored[captureKey].windowId !== browserWindow.id) throw new Error(ocrMessage('originalWindow'));
				screenshot.src = stored[captureKey].imageData;
				await screenshot.decode();
				captureArea.hidden = false;
				trigger_notice(ocrMessage('ocrStatusReady'));
				fitImage();
			} catch (error) {
				console.error(`[Screenshot OCR] image-load-failed | message=${error.message}`);
				trigger_error(error.message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
			}
		}
		if (!inline) void loadDesktopCapture();
		return closeSelector;
	}
})();
