'use strict';

const DEFAULT_LANGUAGE_STORAGE_KEY = '.skia/language.txt';
const APP_GUMROAD_PRODUCT_IDS = ['d_Dl_OOQ1VBU5kZc3p7p0A=='];
const MSG_MANAGER_TRIAL_DAYS = 14;
const APP_MARKETPLACE_PURCHASE_URL = 'https://andreaspa.gumroad.com/l/spell-check';
const MSG_MANAGER_TRIAL_APP_NAME = 'Spell Machine';
const APP_MARKETPLACE_REVIEW_URL = `https://chromewebstore.google.com/detail/${chrome.runtime.id}?authuser=0`;
const MSG_MANAGER_REVIEW_PROMPT_FIRST_THRESHOLD = 2;
const MSG_MANAGER_REVIEW_PROMPT_SECOND_THRESHOLD = 5;
const MSG_MANAGER_REVIEW_PROMPT_THIRD_THRESHOLD = 10;
const MSG_MANAGER_REVIEW_PROMPT_FOURTH_THRESHOLD = 30;

const ODYSSEY_LISTEN_LINK_CLASS = 'odyssey-listen-link';

let translatedReading = null;

const ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS = 'odyssey-translated-listen-link';

const FLOATING_TRANSLATE_DEFAULT_LABEL = '🌍 Translate';

const FLOATING_TRANSLATE_LABEL_DEBOUNCE_MS = 2000;

let activeTranslatedListenLink = null;

let activeTranslateLink = null;

let translateActionInFlight = false;

let translateLabelDetectTimer = null;

let translateLabelDetectRequestId = 0;

let translateLabelSelectionText = '';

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
		if (!result?.success) throw new Error(result?.message || 'The frame selection could not be cleared.');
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
	const started = performance.now();
	const requestId = action === 'spell-check' ? crypto.randomUUID() : null;
	if (requestId) console.log(`[Spell Check] request=${requestId} | action started | captured=${capturedSelection !== undefined}`);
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
			link.innerText = ['listen', 'translated-listen'].includes(action) ? '⏳ Loading…' : '⏳ Processing…';
			showingInitialProgress = true;
		}
		const selection = capturedSelection === undefined
			? await refreshSelectionForVirtualTextAction(action, { requireElement: false })
			: capturedSelection;
		if (!selection?.text?.trim()) throw new Error('Select text first.');
		const editable = !!(selection.isEditable || selection.remoteIsEditable);
		if (['spell-check', 'translate'].includes(action) && !editable) throw new Error('Select editable text first.');
		const snapshot = { ...selection, range: selection.range?.cloneRange() };
		if (action === 'spell-check') {
			await handleVirtualSpellCheckAction(link, snapshot, requestId, started);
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
			if (link.innerText === '⏳ Processing…' || (link.innerText === '⏳ Loading…' &&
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
				link.innerText = '🔊 Listen';
			}
			hideFloatingButton();
		}
	};
	activeReading = request;
	if (link) {
		link.dataset.readingOwner = FLOATING_ACTION_OWNER;
		link.innerText = '⏳ Loading…';
	}
	try {
		const selection = capturedSelection === undefined
			? await refreshSelectionForVirtualTextAction('listen', { requireElement: false })
			: capturedSelection;
		if (activeReading !== request) return;
		const text = selection?.html ? cleanHtmlForSpeech(selection.html) : cleanTextForSpeech(selection?.text || '');
		if (!text.trim()) {
			request.finish();
			trigger_notice('No text selected to read');
			return;
		}
		const language = getSpeechLanguageFromDetectedLanguage(await detectLanguage(text), navigator.language || 'en-US');
		const utterance = await createReadingUtterance(text, language);
		if (activeReading !== request) return;
		utterance.onstart = () => {
			if (link && activeReading === request) link.innerText = '⏹️ Stop';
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

	const displayLanguage = getLanguageDisplayName(preferredLanguageCode, 'en');
	return {
		code: preferredLanguageCode,
		translateLabel: `Translate in ${displayLanguage}`,
		label: `🔊 Listen in ${displayLanguage}`,
		title: `Translate to ${displayLanguage} and read the selected text aloud`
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
		trigger_notice('No text selected to read');
		return;
	}
	if (!await checkUserTrial()) return;
	const descriptor = await getTranslatedListenButtonDescriptor();
	if (translatedReading !== request) return;
	activeTranslatedListenLink = link;
	if (link) link.innerText = '⏳ Loading…';
	const onStart = () => {
		if (link && activeTranslatedListenLink === link) link.innerText = '⏹️ Stop';
	};
	try {
		const translationResult = await window.translateText(textToTranslate, { targetLanguage: descriptor.code, preventAutoFlip: true });
		if (translatedReading !== request) return;
		if (link && activeTranslatedListenLink === link) link.innerText = '⏳ Loading…';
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
		trigger_error('Translated Listen failed: ' + (error?.message || String(error)));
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
			link.innerText = '🌍 Translate in ' + getLanguageDisplayName(languagePair.targetLanguageCode, 'en');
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
			trigger_notice('No text selected to translate');
			return;
		}
		if (!await checkUserTrial()) return;
		saveSelectionToLocalStorage();
		activeTranslateLink = link;
		if (link) link.innerText = '⏳ Loading…';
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
		trigger_error('Translate failed: ' + (error?.message || String(error)));
	} finally {
		if (link) link.innerText = originalText;
		activeTranslateLink = null;
		translateActionInFlight = false;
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
		translateLink.title = 'Translate to your language';
		translateLink.setAttribute('tabindex', '-1');
		translateLink.style.display = 'none';
		translateLink.style.pointerEvents = 'none';
		floatingButton.appendChild(translateLink);
	}

	if (!floatingButton.querySelector('.odyssey-spell-check-link')) {
		const spellCheckLink = document.createElement('a');
		spellCheckLink.dataset.toolbarOwner = FLOATING_ACTION_OWNER;
		spellCheckLink.href = '#';
		spellCheckLink.className = 'odyssey-spell-check-link';
		spellCheckLink.innerText = '🍃 Spell Check';
		spellCheckLink.title = 'Check spelling in the selected text.';
		spellCheckLink.setAttribute('tabindex', '-1');
		spellCheckLink.style.display = 'none';
		spellCheckLink.style.pointerEvents = 'none';
		floatingButton.appendChild(spellCheckLink);
	}
}

function showSpellActions(hasText, editable, effectiveText) {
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
	const className = link.className;
	const action = className.includes('odyssey-spell-check-link') ? 'spell-check'
		: className.includes(ODYSSEY_LISTEN_LINK_CLASS) ? 'listen'
		: className.includes(ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS) ? 'translated-listen'
		: className.includes('odyssey-translate-link') ? 'translate' : null;
	if (!action) return;
	const stopping = action === 'translated-listen' && getGlobalSpeechController().isActive(action);
	if (action !== 'listen' && !stopping && shouldSkipVirtualAction(link, action, 1200)) {
		if (action === 'spell-check') console.log('[Spell Check] duplicate action skipped | windowMs=1200');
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

if (location.protocol !== 'chrome-extension:') {
	document.addEventListener(`odyssey-selection-changed-${chrome.runtime.id}`, event => {
		if (!document.hasFocus() || document.hidden) return;
		const selection = event.detail?.selectionInfo;
		if (selection?.type === 'remote-iframe') return;
		void updateSelectionContextMenu(selection);
	});


	chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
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
		const activeLink = activeTranslateLink || activeTranslatedListenLink;
		if (!activeLink) return;
		const status = event.detail?.status;
		const pair = event.detail?.languagePair;
		if (status === 'downloading') {
			const progress = Math.max(0, Math.min(100, Number(event.detail.progress) || 0));
			activeLink.innerText = `⏳ Downloading ${pair} ${progress.toFixed(0)}%…`;
		} else if (status === 'loading-memory' || status === 'loading') {
			activeLink.innerText = pair ? `⏳ Loading ${pair}…` : '⏳ Loading…';
		} else if (status === 'connecting') {
			activeLink.innerText = '⏳ Connecting…';
		} else if (status === 'processing') {
			activeLink.innerText = '⏳ Translating…';
		}
	});
}
