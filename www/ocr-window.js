'use strict';

(() => {
	if (window !== window.top) return;
	const ocrMessage = uiMessage;
	let activePageOverlay = null;

	function removePageOverlay() {
		if (!activePageOverlay) return;
		const { element, cleanup } = activePageOverlay;
		activePageOverlay = null;
		cleanup?.();
		element.remove();
	}

	function layoutOcrWords(overlay, width, height, words) {
		const measuring = document.createElement('canvas').getContext('2d');
		const spans = overlay.querySelectorAll('span');
		for (const [index, span] of spans.entries()) {
			const word = words[index];
			if (!word) continue;
			const fontSize = Math.max(1, word.height * height);
			span.style.left = `${word.x * 100}%`;
			span.style.top = `${word.y * 100}%`;
			span.style.fontSize = `${fontSize}px`;
			measuring.font = `${fontSize}px sans-serif`;
			const natural = measuring.measureText(word.text).width;
			span.style.width = `${natural}px`;
			span.style.height = `${fontSize}px`;
			span.style.transform = `scaleX(${(word.width * width) / Math.max(1, natural)})`;
		}
	}

	function createOcrOverlay(container, rect, words) {
		const overlay = document.createElement('div');
		overlay.className = 'speakleaf-ocr-overlay';
		overlay.style.left = `${rect.left}px`;
		overlay.style.top = `${rect.top}px`;
		overlay.style.width = `${rect.width}px`;
		overlay.style.height = `${rect.height}px`;
		for (const word of words) {
			const span = document.createElement('span');
			span.textContent = word.text;
			overlay.append(span, document.createTextNode(word.lineEnd ? '\n' : ' '));
		}
		container.append(overlay);
		layoutOcrWords(overlay, rect.width, rect.height, words);
		return overlay;
	}

	function selectOverlayText(overlay) {
		const range = document.createRange();
		range.selectNodeContents(overlay);
		const selection = window.getSelection();
		selection.removeAllRanges();
		selection.addRange(range);
	}

	function showPageOcrOverlay(rect, words) {
		removePageOverlay();
		const overlay = createOcrOverlay(document.body, rect, words);
		const onPointerDown = event => {
			if (overlay.contains(event.target)) return;
			if (event.target.closest?.('#odyssey-selection-floating-button')) return;
			removePageOverlay();
		};
		const onKeyDown = event => {
			if (event.key !== 'Escape') return;
			window.getSelection()?.removeAllRanges();
			removePageOverlay();
		};
		document.addEventListener('pointerdown', onPointerDown, true);
		document.addEventListener('keydown', onKeyDown, true);
		activePageOverlay = {
			element: overlay,
			cleanup() {
				document.removeEventListener('pointerdown', onPointerDown, true);
				document.removeEventListener('keydown', onKeyDown, true);
			}
		};
		selectOverlayText(overlay);
	}

	if (location.href.startsWith(chrome.runtime.getURL('www/ocr.html'))) {
		uiLanguageReady.then(() => bindCapture(document, null));
		return;
	}

	let token;
	let dismiss;
	chrome.runtime.onMessage.addListener((message, sender, respond) => {
		if (sender.id !== chrome.runtime.id || sender.tab) return false;
		if (message.type === 'prepare-page-selection') {
			removePageOverlay();
			dismiss?.();
			token = crypto.randomUUID();
			respond({ token });
			return false;
		}
		if (message.type !== 'select-page-area') return false;
		if (!token || token !== message.token || document.hidden) {
			respond({ error: ocrMessage('ocrPageChanged') });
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
		dialog.append(image, box, status);
		root.append(dialog);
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

		let closed = false;
		let port;
		let sourceTabId;
		let desktopOverlay = null;
		const initialX = window.scrollX;
		const initialY = window.scrollY;

		function renderCaptureLanguage() {
			if (!inline) document.title = ocrMessage('ocrResultTitle');
			screenshot.alt = ocrMessage('screenshot');
		}
		renderCaptureLanguage();
		uiLanguageEvents.addEventListener('change', renderCaptureLanguage);

		function keepScrollPosition() {
			if (window.scrollX !== initialX || window.scrollY !== initialY) {
				window.scrollTo({ left: initialX, top: initialY, behavior: 'instant' });
			}
		}

		function removeDesktopOverlay() {
			if (!desktopOverlay) return;
			desktopOverlay.element.remove();
			desktopOverlay = null;
			window.getSelection()?.removeAllRanges();
		}

		function positionDesktopOverlay() {
			if (!desktopOverlay) return;
			const bounds = screenshot.getBoundingClientRect();
			if (!bounds.width || !bounds.height) return;
			const { element, normalized, words } = desktopOverlay;
			const width = normalized.width * bounds.width;
			const height = normalized.height * bounds.height;
			element.style.left = `${normalized.left * bounds.width}px`;
			element.style.top = `${normalized.top * bounds.height}px`;
			element.style.width = `${width}px`;
			element.style.height = `${height}px`;
			layoutOcrWords(element, width, height, words);
		}

		async function closeSelector(event) {
			if (closed) return;
			closed = true;
			uiLanguageEvents.removeEventListener('change', renderCaptureLanguage);
			removeDesktopOverlay();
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

		window.addEventListener('pagehide', closeSelector);
		if (inline) {
			window.addEventListener('scroll', keepScrollPosition, { passive: true });
			captureArea.addEventListener('cancel', closeSelector);
			for (const type of ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointermove', 'pointerup']) {
				captureArea.addEventListener(type, event => event.stopPropagation());
			}
			captureArea.addEventListener('wheel', event => event.preventDefault(), { passive: false });
			captureArea.addEventListener('keydown', event => {
				event.stopPropagation();
				if (event.key === 'Escape') closeSelector();
				event.preventDefault();
			});
		} else {
			document.addEventListener('keydown', event => {
				if (event.key !== 'Escape') return;
				if (desktopOverlay) {
					removeDesktopOverlay();
					showStatus(ocrMessage('ocrStatusReady'));
				} else {
					closeSelector();
				}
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
			positionDesktopOverlay();
		}

		if (!inline) new ResizeObserver(fitImage).observe(document.querySelector('main'));

		captureArea.addEventListener('pointerdown', event => {
			if (!event.isTrusted || event.button !== 0 || pointerId !== null || extracting) return;
			if (!inline && event.target.closest?.('.speakleaf-ocr-overlay')) return;
			event.preventDefault();
			if (!inline) removeDesktopOverlay();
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
					port.postMessage({ imageData: canvas.toDataURL('image/png'), locale, width: canvas.width, height: canvas.height });
				});
				if (closed) return;
				if (!result.words?.length) {
					copyResult.hidden = true;
					if (!inline) removeError();
					showStatus(ocrMessage('ocrNoText'));
					extracting = false;
					resetSelection();
					return;
				}
				if (inline) {
					const offsetParent = getComputedStyle(document.body).position === 'static' ? null : document.body.getBoundingClientRect();
					const pageRect = {
						left: selection.left + (offsetParent ? -offsetParent.left : initialX),
						top: selection.top + (offsetParent ? -offsetParent.top : initialY),
						width: selection.width,
						height: selection.height
					};
					await closeSelector();
					showPageOcrOverlay(pageRect, result.words);
				} else {
					removeError();
					copyResult.hidden = true;
					const boxRect = { ...selection };
					const normalized = {
						left: boxRect.left / bounds.width,
						top: boxRect.top / bounds.height,
						width: boxRect.width / bounds.width,
						height: boxRect.height / bounds.height
					};
					resetSelection();
					extracting = false;
					const element = createOcrOverlay(captureArea, boxRect, result.words);
					desktopOverlay = { element, normalized, words: result.words };
					selectOverlayText(element);
				}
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
