const FLOATING_ACTION_OWNER = chrome.runtime.id;
const OWN_FLOATING_ACTIONS = `a[data-toolbar-owner="${FLOATING_ACTION_OWNER}"]`;


// The selection toolbar is disabled in Google Drive applications.
function isSelectionToolbarBlocked(pageUrl = window.location.href) {
	return [pageUrl, ...window.location.ancestorOrigins].some(value => {
		const url = new URL(value, window.location.href);
		return /^(?:drive|docs|sheets|slides|forms|drawings)\.google\.com$/.test(url.hostname);
	});
}

const SELECTION_FLOATING_TOOLBAR_DISABLED_KEY = '.skia/selection-floating-toolbar-disabled.txt';

// Detect if we're inside an iframe (for universal iframe support)
const isInsideIframe = window !== window.top;

// Track mouse position globally for better button positioning fallback
window.lastMouseX = 0;
window.lastMouseY = 0;
window.lastMouseMoveTime = 0; // Track when mouse last moved

document.addEventListener('mousemove', (e) => {
	window.lastMouseX = e.clientX;
	window.lastMouseY = e.clientY;
	window.lastMouseMoveTime = Date.now();
}, {passive: true, capture: true});

// Keep the shared trigger_error notification visible for actions performed in the page.

// Capture unhandled errors
window.addEventListener('error', (event) => {
	if (isExtensionContextErrorMessage(event?.message || '')) {
		showExtensionContextRefreshWarning();
	}
});

// Capture unhandled promise rejections
window.addEventListener('unhandledrejection', (event) => {
	const reasonMessage = event?.reason?.message || event?.reason || '';
	if (isExtensionContextErrorMessage(reasonMessage)) {
		showExtensionContextRefreshWarning();
	}
});

// Receive typing activity signals from child frames to suppress floating UI in top frame.
window.addEventListener('message', (event) => {
	const data = event?.data;
	if (!data) return;
	if (data.type === ODYSSEY_IFRAME_SELECTION_MESSAGE && window === window.top) {
		if (isSelectionToolbarBlocked() || isSelectionToolbarBlocked(event.origin) ||
			(data.url && isSelectionToolbarBlocked(data.url))) return;
		const iframe = findIframeElementForWindow(event.source);
		const rect = data.rect && typeof data.rect === 'object' ? data.rect : null;
		if (!iframe || !rect || (!hasMinimumFloatingSelectionText(data.text || '') && !(data.isEditable && data.isCaretOnly))) return;

		const iframeRect = iframe.getBoundingClientRect();
		const viewportRect = {
			left: iframeRect.left + Number(rect.left || 0),
			top: iframeRect.top + Number(rect.top || 0),
			width: Number(rect.width || 0),
			height: Number(rect.height || 0),
			right: iframeRect.left + Number(rect.right || 0),
			bottom: iframeRect.top + Number(rect.bottom || 0)
		};

		storedSelectionInfo = {
			type: 'remote-iframe',
			text: String(data.text || ''),
			html: String(data.html || ''),
			isEditable: false,
			remoteIsEditable: !!data.isEditable,
			hasSelection: !data.isCaretOnly,
			isCaretOnly: !!data.isCaretOnly,
			remoteSelectionId: String(data.selectionId || ''),
			iframe,
			remoteFrameWindow: event.source,
			remoteFrameUrl: String(data.url || ''),
			remoteFrameTitle: String(data.title || ''),
			viewportRect
		};
		dispatchSelectionEvent();
		return;
	}

	if (data.type === ODYSSEY_IFRAME_SELECTION_CLEAR_MESSAGE && window === window.top) {
		if (storedSelectionInfo?.type === 'remote-iframe' && storedSelectionInfo.remoteFrameWindow === event.source) {
			storedSelectionInfo = null;
			dispatchSelectionEvent();
		}
		return;
	}

	if (data.type !== CROSS_FRAME_TYPING_MESSAGE) return;

	lastTypingActivityAt = Date.now();
	if (window === window.top && floatingButton) {
		hideFloatingButton('typing-activity-cross-frame');
	}
}, true);

// Simple text selection handler
let floatingButton = null;
let isInteractingWithOdysseyButton = false; // Track if user is clicking on Odyssey buttons
let mouseDownX = 0; // Track mousedown position to detect clicks vs drags
let mouseDownY = 0;
let mouseDownTime = 0;
let lastClickTime = 0; // Track last click to detect double-clicks
let lastPointerClickDetail = 0; // Track multi-click depth for selection stabilization
let lastPointerWasDragSelection = false; // Track whether last pointer interaction ended as a drag selection
let lastSelectionContextType = ''; // Track recent selection source (static/contenteditable/iframe/etc.)
let justHidButton = false; // Flag to prevent selectionchange from re-showing button
let hideFloatingButtonTimeout = null; // Pending hide timer for stale selections
let lastSelectionChangeAt = 0; // Timestamp of last valid selection change
let isPointerSelecting = false; // True while pointer drag-selection is active
let latestFloatingSelectionRequestId = 0; // Monotonic id for selection reads that can drive floating UI
let suppressProgrammaticSelectionTrackingUntil = 0; // Temporarily ignore selectionchange fired by our own inserts
let suppressProgrammaticSelectionTrackingReason = '';
let floatingButtonPositionLocked = false; // Keep floating button stable during active selection
let floatingButtonLockedX = 0;
let floatingButtonLockedY = 0;
let floatingButtonLockKey = '';
let postPointerSelectionTimers = []; // Deferred selection retries after pointer interactions
let preservePostPointerSelectionChecksUntil = 0; // Keep drag-selection retries alive while editors settle selection
let lastTypingActivityAt = 0; // Global typing activity timestamp (this frame or child frames)
const TYPING_SUPPRESS_MS = 700;
const CROSS_FRAME_TYPING_MESSAGE = '__ODYSSEY_TYPING_ACTIVITY_V1__' + FLOATING_ACTION_OWNER;
const ODYSSEY_IFRAME_SELECTION_MESSAGE = '__ODYSSEY_IFRAME_SELECTION_V1__' + FLOATING_ACTION_OWNER;
const ODYSSEY_IFRAME_SELECTION_CLEAR_MESSAGE = '__ODYSSEY_IFRAME_SELECTION_CLEAR_V1__' + FLOATING_ACTION_OWNER;
const MIN_FLOATING_SELECTION_CHARS = 4;
const JUST_HID_BUTTON_COOLDOWN_MS = 16;
const ODYSSEY_UI_INTERACTION_SELECTOR = '.odyssey-floating-button, .odyssey-copy-link';

// Virtual Click Detection System - prevents focus stealing by making buttons "invisible" to clicks
// The global handler detects clicks by position and triggers actions without stealing focus
let virtualClickHandlerInitialized = false;
let floatingButtonPreventRelocate = false; // Flag to prevent button relocation during click
let virtualPointerActionState = null; // Tracks pointer events swallowed by virtual action buttons
let virtualActionCompatibilitySuppressUntil = 0; // Swallows mouse/click events generated from virtual pointer taps
let lastStoredText = ''; // Store text for virtual click handlers

let floatingButtonMoveTimeout = null; // Delay floating button relocation after rapid clicks
let floatingButtonAutoHideInterval = null; // Safety watchdog for stale floating container
let lastIframeEditableSelectionInfo = null; // Child-frame editable selection kept for top-toolbar commands
let iframeSelectionSequence = 0; // Child-frame selection ids for parent/iframe command routing
const iframeEditableSelectionsById = new Map(); // Child-frame recent editable selections by id

function findIframeElementForWindow(frameWindow) {
	if (!frameWindow) return null;

	const iframes = document.querySelectorAll('iframe');
	for (const iframe of iframes) {
		try {
			if (iframe.contentWindow === frameWindow) {
				return iframe;
			}
		} catch (_) {
		}
	}

	return null;
}
let selectionFloatingToolbarDisabled = true;

function getMeaningfulSelectionCharCount(text) {
	if (typeof text !== 'string') return 0;
	return text.replace(/\s+/g, '').length;
}

function hasMinimumFloatingSelectionText(text) {
	return getMeaningfulSelectionCharCount(text) >= MIN_FLOATING_SELECTION_CHARS;
}

function hasMinimumFloatingSelectionInfo(selectionInfo) {
	return !!(selectionInfo && hasMinimumFloatingSelectionText(selectionInfo.text || ''));
}

function hasActiveTextSelection() {
	const activeElement = getDeepActiveElement(document);
	if (activeElement && isSensitiveInputField(activeElement)) return false;
	if (activeElement?.tagName === 'INPUT' || activeElement?.tagName === 'TEXTAREA') {
		const start = activeElement.selectionStart;
		const end = activeElement.selectionEnd;
		return typeof start === 'number' && typeof end === 'number' && end > start &&
			hasMinimumFloatingSelectionText(activeElement.value.slice(start, end));
	}
	if (activeElement?.tagName === 'IFRAME' && storedSelectionInfo?.type === 'remote-iframe') {
		return activeElement.contentWindow === storedSelectionInfo.remoteFrameWindow &&
			hasMinimumFloatingSelectionInfo(storedSelectionInfo);
	}
	const selection = (activeElement?.ownerDocument || document).getSelection();
	return !!selection && !selection.isCollapsed && hasMinimumFloatingSelectionText(selection.toString());
}

function hasActiveEditableCaret() {
	const activeElement = getDeepActiveElement(document);
	if (!activeElement || isSensitiveInputField(activeElement) || activeElement.disabled || activeElement.readOnly) return false;
	if (activeElement.tagName === 'IFRAME') {
		return storedSelectionInfo?.type === 'remote-iframe' && storedSelectionInfo.remoteIsEditable &&
			storedSelectionInfo.isCaretOnly && activeElement.contentWindow === storedSelectionInfo.remoteFrameWindow;
	}
	if (activeElement.tagName === 'INPUT' || activeElement.tagName === 'TEXTAREA') {
		return checkEditableField(activeElement) && typeof activeElement.selectionStart === 'number' &&
			activeElement.selectionStart === activeElement.selectionEnd;
	}
	const selection = activeElement.ownerDocument.getSelection();
	return !!(activeElement.isContentEditable && selection?.isCollapsed && selection.rangeCount &&
		activeElement.contains(selection.getRangeAt(0).commonAncestorContainer));
}

function resolveFloatingBarContainer(targetBody) {
	const existingContainer = document.getElementById('odyssey-selection-floating-button');
	if (existingContainer) {
		existingContainer.setAttribute('popover', 'manual');
		return existingContainer;
	}

	const container = document.createElement('div');
	container.id = 'odyssey-selection-floating-button';
	container.className = 'odyssey-floating-button';

	container.style.display = 'none';
	container.style.zIndex = '2147483647';
	container.style.position = 'fixed';
	container.style.left = '-9999px';
	container.style.top = '-9999px';
	container.style.pointerEvents = 'none';
	container.style.userSelect = 'none';
	container.setAttribute('tabindex', '-1');
	container.setAttribute('popover', 'manual');

	if (targetBody.firstChild) {
		targetBody.insertBefore(container, targetBody.firstChild);
	} else {
		targetBody.appendChild(container);
	}
	return container;
}

function ensureSelectionContextForAction({ requireElement = false } = {}) {
	const hasLocalText = !!(storedSelectionInfo && (storedSelectionInfo.text || storedSelectionInfo.html));
	const hasLocalElement = !!storedSelectionInfo?.element;
	if (hasLocalText && (!requireElement || hasLocalElement)) {
		return storedSelectionInfo;
	}

	return storedSelectionInfo;
}

function hideFloatingActions() {
	if (!floatingButton || !document.body.contains(floatingButton)) return;

	const links = Array.from(floatingButton.querySelectorAll(OWN_FLOATING_ACTIONS));
	links.forEach((link) => {
		if (link.matches('.odyssey-copy-link, .odyssey-listen-link')) return;
		link.style.display = 'none';
	});
	updateSharedSelectionActions(false);
}

function getFloatingCopyLink() {
	return floatingButton?.querySelector('.odyssey-copy-link') || null;
}

function updateSharedSelectionActions(available) {
	const copy = getFloatingCopyLink();
	const listen = floatingButton?.querySelector('.' + ODYSSEY_LISTEN_LINK_CLASS);
	if (!copy || !listen) return;

	// Each extension publishes its own availability on the same toolbar.
	const owners = floatingButton.dataset;
	owners.spellSelectionOwner = available && !selectionFloatingToolbarDisabled ? FLOATING_ACTION_OWNER : '';
	const owner = owners.spellSelectionOwner || owners.voiceSelectionOwner || '';
	for (const link of [copy, listen]) {
		link.dataset.toolbarOwner = owner;
		link.style.display = owner ? '' : 'none';
	}
	// Keep Stop with the extension that started reading.
	if (listen.dataset.readingOwner && owner) listen.dataset.toolbarOwner = listen.dataset.readingOwner;
}

function orderFloatingToolbarLinks() {
	const copyLink = getFloatingCopyLink();
	const listenLink = floatingButton.querySelector('.' + ODYSSEY_LISTEN_LINK_CLASS);
	if (copyLink && listenLink) floatingButton.prepend(copyLink, listenLink);
	const translatedListen = floatingButton.querySelector('.' + ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS);
	const voiceEdit = floatingButton.querySelector('.odyssey-voice-edit-link');
	const spellCheck = floatingButton.querySelector('.odyssey-spell-check-link');
	const translate = floatingButton.querySelector('.odyssey-translate-link');
	if (translatedListen && spellCheck) translatedListen.after(spellCheck);
	if (voiceEdit) floatingButton.appendChild(voiceEdit);
	if (translate) floatingButton.appendChild(translate);
}


function isExtensionContextErrorMessage(message) {
	const msg = String(message || '');
	return msg.includes('Extension context invalidated') ||
		msg.includes('Could not establish connection. Receiving end does not exist') ||
		msg.includes('message port closed') ||
		msg.includes('The message port closed') ||
		msg.includes('A listener indicated an asynchronous response');
}

var lastExtensionContextWarningAt = 0;
var EXTENSION_CONTEXT_WARNING_COOLDOWN_MS = 10000;

function showExtensionContextRefreshWarning() {
	const now = Date.now();
	if (now - lastExtensionContextWarningAt < EXTENSION_CONTEXT_WARNING_COOLDOWN_MS) {
		return;
	}
	lastExtensionContextWarningAt = now;

	trigger_error(extensionRefreshMessage);
}

function clearVirtualHoverState(container, selector = OWN_FLOATING_ACTIONS) {
	if (!container || !container.isConnected) return;

	container.querySelectorAll(selector).forEach((link) => {
		link.classList.remove('odyssey-virtual-hover');
	});
}

function isVisibleVirtualActionLink(link) {
	if (!link || !link.isConnected) return false;
	if (link.style.display === 'none' || link.style.visibility === 'hidden' || link.style.opacity === '0') {
		return false;
	}

	const rect = link.getBoundingClientRect();
	return rect.width > 0 && rect.height > 0;
}

function findFloatingButtonLinkAtPoint(x, y) {
	if (selectionFloatingToolbarDisabled || !floatingButton || !document.body.contains(floatingButton)) return null;

	const links = floatingButton.querySelectorAll(OWN_FLOATING_ACTIONS);
	for (const link of links) {
		if (!isVisibleVirtualActionLink(link)) {
			continue;
		}

		const rect = link.getBoundingClientRect();
		if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
			return link;
		}
	}
	return null;
}

function isPointInFloatingButton(x, y) {
	if (!floatingButton || !document.body.contains(floatingButton)) return false;
	if (floatingButton.style.display === 'none') return false;

	const rect = floatingButton.getBoundingClientRect();
	return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function stopVirtualActionPointerEvent(event) {
	if (!event) return;
	event.preventDefault();
	event.stopPropagation();
	event.stopImmediatePropagation();
}

function armVirtualActionCompatibilitySuppressor(durationMs = 900) {
	virtualActionCompatibilitySuppressUntil = Math.max(
		virtualActionCompatibilitySuppressUntil,
		Date.now() + durationMs
	);
}

function suppressVirtualActionCompatibilityMouseEvent(event) {
	if (event.button !== 0) return;
	if (Date.now() > virtualActionCompatibilitySuppressUntil) {
		return;
	}

	stopVirtualActionPointerEvent(event);
}

function setupVirtualClickHandler() {
	if (virtualClickHandlerInitialized) return;
	virtualClickHandlerInitialized = true;
	document.addEventListener('mousemove', event => {
		const link = findFloatingButtonLinkAtPoint(event.clientX, event.clientY);
		const foreignLink = Array.from(floatingButton?.querySelectorAll('a') || []).find(link => {
			if (link.dataset.toolbarOwner === FLOATING_ACTION_OWNER || !isVisibleVirtualActionLink(link)) return false;
			const rect = link.getBoundingClientRect();
			return event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
		});
		if (foreignLink) { clearVirtualHoverState(floatingButton); return; }
		clearVirtualHoverState(floatingButton);
		if (link) {
			document.body.style.cursor = 'pointer';
			link.classList.add('odyssey-virtual-hover');
		} else {
			document.body.style.cursor = isPointInFloatingButton(event.clientX, event.clientY) ? 'default' : '';
		}
	}, { passive: true, capture: true });
	window.addEventListener('pointerdown', event => {
		const link = findFloatingButtonLinkAtPoint(event.clientX, event.clientY);
		if (!link || event.button !== 0) {
			virtualPointerActionState = null;
			return;
		}
		stopVirtualActionPointerEvent(event);
		armVirtualActionCompatibilitySuppressor();
		isInteractingWithOdysseyButton = true;
		floatingButtonPreventRelocate = true;
		virtualPointerActionState = { pointerId: event.pointerId, link };
	}, { passive: false, capture: true });
	window.addEventListener('pointerup', event => {
		const state = virtualPointerActionState;
		if (!state || state.pointerId !== event.pointerId) return;
		virtualPointerActionState = null;
		stopVirtualActionPointerEvent(event);
		armVirtualActionCompatibilitySuppressor();
		setTimeout(() => {
			isInteractingWithOdysseyButton = false;
			floatingButtonPreventRelocate = false;
		}, 160);
		if (state.link.classList.contains('odyssey-transcript-link') && !event.isTrusted) return;
		if (findFloatingButtonLinkAtPoint(event.clientX, event.clientY) === state.link) {
			void triggerVirtualClickAction(state.link);
		}
	}, { passive: false, capture: true });
	window.addEventListener('pointercancel', event => {
		if (!virtualPointerActionState || virtualPointerActionState.pointerId !== event.pointerId) return;
		virtualPointerActionState = null;
		isInteractingWithOdysseyButton = false;
		floatingButtonPreventRelocate = false;
	}, { passive: false, capture: true });
	for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu']) {
		window.addEventListener(type, suppressVirtualActionCompatibilityMouseEvent, { passive: false, capture: true });
	}
}

function shouldSkipVirtualAction(link, key, debounceMs) {
	if (!link) return true;

	const attr = `data-${key}-handled`;
	const lastHandled = parseInt(link.getAttribute(attr) || '0', 10);
	const now = Date.now();
	if (now - lastHandled < debounceMs) {
		return true;
	}

	link.setAttribute(attr, now.toString());
	return false;
}

async function refreshSelectionForVirtualTextAction(actionName = 'floating-action', options = {}) {
	const requireElement = options?.requireElement !== false;
	if (storedSelectionInfo?.type === 'remote-iframe') {
		return storedSelectionInfo;
	}

	try {
		await storeCurrentSelection();
		saveSelectionToLocalStorage();
	} catch (error) {
		console.warn(`[Floating Virtual Action] selection refresh failed | action=${actionName} | error=${error?.stack || error?.message || String(error)}`);
	}

	const selectionInfo = ensureSelectionContextForAction({ requireElement });
	return selectionInfo;
}

async function triggerVirtualClickAction(link) {
	if (link?.dataset.toolbarOwner !== FLOATING_ACTION_OWNER || selectionFloatingToolbarDisabled) return;
	try {
		if (link.classList.contains('odyssey-copy-link')) {
			if (link.dataset.copyInProgress === '1') return;
			if (shouldSkipVirtualAction(link, 'copy', 700)) return;
			link.dataset.copyInProgress = '1';
			try {
				if (!await checkUserUsage()) return;
				await handleVirtualCopyAction(link);
			} finally {
				delete link.dataset.copyInProgress;
			}
		} else {
			await runSpellToolbarAction(link);
		}
	} catch (error) {
		trigger_error(error.message || String(error));
	}
}

async function handleVirtualCopyAction(link) {
	try {
		let textToCopy;
		if (storedSelectionInfo && storedSelectionInfo.text) {
			textToCopy = storedSelectionInfo.text;
		} else if (lastStoredText) {
			textToCopy = lastStoredText;
		} else {
			const sel = window.getSelection();
			if (sel && sel.toString().trim()) {
				textToCopy = sel.toString();
			} else {
				link.innerText = '❌';
				setTimeout(() => { link.innerText = '📋'; }, 1500);
				return;
			}
		}

		textToCopy = String(textToCopy || '');
		if (!textToCopy) {
			link.innerText = '❌';
			setTimeout(() => { link.innerText = '📋'; }, 1500);
			return;
		}

		let htmlToCopy = '';
		if (storedSelectionInfo && storedSelectionInfo.html) {
			htmlToCopy = storedSelectionInfo.html;
		} else if (storedSelectionInfo && storedSelectionInfo.range) {
			try {
				const container = document.createElement('div');
				container.appendChild(storedSelectionInfo.range.cloneContents());
				htmlToCopy = container.innerHTML;
			} catch (_) {
				// Ignore HTML extraction errors.
			}
		}

		if (!htmlToCopy) {
			const plainSelection = document.createElement('span');
			plainSelection.style.whiteSpace = 'pre-wrap';
			plainSelection.textContent = textToCopy;
			htmlToCopy = plainSelection.outerHTML;
		}
		const clipboardItem = new ClipboardItem({
			'text/html': new Blob([htmlToCopy], { type: 'text/html' }),
			'text/plain': new Blob([textToCopy], { type: 'text/plain' })
		});
		await navigator.clipboard.write([clipboardItem]);
		const copyLabel = link.innerText;
		link.innerText = '✔️';
		setTimeout(() => {
			link.innerText = copyLabel;
			hideFloatingButton();
		}, 1000);
	} catch (error) {
		console.error(`[Ceres][Copy] Failed to copy selection: ${error?.stack || error?.message || String(error)}`);
		trigger_error(uiMessage('copyFailed', error?.message || String(error)));
		link.innerText = '📋';
	}
}

function initializeSelectionToolbar() {
	if (isSelectionToolbarBlocked()) return;
	const targetBody = document.body || document.documentElement;
	if (!targetBody) return;
	floatingButton = resolveFloatingBarContainer(targetBody);
	for (const [className, label, title] of [
		['odyssey-copy-link', '📋', uiMessage('copySelection')],
		[ODYSSEY_LISTEN_LINK_CLASS, listenLabel, uiMessage('readSelection')]
	]) {
		if (floatingButton.querySelector('.' + className)) continue;
		const link = document.createElement('a');
		link.href = '#';
		link.className = className;
		link.innerText = label;
		link.title = title;
		link.tabIndex = -1;
		link.style.display = 'none';
		link.style.pointerEvents = 'none';
		floatingButton.appendChild(link);
	}
	initializeSpellActions();
	orderFloatingToolbarLinks();
}

function showFloatingButton(text, x, y, zIndex = 2147483647, fromContextMenu = false) {
	if (isSelectionToolbarBlocked()) {
		hideFloatingActions();
		return;
	}
	if (selectionFloatingToolbarDisabled && !fromContextMenu) return;
	if (!fromContextMenu && !hasActiveTextSelection() && !hasActiveEditableCaret()) {
		hideFloatingButton('no-active-text-selection');
		return;
	}
	if (floatingButtonPreventRelocate) return;
	if (!floatingButton || !document.body.contains(floatingButton)) initializeSelectionToolbar();
	if (!floatingButton) return;
	lastStoredText = storedSelectionInfo?.isCaretOnly ? '' : (text || storedSelectionInfo?.text || '');
	const hasText = !!lastStoredText.trim();
	const editable = storedSelectionInfo?.type === 'remote-iframe'
		? !!storedSelectionInfo.remoteIsEditable
		: !!storedSelectionInfo?.isEditable;
	showSpellActions(hasText, editable, lastStoredText);
	updateSharedSelectionActions(hasText);
	if (!Array.from(floatingButton.querySelectorAll('a')).some(link => link.style.display !== 'none')) {
		hideFloatingButton('no-visible-actions');
		return;
	}
	floatingButton.style.setProperty('display', '', 'important');
	floatingButton.style.visibility = 'visible';
	floatingButton.style.opacity = '1';
	if (!floatingButton.matches(':popover-open')) floatingButton.showPopover();
	floatingButton.style.left = Math.max(10, Math.min(x, window.innerWidth - floatingButton.offsetWidth - 10)) + 'px';
	floatingButton.style.top = Math.max(10, Math.min(y, window.innerHeight - floatingButton.offsetHeight - 10)) + 'px';
	floatingButton.style.zIndex = String(zIndex);
	floatingButton.dataset.lastShown = String(Date.now());
}

// Hide the floating button (no DOM removal)
function hideFloatingButton(reason = 'hideFloatingButton-called', details = {}) {
	if (activeDictation && !selectionFloatingToolbarDisabled) return;
	if (!selectionFloatingToolbarDisabled && (hasActiveTextSelection() || hasActiveEditableCaret()) && getVisibleFloatingActionCount() > 0) {

		return;
	}
	if (isInsideIframe && !hasActiveTextSelection() && !hasActiveEditableCaret()) {
		postIframeSelectionToTop(null);
	}
	clearPendingHideFloatingButton();
	if (Date.now() >= preservePostPointerSelectionChecksUntil) {
		clearPostPointerSelectionChecks();
	}

	if (floatingButton) {
		hideFloatingActions();
		const hasOtherActions = Array.from(floatingButton.querySelectorAll('a')).some(link => link.style.display !== 'none');
		if (!hasOtherActions) {
			if (floatingButton.matches(':popover-open')) floatingButton.hidePopover();
			floatingButton.style.setProperty('display', 'none', 'important');
			floatingButton.style.visibility = 'hidden';
			floatingButton.style.opacity = '0';
		}

		if (floatingButtonMoveTimeout) {
			clearTimeout(floatingButtonMoveTimeout);
			floatingButtonMoveTimeout = null;
		}

		// Set flag to prevent selectionchange from re-showing
		justHidButton = true;
		setTimeout(() => { justHidButton = false; }, JUST_HID_BUTTON_COOLDOWN_MS);
	}
	resetFloatingButtonPositionLock();

}

function getVisibleFloatingActionCount() {
	if (!floatingButton || !document.body.contains(floatingButton)) return 0;

	const links = Array.from(floatingButton.querySelectorAll(OWN_FLOATING_ACTIONS));
	return links.filter(link => {
		if (!link) return false;
		const style = window.getComputedStyle(link);
		return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
	}).length;
}

function startFloatingButtonAutoHideWatchdog() {
	if (floatingButtonAutoHideInterval) return;

	floatingButtonAutoHideInterval = setInterval(() => {
		if (!floatingButton || !document.body.contains(floatingButton)) return;

		const buttonVisible = floatingButton.style.display !== 'none' &&
			floatingButton.style.visibility !== 'hidden' &&
			floatingButton.style.opacity !== '0';
		if (!buttonVisible) return;

		if (getVisibleFloatingActionCount() === 0) {
			hideFloatingButton('auto-hide-watchdog-no-actions');
			return;
		}

		if (!hasActiveTextSelection() && !hasActiveEditableCaret()) {
			hideFloatingButton('auto-hide-watchdog-no-selection-or-focus');
		}
	}, 650);
}

function clearPendingHideFloatingButton() {
	if (hideFloatingButtonTimeout) {
		clearTimeout(hideFloatingButtonTimeout);
		hideFloatingButtonTimeout = null;
	}
}

function scheduleFloatingButtonHideIfStillInvalid(reason = 'delayed-hide', details = {}, delayMs = 120) {
	clearPendingHideFloatingButton();
	hideFloatingButtonTimeout = setTimeout(() => {
		hideFloatingButtonTimeout = null;

		const selection = window.getSelection ? window.getSelection() : null;
		const selectionText = selection ? selection.toString() : '';
		const hasTextSelection = !!(selection && !selection.isCollapsed && hasMinimumFloatingSelectionText(selectionText));
		const hasStoredTextSelection = hasMinimumFloatingSelectionInfo(storedSelectionInfo);

		if (hasTextSelection || hasStoredTextSelection || hasActiveEditableCaret()) {
			return;
		}

		hideFloatingButton(reason, details);
	}, Math.max(0, delayMs));
}

function clearPostPointerSelectionChecks() {
	if (!postPointerSelectionTimers || postPointerSelectionTimers.length === 0) return;
	postPointerSelectionTimers.forEach(timer => clearTimeout(timer));
	postPointerSelectionTimers = [];
}

function hasIframeBackedSelectionFocus() {
	const activeEl = document.activeElement;
	return !!(activeEl && activeEl.tagName === 'IFRAME' && lastSelectionContextType === 'iframe');
}

function schedulePostPointerSelectionChecks() {
	const shouldRunPointerRetries = hasIframeBackedSelectionFocus();
	if (!shouldRunPointerRetries) {
		return;
	}

	clearPostPointerSelectionChecks();
	const delays = [8, 48, 120];

	for (const delay of delays) {
		const timer = setTimeout(async () => {
			postPointerSelectionTimers = postPointerSelectionTimers.filter((entry) => entry !== timer);

			const shouldRefreshStoredSelection = lastSelectionContextType === 'iframe' ||
				hasIframeBackedSelectionFocus();
			let refreshedSelection = false;
			if (shouldRefreshStoredSelection) {
				try {
					refreshedSelection = !!(await storeCurrentSelection());
				} catch (_) { }
			}

			const selection = window.getSelection ? window.getSelection() : null;
			const selectionText = selection ? selection.toString().trim() : '';
			const hasStoredSelection = hasMinimumFloatingSelectionInfo(storedSelectionInfo);

			if (refreshedSelection || hasMinimumFloatingSelectionText(selectionText) || hasStoredSelection) {
				handleSelection();
			}

			if (postPointerSelectionTimers.length === 0) {
				preservePostPointerSelectionChecksUntil = 0;
			}
		}, delay);
		postPointerSelectionTimers.push(timer);
	}
}

function resetFloatingButtonPositionLock() {
	floatingButtonPositionLocked = false;
	floatingButtonLockedX = 0;
	floatingButtonLockedY = 0;
	floatingButtonLockKey = '';
}

function isFloatingButtonCurrentlyVisible() {
	return !!(
		floatingButton &&
		document.body.contains(floatingButton) &&
		floatingButton.style.display !== 'none' &&
		floatingButton.style.visibility !== 'hidden' &&
		floatingButton.style.opacity !== '0'
	);
}

// 2026-03-28: Added for Spellwand caret-bar stability.
// Reason: some editors use contenteditable="plaintext-only", and the caret-only
// floating bar was disappearing because those editors were not treated as valid editables.
function isSupportedContentEditableElement(element) {
	if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;

	const contentEditableAttr = element.getAttribute ? (element.getAttribute('contenteditable') || '').toLowerCase() : '';
	const hasExplicitEditableAttr = contentEditableAttr === 'true' || contentEditableAttr === 'plaintext-only';
	if (hasExplicitEditableAttr) {
		return true;
	}

	// Treat only the actual editing host as supported. Descendants inside a
	// contenteditable container inherit isContentEditable=true (for example the
	// paragraph nodes inside Gemini), but focusing/inserting into those child
	// nodes is unstable. We want the nearest real host instead.
	if (!element.isContentEditable) {
		return false;
	}

	const parent = element.parentElement;
	return !(parent && parent.isContentEditable);
}

function getSelectionElementLockKey(element) {
	if (!element || !element.tagName) return 'no-element';
	if (element.id) return `id:${element.id}`;
	if (element.name) return `name:${element.name}`;
	if (typeof element.className === 'string' && element.className.trim().length > 0) {
		return `class:${element.className.trim().split(/\s+/)[0]}`;
	}
	return `tag:${element.tagName.toLowerCase()}`;
}

function getSelectionPositionLockKey(selectionInfo) {
	if (!selectionInfo) return 'none';

	const type = selectionInfo.type || 'unknown';
	const textRaw = typeof selectionInfo.text === 'string' ? selectionInfo.text : '';
	const textNormalized = textRaw.replace(/\s+/g, ' ').trim().slice(0, 220);
	const elementKey = getSelectionElementLockKey(selectionInfo.element);

	if (type === 'input-textarea') {
		const start = Number.isFinite(selectionInfo.start) ? selectionInfo.start : -1;
		const end = Number.isFinite(selectionInfo.end) ? selectionInfo.end : -1;
		return `${type}|${elementKey}|${start}:${end}|${textNormalized.length}:${textNormalized}`;
	}

	if (selectionInfo.isCaretOnly) {
		return `${type}|caret|${elementKey}`;
	}

	return `${type}|${elementKey}|${textNormalized.length}:${textNormalized}`;
}

function getSelectionViewportRect(selectionInfo) {
	if (!selectionInfo) return null;

	const normalizeRect = (rect) => {
		if (!rect) return null;
		const left = Number(rect.left);
		const top = Number(rect.top);
		const width = Number(rect.width);
		const height = Number(rect.height);
		if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) {
			return null;
		}
		return {
			left,
			top,
			width,
			height,
			right: left + width,
			bottom: top + height
		};
	};

	const isUsableViewportRect = (rect) => {
		if (!rect) return false;
		if (![rect.left, rect.top, rect.right, rect.bottom, rect.width, rect.height].every(Number.isFinite)) {
			return false;
		}
		if (rect.width < 0 || (!selectionInfo.isCaretOnly && rect.width === 0) || rect.height <= 0) {
			return false;
		}
		if (rect.top <= -5000 || rect.bottom <= -5000) {
			return false;
		}
		return true;
	};

	const isLikelyStaticHostRect = (rect, sourceElement = null) => {
		if (!rect) return false;

		const tagName = String(sourceElement?.tagName || '').toUpperCase();
		if ((tagName === 'IFRAME' || tagName === 'BODY' || tagName === 'HTML') &&
			rect.left <= 4 &&
			rect.top <= 4 &&
			rect.height <= 40) {
			return true;
		}

		if (rect.left <= 4 &&
			rect.top <= 4 &&
			rect.height <= 40 &&
			rect.width >= Math.max(260, window.innerWidth * 0.35)) {
			return true;
		}

		return false;
	};

	const remoteViewportRect = normalizeRect(selectionInfo?.viewportRect);
	if (isUsableViewportRect(remoteViewportRect)) {
		return remoteViewportRect;
	}

	const range = selectionInfo.range;
	if (range && typeof range.getClientRects === 'function') {
		try {
			const clientRects = Array.from(range.getClientRects()).filter((rect) => rect && (rect.width > 0 || selectionInfo.isCaretOnly) && rect.height > 0);
			const normalizedRangeRect = normalizeRect(clientRects[0] ?? range.getBoundingClientRect());
			if (normalizedRangeRect && clientRects.length > 1) {
				for (const rect of clientRects) {
					normalizedRangeRect.bottom = Math.max(normalizedRangeRect.bottom, rect.bottom);
				}
				normalizedRangeRect.height = normalizedRangeRect.bottom - normalizedRangeRect.top;
			}
			if (isUsableViewportRect(normalizedRangeRect)) {
				if (selectionInfo.iframe && window === window.top) {
					try {
						const iframeRect = normalizeRect(selectionInfo.iframe.getBoundingClientRect());
						if (isUsableViewportRect(iframeRect)) {
							return {
								left: normalizedRangeRect.left + iframeRect.left,
								top: normalizedRangeRect.top + iframeRect.top,
								width: normalizedRangeRect.width,
								height: normalizedRangeRect.height,
								right: normalizedRangeRect.right + iframeRect.left,
								bottom: normalizedRangeRect.bottom + iframeRect.top
							};
						}
					} catch (_) {
						// Fall back to the unadjusted rect below.
					}
				}
				return normalizedRangeRect;
			}
		} catch (_) {
			// Fall through to element bounds.
		}
	}

	if (selectionInfo.element && typeof selectionInfo.element.getBoundingClientRect === 'function') {
		try {
			const elementRect = normalizeRect(selectionInfo.element.getBoundingClientRect());
			if (isUsableViewportRect(elementRect) && !isLikelyStaticHostRect(elementRect, selectionInfo.element)) {
				return elementRect;
			}
		} catch (_) {
		}
	}

	return null;
}

function getFloatingButtonPositionFromSelection(selectionInfo) {
	const selectionRect = getSelectionViewportRect(selectionInfo);
	const buttonHeight = floatingButton?.offsetHeight || 36;
	const spacing = 8;
	const viewportPadding = 40;

	if (selectionRect) {
		const desiredBelowY = selectionRect.bottom + spacing;
		const maxBelowY = window.innerHeight - buttonHeight - viewportPadding;
		const canFitBelow = desiredBelowY <= maxBelowY;
		const desiredAboveY = selectionRect.top - buttonHeight - spacing;
		const finalY = canFitBelow
			? Math.max(10, Math.min(desiredBelowY, maxBelowY))
			: Math.max(10, Math.min(desiredAboveY, maxBelowY));
		return {
			x: selectionRect.left,
			y: finalY
		};
	}

	const fallbackMouseX = Number.isFinite(selectionInfo?.mouseX) ? selectionInfo.mouseX : window.lastMouseX;
	const fallbackMouseY = Number.isFinite(selectionInfo?.mouseY) ? selectionInfo.mouseY : window.lastMouseY;
	if (Number.isFinite(fallbackMouseX) && Number.isFinite(fallbackMouseY) && fallbackMouseX >= 0 && fallbackMouseY >= 0) {
		return {
			x: fallbackMouseX,
			y: Math.max(10, Math.min(fallbackMouseY + 12, window.innerHeight - buttonHeight - viewportPadding))
		};
	}

	return {
		x: 10,
		y: Math.min(200, window.innerHeight - 100)
	};
}

function postIframeSelectionToTop(selectionInfo) {
	if (isSelectionToolbarBlocked()) return;
	if (window === window.top) return;

	if (!selectionInfo || (!hasMinimumFloatingSelectionText(selectionInfo.text || '') && !(selectionInfo.isEditable && selectionInfo.isCaretOnly))) {
		try {
			window.top.postMessage({
				type: ODYSSEY_IFRAME_SELECTION_CLEAR_MESSAGE,
				url: window.location.href,
				reason: selectionInfo ? 'no-valid-text' : 'empty-selection-info'
			}, '*');
		} catch (_) {
		}
		return;
	}

	const rect = getSelectionViewportRect(selectionInfo);
	if (!rect) {
		return;
	}

	const selectionId = `iframe-selection-${++iframeSelectionSequence}-${Date.now()}`;
	if (selectionInfo.isEditable) {
		lastIframeEditableSelectionInfo = {
			selectionId,
			selectionInfo: {
				...selectionInfo,
				range: selectionInfo.range?.cloneRange ? selectionInfo.range.cloneRange() : selectionInfo.range
			}
		};
		iframeEditableSelectionsById.set(selectionId, lastIframeEditableSelectionInfo);
		if (iframeEditableSelectionsById.size > 12) {
			const firstSelectionId = iframeEditableSelectionsById.keys().next().value;
			iframeEditableSelectionsById.delete(firstSelectionId);
		}
	}

	try {
		window.top.postMessage({
			type: ODYSSEY_IFRAME_SELECTION_MESSAGE,
			text: selectionInfo.text || '',
			html: selectionInfo.html || '',
			isEditable: !!selectionInfo.isEditable,
			isCaretOnly: !!selectionInfo.isCaretOnly,
			selectionId,
			url: window.location.href,
			title: document.title,
			rect: {
				left: rect.left,
				top: rect.top,
				width: rect.width,
				height: rect.height,
				right: rect.right,
				bottom: rect.bottom
			}
		}, '*');
	} catch (_) {
	}
}

function isEditableInteractionTarget(target) {
	const el = target && target.nodeType === Node.ELEMENT_NODE ? target : target?.parentElement;
	if (!el) return false;
	if (checkEditableField(el)) return true;

	const editableAncestor = el.closest(
		'textarea, input[type="text"], input[type="search"], input[type="url"], input[type="email"], input[type="tel"], [contenteditable="true"], [contenteditable="plaintext-only"]'
	);
	return !!editableAncestor;
}

function markTypingActivity(target = null) {
	lastTypingActivityAt = Date.now();

	// Broadcast typing activity from child frame to top frame.
	if (window !== window.top) {
		try {
			window.top.postMessage({ type: CROSS_FRAME_TYPING_MESSAGE, at: lastTypingActivityAt }, '*');
		} catch (e) {
			// Ignore cross-frame messaging errors
		}
	}

	if (target && isEditableInteractionTarget(target) && !hasActiveEditableCaret()) {
		if (floatingButton) {
			hideFloatingButton('typing-activity-local');
		}
	}
}

function isTypingSuppressed() {
	return (Date.now() - lastTypingActivityAt) < TYPING_SUPPRESS_MS;
}

function seedCaretSelectionFromActiveEditable() {
	const activeElement = document.activeElement;
	if (!activeElement || !checkEditableField(activeElement) || isSensitiveInputField(activeElement)) {
		return false;
	}

	// INPUT / TEXTAREA path (including caret-only focus click)
	if (
		activeElement.tagName === 'TEXTAREA' ||
		(activeElement.tagName === 'INPUT' && ['text', 'search', 'url', 'email', 'tel'].includes(activeElement.type))
	) {
		let start = activeElement.selectionStart;
		let end = activeElement.selectionEnd;
		if (typeof start !== 'number' || typeof end !== 'number') {
			start = 0;
			end = 0;
		}
		const val = typeof activeElement.value === 'string' ? activeElement.value : '';
		const textVal = start !== end ? val.substring(start, end) : '';
		const htmlVal = textVal.replace(/\n/g, '<br>');

		storedSelectionInfo = {
			type: 'input-textarea',
			element: activeElement,
			start: start,
			end: end,
			text: textVal,
			html: htmlVal,
			isEditable: true,
			hasSelection: start !== end,
			isCaretOnly: start === end
		};
		dispatchSelectionEvent();
		return true;
	}

	// CONTENTEDITABLE path
	if (isSupportedContentEditableElement(activeElement)) {
		const sel = window.getSelection ? window.getSelection() : null;
		let range = null;
		if (sel && sel.rangeCount > 0) {
			range = sel.getRangeAt(0).cloneRange();
		} else {
			range = document.createRange();
			range.selectNodeContents(activeElement);
			range.collapse(false);
			if (sel) {
				sel.removeAllRanges();
				sel.addRange(range.cloneRange());
			}
		}

		const selectedText = sel && sel.rangeCount > 0 && !sel.isCollapsed ? sel.toString() : '';
		storedSelectionInfo = {
			type: 'contenteditable',
			element: activeElement,
			range: range,
			text: selectedText,
			html: selectedText,
			isEditable: true,
			hasSelection: selectedText.length > 0,
			isCaretOnly: selectedText.length === 0
		};
		dispatchSelectionEvent();
		return true;
	}

	return false;
}

// Legacy function - now calls showFloatingButton
function createFloatingButton(text, x, y, zIndex = 2147483647) {
	showFloatingButton(text, x, y, zIndex);
}

// Handle text selection - ALWAYS use mouse position for floating button
function handleSelection() {
	const activeEl = document.activeElement;

	if (isSensitiveInputField(activeEl)) {
		hideFloatingButton('sensitive-input-focused');
		return;
	}

	const selectionRequestId = ++latestFloatingSelectionRequestId;
	storeCurrentSelection({ selectionRequestId });
}

// Listen for selection changes detected by storeCurrentSelection
document.addEventListener(`odyssey-selection-changed-${FLOATING_ACTION_OWNER}`, (e) => {
	const eventDetail = e.detail && typeof e.detail === 'object' ? e.detail : {};
	const selectionInfo = eventDetail.selectionInfo !== undefined ? eventDetail.selectionInfo : eventDetail;
	let effectiveSelectionInfo = selectionInfo;

	// If we just hid the button via a click, but NOW there's a valid selection, clear the flag
	// This allows rapid re-selection after clicking away
	const hasValidText = hasMinimumFloatingSelectionText(effectiveSelectionInfo?.text || '');
	const hasValidCaret = !!(effectiveSelectionInfo?.isCaretOnly &&
		(effectiveSelectionInfo.isEditable || effectiveSelectionInfo.remoteIsEditable) && hasActiveEditableCaret());

	if (hasValidText || hasValidCaret) {
		lastSelectionChangeAt = Date.now();
		lastSelectionContextType = effectiveSelectionInfo?.type || '';
		clearPendingHideFloatingButton();
		justHidButton = false;
	}

	if (window !== window.top) {
		postIframeSelectionToTop(hasValidText || hasValidCaret ? effectiveSelectionInfo : null);
		return;
	}

	// If we just hid the button via a click, don't re-show it (unless cleared above)
	if (justHidButton) {
		return;
	}

	if (isInteractingWithOdysseyButton) {
		const mouseX = Number.isFinite(window.lastMouseX) ? window.lastMouseX : -1;
		const mouseY = Number.isFinite(window.lastMouseY) ? window.lastMouseY : -1;

		// Check if pointer still hovers an Odyssey control (floating button or related elements)
		const stillOverFloating = isPointInFloatingButton(mouseX, mouseY);
		let stillOverOdyssey = false;
		if (!stillOverFloating && mouseX >= 0 && mouseY >= 0) {
			const hoverTarget = document.elementFromPoint(mouseX, mouseY);
			if (hoverTarget) {
				stillOverOdyssey = !!hoverTarget.closest(ODYSSEY_UI_INTERACTION_SELECTOR);
			}
		}

		if (stillOverFloating || stillOverOdyssey) {
			return;
		}

		isInteractingWithOdysseyButton = false;
	}

	// The same floating toolbar serves a text selection or an editable caret.
	if (!effectiveSelectionInfo || (!hasValidText && !hasValidCaret)) {
		hideFloatingButton('selection-cleared-or-invalid', {
			hasValidText
		});
		return;
	}

	// Keep both modes in the existing floating toolbar.

	if (effectiveSelectionInfo && (hasValidText || hasValidCaret)) {
		// Lock position only while the pointer drag is still active.
		// Once the pointer interaction settles, always recalculate from the
		// current selection rect so double/triple-click selection changes
		// move the bar to the latest selection location.
		const selectionLockKey = getSelectionPositionLockKey(effectiveSelectionInfo);
		const hasExistingLock = floatingButtonPositionLocked && floatingButtonLockKey.length > 0;
		const shouldHoldCurrentLock = hasExistingLock && isPointerSelecting;

		let buttonX, buttonY;
		if (shouldHoldCurrentLock &&
			Number.isFinite(floatingButtonLockedX) &&
			Number.isFinite(floatingButtonLockedY)) {
			buttonX = floatingButtonLockedX;
			buttonY = floatingButtonLockedY;
		} else {
			const selectionPosition = getFloatingButtonPositionFromSelection(effectiveSelectionInfo);
			buttonX = selectionPosition.x;
			buttonY = selectionPosition.y;
		}

		// Save lock so repeated selection updates don't move the bar.
		floatingButtonPositionLocked = true;
		floatingButtonLockedX = buttonX;
		floatingButtonLockedY = buttonY;
		floatingButtonLockKey = selectionLockKey;

		const zIndex = 10000;

		const textToPass = effectiveSelectionInfo.text || '';
		createFloatingButton(textToPass, buttonX, buttonY, zIndex);

		// Also save to local storage for persistence
		saveSelectionToLocalStorage();
	}
});

// Simplified and more reliable event listeners
document.addEventListener('mousedown', (e) => {

	// Track mousedown position and time to detect clicks vs drags
	clearPostPointerSelectionChecks();
	mouseDownX = e.clientX;
	mouseDownY = e.clientY;
	mouseDownTime = Date.now();
	window.lastMouseX = e.clientX;
	window.lastMouseY = e.clientY;
	window.lastMouseMoveTime = Date.now();
	lastPointerClickDetail = typeof e.detail === 'number' ? e.detail : 0;
	if (e.button === 0) {
		isPointerSelecting = true;
	}
}, { capture: true });

document.addEventListener('mouseup', (e) => {
	if (e.button === 0) {
		isPointerSelecting = false;
	}
	window.lastMouseX = e.clientX;
	window.lastMouseY = e.clientY;
	window.lastMouseMoveTime = Date.now();
	lastClickTime = Date.now();
	lastPointerClickDetail = typeof e.detail === 'number' ? e.detail : lastPointerClickDetail;
	const activeEl = document.activeElement;
	if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) {
		const start = activeEl.selectionStart;
		const end = activeEl.selectionEnd;
		let selectedLen = null;
		try {
			selectedLen = typeof start === 'number' && typeof end === 'number' ? Math.max(0, end - start) : null;
		} catch (e) {
			selectedLen = null;
		}
	}

	// VIRTUAL CLICK SYSTEM: Check by position since buttons have pointer-events:none
	// Don't clear selection if clicking on Odyssey buttons
	const isOverFloatingButton = floatingButton && isPointInFloatingButton(e.clientX, e.clientY);
	const isOdysseyButton = isOverFloatingButton || e.target.closest(ODYSSEY_UI_INTERACTION_SELECTOR);
	if (isOdysseyButton) {
		isInteractingWithOdysseyButton = true;
		setTimeout(() => { isInteractingWithOdysseyButton = false; }, 160);
		return;
	}

	// Detect if this was a drag (mouse moved during selection)
	const dragDistance = Math.sqrt(
		Math.pow(e.clientX - mouseDownX, 2) +
		Math.pow(e.clientY - mouseDownY, 2)
	);
	const wasDrag = dragDistance > 5; // More than 5px = drag
	lastPointerWasDragSelection = wasDrag;

	// Check if clicking on an editable field
	const clickedElement = e.target;
	const isEditableFromTarget = isEditableInteractionTarget(clickedElement);
	const isEditable = isEditableFromTarget;

	if (isEditable && hasActiveEditableCaret()) {
		justHidButton = false;
		handleSelection();
		return;
	}
	if (isEditable && !wasDrag) {
		const selectionAfterEditableMouseUp = window.getSelection ? window.getSelection() : null;
		const selectionTextAfterEditableMouseUp = selectionAfterEditableMouseUp ? selectionAfterEditableMouseUp.toString() : '';
		const hasSelectionAfterEditableMouseUp = !!(
			selectionAfterEditableMouseUp &&
			!selectionAfterEditableMouseUp.isCollapsed &&
			hasMinimumFloatingSelectionText(selectionTextAfterEditableMouseUp)
		);

		// Editable multi-click selection (double/triple click) often finalizes
		// on the same mouseup path, so do not treat it like a plain caret click.
		if (lastPointerClickDetail >= 2 || hasSelectionAfterEditableMouseUp) {
			justHidButton = false;
		} else {

			if (isFloatingButtonCurrentlyVisible()) {
				hideFloatingButton('editable-target-click');
				justHidButton = false;
			}
			return;
		}
	}

	// After mouseup from a drag, check selection, including same-origin iframes.
	if (wasDrag) {
		// Read immediately, then retry while the editor settles the selection.
		preservePostPointerSelectionChecksUntil = Date.now() + 180;
		handleSelection();
		schedulePostPointerSelectionChecks();
		return;
	}

	// For plain click-away interactions, hide immediately on mouseup so the
	// floating bar does not wait for the later click event in the browser
	// dispatch order.
	clearPendingHideFloatingButton();
	const selectionAfterMouseUp = window.getSelection ? window.getSelection() : null;
	const selectionTextAfterMouseUp = selectionAfterMouseUp ? selectionAfterMouseUp.toString() : '';
	const hasSelectionAfterMouseUp = !!(
		selectionAfterMouseUp &&
		!selectionAfterMouseUp.isCollapsed &&
		hasMinimumFloatingSelectionText(selectionTextAfterMouseUp)
	);

	if (!hasSelectionAfterMouseUp) {
		if (lastPointerClickDetail >= 2) {
			scheduleFloatingButtonHideIfStillInvalid('mouseup-cleared-selection', {
				clickDetail: lastPointerClickDetail,
				source: 'multiclick-mouseup'
			}, 48);
		} else {
			hideFloatingButton('mouseup-cleared-selection');
		}
		return;
	}

	// Double/triple click selections are already finalized by mouseup, so we
	// can show the floating bar immediately instead of waiting on the slower
	// debounced selectionchange path.
	if (lastPointerClickDetail >= 2) {
		justHidButton = false;
		handleSelection();
		return;
	}

	// If a real selection still exists here, let the dedicated selection paths
	// (selectionchange / dblclick / drag recovery) drive the show lifecycle.
}, { capture: true });

document.addEventListener('keyup', (e) => {
	if (hasActiveEditableCaret()) {
		handleSelection();
		return;
	}
	// Remove floating button on Backspace or Delete
	if (e.key === 'Backspace' || e.key === 'Delete') {

		hideFloatingButton('delete-or-backspace-key');
		return;
	}

	// Only check on keys that might change selection
	if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown' ||
		e.key === 'Home' || e.key === 'End' || e.key === 'PageUp' || e.key === 'PageDown' ||
		(e.ctrlKey && e.key === 'a')) {
		handleSelection();
	}
}, { capture: true });

document.addEventListener('beforeinput', (e) => {
	// Only real user typing inside editable targets should update typing activity.
	// Some pages dispatch script-driven input events after text selection.
	if (e.isTrusted && e.target && isEditableInteractionTarget(e.target)) {
		markTypingActivity(e.target);
	}
}, { capture: true });

// Track IME composition in editable fields as well.
document.addEventListener('compositionstart', (e) => {
	// Keep IME typing behavior the same, but ignore synthetic/page-generated events.
	if (e.isTrusted && e.target && isEditableInteractionTarget(e.target)) {
		markTypingActivity(e.target);
	}
}, { capture: true });

// Refresh the caret after typing, paste, or IME input.
document.addEventListener('input', (e) => {
	// Ignore script-driven events outside the user's editing interaction.
	if (!e.isTrusted || !e.target || !isEditableInteractionTarget(e.target)) {
		return;
	}

	markTypingActivity(e.target);

	handleSelection();
}, { capture: true });

// Handle input/textarea selection specifically
document.addEventListener('select', (e) => {

	if (e.target && (e.target.tagName === 'TEXTAREA' ||
		(e.target.tagName === 'INPUT' && ['text', 'search', 'url', 'email'].includes(e.target.type)))) {
		handleSelection();
	}
}, { capture: true });

// Handle double-click selections
document.addEventListener('dblclick', (e) => {
	const activeEl = document.activeElement;

	clearPendingHideFloatingButton();
	handleSelection();
}, { capture: true });

document.addEventListener('click', (e) => {
	window.lastMouseX = e.clientX;
	window.lastMouseY = e.clientY;
	window.lastMouseMoveTime = Date.now();

	const isOdysseyButton = false || e.target.closest(ODYSSEY_UI_INTERACTION_SELECTOR);
	if (isOdysseyButton) {
		isInteractingWithOdysseyButton = true;
		// Reset flag after a short delay
		setTimeout(() => { isInteractingWithOdysseyButton = false; }, 160);
		return;
	}

	clearPendingHideFloatingButton();
	const selectionAfterClick = window.getSelection ? window.getSelection() : null;
	const selectionText = selectionAfterClick ? selectionAfterClick.toString() : '';
	const hasSelectionAfterClick = !!(selectionAfterClick && hasMinimumFloatingSelectionText(selectionText));

	if (hasActiveEditableCaret()) {
		handleSelection();
		return;
	}
	if (!hasSelectionAfterClick) {
		if (lastPointerClickDetail >= 2) {
			scheduleFloatingButtonHideIfStillInvalid('click-cleared-selection', {
				clickDetail: lastPointerClickDetail,
				source: 'multiclick-click'
			}, 48);
		} else {
			hideFloatingButton('click-cleared-selection');
		}
	}
});

// Listen for messages from service worker (replacement requests)
let contextMenuSelection = Promise.resolve(null);
document.addEventListener('contextmenu', () => {
	contextMenuSelection = (async () => {
		const captured = await storeCurrentSelection();
		const selection = captured && storedSelectionInfo
			? { ...storedSelectionInfo, range: storedSelectionInfo.range?.cloneRange() }
			: null;
		await updateSelectionContextMenu(selection);
		return selection;
	})().catch(error => {
		console.error(`[Select Action] Selection capture failed: ${error.message}`);
		return null;
	});
}, { capture: true });

// Simplified universal text replacement system
let storedSelectionInfo = null; // Store all selection info for later replacement

// Universal tracking: Track the last element where user actually typed
// This is more reliable than focus tracking because it captures actual user interaction
let lastTypedElement = null;
let lastTypedElementRect = null; // Store bounding rect for click simulation
let lastTypedElementSelector = null; // Store selector for element lookup
let lastTypedTimestamp = 0;
let lastTypedSelectionOffset = null; // Store character offset for selection restoration
let lastTypedNoteId = null; // Store note ID (e.g., from Google Keep URL)
let lastSelectedText = null; // Store the actual selected text for replacement
let selectionChangeDebounceTimer = null; // Debounce selection handling to avoid race conditions

function buildSafeTrackedElementSelector(element) {
	if (!element) return null;

	if (element.id) {
		if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
			return `#${CSS.escape(element.id)}`;
		}
		return `#${element.id.replace(/([ !"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, '\\$1')}`;
	}

	if (element.name) {
		const escapedName = String(element.name).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
		return `[name="${escapedName}"]`;
	}

	if (typeof element.className === 'string' && element.className) {
		const firstClass = element.className.split(' ')[0];
		if (firstClass) {
			if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
				return `.${CSS.escape(firstClass)}`;
			}
			return `.${firstClass.replace(/([ !"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, '\\$1')}`;
		}
	}

	return null;
}

function findTrackedElementBySelector(doc, selector) {
	if (!doc || !selector) return null;

	try {
		return doc.querySelector(selector);
	} catch (error) {
		if (selector.startsWith('#')) {
			const rawId = selector.slice(1).replace(/\\([ !"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, '$1');
			if (rawId) {
				return doc.getElementById(rawId);
			}
		}
		return null;
	}
}

// Track selection changes to capture what text user has selected
// Helper function to detect sensitive/OTP fields that should not be tracked
function isSensitiveInputField(element) {

	if (!element) return false;

	// Skip high-level containers to avoid blocking regular interactions on Stripe/payment pages
	const tag = element.tagName;
	if (tag === 'BODY' || tag === 'HTML' || tag === 'DIV' || tag === 'SECTION' || tag === 'MAIN') {
		// Only consider it sensitive if it's explicitly contentEditable
		if (element.contentEditable !== 'true') return false;
	}

	const autocomplete = element.getAttribute ? (element.getAttribute('autocomplete') || '').toLowerCase() : '';
	const id = (element.id || '').toLowerCase();
	const name = (element.name || '').toLowerCase();
	const inputMode = element.getAttribute ? (element.getAttribute('inputmode') || '').toLowerCase() : '';
	const type = (element.type || '').toLowerCase();

	// IMPORTANT: Exclude telephone inputs from being marked as sensitive
	// Telephone inputs often use type="tel" or inputmode="tel"
	if (type === 'tel' || autocomplete.includes('tel') || inputMode === 'tel') {

		return false;
	}

	const isSensitive = type === 'password' ||
		type === 'number' || // Stripe OTP uses type="number"
		inputMode === 'numeric' || // Common for OTP
		(autocomplete.includes('otp') || autocomplete.includes('one-time-code')) ||
		(id.includes('otp') || id.includes('cvc') || id.includes('cvv') || id.includes('pin')) ||
		(name.includes('otp') || name.includes('cvc') || name.includes('cvv') || name.includes('pin')) ||
		// Stripe-specific iframe detection
		element.closest('iframe[name*="stripe"]') !== null ||
		element.closest('[class*="stripe"]') !== null;

	return isSensitive;
}

// Helper: detect input/textarea fields (all types)
function isTextInputField(element) {
	if (!element) return false;
	const tag = element.tagName;
	return tag === 'INPUT' || tag === 'TEXTAREA';
}

document.addEventListener('selectionchange', () => {

	if (!hasActiveTextSelection() && !hasActiveEditableCaret()) hideFloatingButton('selection-cleared');
	if (isProgrammaticSelectionTrackingSuppressed()) {
		if (selectionChangeDebounceTimer) {
			clearTimeout(selectionChangeDebounceTimer);
			selectionChangeDebounceTimer = null;
		}
		return;
	}

	try {
		const selection = window.getSelection();

		// SPECIAL HANDLING FOR TEXTAREA/INPUT: selectionchange fires but getSelection() doesn't work
		// We need to check the active element directly
		const activeEl = document.activeElement;

		if (activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT')) {
			// Skip sensitive fields like OTP, CVC, PIN to avoid interfering with their input handling
			if (isSensitiveInputField(activeEl)) {
				return;
			}

			const start = activeEl.selectionStart;
			const end = activeEl.selectionEnd;

			if (typeof start === 'number' && typeof end === 'number' && start !== end) {
				const selectedText = activeEl.value.substring(start, end);
				if (!hasMinimumFloatingSelectionText(selectedText)) {

					if (selectionChangeDebounceTimer) return;

					hideFloatingButton('short-input-selectionchange');
					return;
				}
				lastSelectedText = selectedText;
				lastTypedElement = activeEl;
				lastTypedTimestamp = Date.now();

				// Mark selection as fresh to prevent hide-race on mouseup
				lastSelectionChangeAt = Date.now();

				// Show immediately for input/textarea selections.
				if (selectionChangeDebounceTimer) {
					clearTimeout(selectionChangeDebounceTimer);
					selectionChangeDebounceTimer = null;
				}

				handleSelection();

				lastTypedSelectionOffset = {
					start: start,
					end: end,
					textLength: activeEl.value.length,
					selectedText: selectedText
				};

				// Update selector
				lastTypedElementSelector = buildSafeTrackedElementSelector(activeEl);

				// Save to chrome.storage
				const lastTypedData = {
					selector: lastTypedElementSelector,
					rect: activeEl.getBoundingClientRect(),
					timestamp: lastTypedTimestamp,
					url: window.location.href,
					selectionOffset: lastTypedSelectionOffset,
					noteId: null,
					selectedText: selectedText
				};
				setStorageData('.skia/last-typed.json', JSON.stringify(lastTypedData)).catch(() => { });
				return; // Done handling TEXTAREA/INPUT
			}

			if (typeof start === 'number' && typeof end === 'number' && start === end) {

				if (selectionChangeDebounceTimer) return;

				handleSelection();
				return;
			}
		}

		// CONTENTEDITABLE HANDLING (original logic)
		if (selection && selection.toString().length > 0) {
			const selectedText = selection.toString();
			if (!hasMinimumFloatingSelectionText(selectedText)) {
				if (selectionChangeDebounceTimer) return;

				hideFloatingButton('short-selectionchange');
				return;
			}
			lastSelectedText = selectedText;

			// Mark selection as fresh to prevent hide-race on mouseup
			lastSelectionChangeAt = Date.now();

			// Show immediately for content selections.
			if (selectionChangeDebounceTimer) {
				clearTimeout(selectionChangeDebounceTimer);
				selectionChangeDebounceTimer = null;
			}

			handleSelection();

			// Also try to get the element containing the selection
			if (selection.rangeCount > 0) {
				const range = selection.getRangeAt(0);
				const container = range.commonAncestorContainer;
				let targetElement = container.nodeType === Node.TEXT_NODE ? container.parentElement : container;

				// Find the editable ancestor
				while (targetElement && targetElement !== document.body) {
					if (targetElement.isContentEditable || targetElement.contentEditable === 'true' ||
						targetElement.tagName === 'TEXTAREA' || targetElement.tagName === 'INPUT') {

						// Update last typed element to include selection info
						lastTypedElement = targetElement;
						lastTypedTimestamp = Date.now();

						// Calculate and store selection offset
						const preCaretRange = range.cloneRange();
						preCaretRange.selectNodeContents(targetElement);
						preCaretRange.setEnd(range.startContainer, range.startOffset);
						const startOffset = preCaretRange.toString().length;
						const endOffset = startOffset + selectedText.length;

						// Store both original and trimmed text for better matching
						const trimmedSelectedText = selectedText.replace(/[\s\n\r]+$/, '');

						lastTypedSelectionOffset = {
							start: startOffset,
							end: endOffset,
							textLength: targetElement.textContent?.length || 0,
							selectedText: selectedText,
							trimmedSelectedText: trimmedSelectedText // For better matching in Google Keep
						};

						// Update selector
						lastTypedElementSelector = buildSafeTrackedElementSelector(targetElement);

						// Extract note ID
						const keepNoteMatch = window.location.href.match(/#NOTE\/([^/]+)/);
						lastTypedNoteId = keepNoteMatch ? keepNoteMatch[1] : null;

						// Save to chrome.storage
						const lastTypedData = {
							selector: lastTypedElementSelector,
							rect: lastTypedElementRect,
							timestamp: lastTypedTimestamp,
							url: window.location.href,
							selectionOffset: lastTypedSelectionOffset,
							noteId: lastTypedNoteId,
							selectedText: selectedText
						};
						setStorageData('.skia/last-typed.json', JSON.stringify(lastTypedData)).catch(() => { });
						break;
					}
					targetElement = targetElement.parentElement;
				}
			}
		} else if (selection && selection.isCollapsed) {

			if (selectionChangeDebounceTimer) return;

			if (hasActiveEditableCaret()) handleSelection();
			else hideFloatingButton('collapsed-selectionchange');
		}
	} catch (e) {
		console.error(`[Ceres Selection Debug] selectionchange-error | frame=${isInsideIframe ? 'child' : 'top'} | error=${e?.stack || e}`);
	}
});

// Track active input typing to pause MutationObserver
let activeInputTypingTimer = null;
let isMutationObserverPaused = false;
let activeTypingElement = null; // Track which element is being typed in


document.addEventListener('focusout', () => {
	queueMicrotask(() => {
		if (!hasActiveTextSelection() && !hasActiveEditableCaret()) hideFloatingButton('focus-left-selection');
	});
}, { capture: true });

document.addEventListener('focusin', () => {
	queueMicrotask(() => {
		if (hasActiveEditableCaret()) handleSelection();
	});
}, { capture: true });

// Track input events to capture the last element where user typed
document.addEventListener('input', (e) => {
	const target = e.target;

	// Skip sensitive fields like OTP, CVC, PIN to avoid interfering with their input handling
	if (isSensitiveInputField(target)) {

		return;
	}

	// PAUSE MUTATIONOBSERVER while typing in input fields
	// This prevents DOM manipulation callbacks from interfering with input focus
	if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {

		isMutationObserverPaused = true;
		activeTypingElement = target; // Track the element being typed in

		// Clear existing timer
		if (activeInputTypingTimer) {
			clearTimeout(activeInputTypingTimer);
		}

		// Resume after 1000ms of no typing (increased from 500ms for better stability)
		activeInputTypingTimer = setTimeout(() => {

			isMutationObserverPaused = false;
			activeTypingElement = null; // Clear the typing element
			activeInputTypingTimer = null;
		}, 1000);
	}

	// Check if this is an editable element
	const isEditable = target.tagName === 'TEXTAREA' ||
		(target.tagName === 'INPUT' && ['text', 'search', 'url', 'email', 'tel', 'password'].includes(target.type)) ||
		target.isContentEditable ||
		target.contentEditable === 'true';

	if (isEditable) {

		lastTypedElement = target;
		lastTypedTimestamp = Date.now();

		// Store selection/caret position for later restoration
		try {
			if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') {
				lastTypedSelectionOffset = {
					start: target.selectionStart,
					end: target.selectionEnd,
					textLength: target.value?.length || 0
				};
			} else {
				// For contenteditable, store character offset
				const selection = window.getSelection();
				if (selection.rangeCount > 0) {
					const range = selection.getRangeAt(0);
					// Calculate character offset from start of element
					const preCaretRange = range.cloneRange();
					preCaretRange.selectNodeContents(target);
					preCaretRange.setEnd(range.startContainer, range.startOffset);
					const startOffset = preCaretRange.toString().length;
					preCaretRange.setEnd(range.endContainer, range.endOffset);
					const endOffset = preCaretRange.toString().length;
					lastTypedSelectionOffset = {
						start: startOffset,
						end: endOffset,
						textLength: target.textContent?.length || 0
					};
				}
			}
		} catch (selErr) {
			lastTypedSelectionOffset = null;
		}

		// Extract note ID from URL (for Google Keep, etc.)
		try {
			const url = window.location.href;
			const keepNoteMatch = url.match(/#NOTE\/([^/]+)/);
			if (keepNoteMatch) {
				lastTypedNoteId = keepNoteMatch[1];
			} else {
				lastTypedNoteId = null;
			}
		} catch (e) {
			lastTypedNoteId = null;
		}

		// Store bounding rect for click simulation
		try {
			const rect = target.getBoundingClientRect();
			lastTypedElementRect = {
				top: rect.top,
				left: rect.left,
				width: rect.width,
				height: rect.height,
				// Store center point for click
				centerX: rect.left + rect.width / 2,
				centerY: rect.top + rect.height / 2
			};
		} catch (e) {
			lastTypedElementRect = null;
		}

		// Store selector for backup element lookup
		try {
			lastTypedElementSelector = buildSafeTrackedElementSelector(target);
		} catch (e) {
			lastTypedElementSelector = null;
		}

		// CROSS-FRAME SUPPORT: Persist to chrome.storage so other frames can access
		try {
			const lastTypedData = {
				selector: lastTypedElementSelector,
				rect: lastTypedElementRect,
				timestamp: lastTypedTimestamp,
				url: window.location.href,
				frameUrl: window.location.href,
				isIframe: window !== window.top,
				tagName: target.tagName,
				id: target.id || null,
				className: target.className || null,
				selectionOffset: lastTypedSelectionOffset,
				noteId: lastTypedNoteId
			};

			setStorageData('.skia/last-typed.json', JSON.stringify(lastTypedData)).catch(() => { });
		} catch (storageErr) {
			// Storage errors are not critical
		}
	}
}, { capture: true });

// Helper function to simulate click on element to restore focus
function simulateClickToFocus(element, rect) {
	if (!element) return false;

	try {
		// First try direct focus
		element.focus();

		// If element is still not focused, simulate a click
		if (document.activeElement !== element) {
			const clickX = rect ? rect.centerX : 0;
			const clickY = rect ? rect.centerY : 0;

			// Create and dispatch mousedown event
			const mousedownEvent = new MouseEvent('mousedown', {
				bubbles: true,
				cancelable: true,
				view: window,
				clientX: clickX,
				clientY: clickY
			});
			element.dispatchEvent(mousedownEvent);

			// Create and dispatch mouseup event
			const mouseupEvent = new MouseEvent('mouseup', {
				bubbles: true,
				cancelable: true,
				view: window,
				clientX: clickX,
				clientY: clickY
			});
			element.dispatchEvent(mouseupEvent);

			// Create and dispatch click event
			const clickEvent = new MouseEvent('click', {
				bubbles: true,
				cancelable: true,
				view: window,
				clientX: clickX,
				clientY: clickY
			});
			element.dispatchEvent(clickEvent);

			// Final focus attempt
			element.focus();
		}

		return document.activeElement === element || element.contains(document.activeElement);
	} catch (err) {
		console.error(`[Selection Focus] Failed to focus element: ${err?.stack || err?.message || String(err)}`);
		return false;
	}
}

// Save selection to chrome.storage for recovery (works across iframes)
function saveSelectionToLocalStorage() {
	if (!storedSelectionInfo) return;

	try {
		const backupData = {
			type: storedSelectionInfo.type,
			text: storedSelectionInfo.text,
			html: storedSelectionInfo.html,
			timestamp: Date.now(),
			mouseX: window.lastMouseX,
			mouseY: window.lastMouseY,
			url: window.location.href,
			frameUrl: window.location.href,
			isIframe: window !== window.top
		};

		// Add type-specific data
		if (storedSelectionInfo.type === 'input-textarea') {
			const elem = storedSelectionInfo.element;
			backupData.elementData = {
				tagName: elem.tagName,
				id: elem.id,
				name: elem.name,
				className: elem.className,
				type: elem.type,
				placeholder: elem.placeholder,
				start: storedSelectionInfo.start,
				end: storedSelectionInfo.end
			};
		} else if (storedSelectionInfo.type === 'contenteditable' || storedSelectionInfo.type === 'iframe') {
			const elem = storedSelectionInfo.element;
			backupData.elementData = {
				tagName: elem.tagName,
				id: elem.id,
				className: elem.className,
				contentEditable: elem.contentEditable,
				xpath: getXPath(elem)
			};
		}

		// Use unified storage adapter
		setStorageData('.skia/last-selection.json', JSON.stringify(backupData)).then(() => {
			// Verify it was saved
			getStorageData('.skia/last-selection.json').then(r => {
			});
		}).catch(error => {
		console.error(`[Selection Backup] Failed to save selection backup: ${error?.stack || error?.message || String(error)}`);
		});
	} catch (error) {

	}
}

function suppressProgrammaticSelectionTracking(reason = 'programmatic-selection', durationMs = 180) {
	const safeDuration = Math.max(0, Number(durationMs) || 0);
	suppressProgrammaticSelectionTrackingUntil = Date.now() + safeDuration;
	suppressProgrammaticSelectionTrackingReason = String(reason || 'programmatic-selection');
}

function isProgrammaticSelectionTrackingSuppressed() {
	if (Date.now() < suppressProgrammaticSelectionTrackingUntil) {
		return true;
	}

	if (suppressProgrammaticSelectionTrackingUntil !== 0) {
		suppressProgrammaticSelectionTrackingUntil = 0;
		suppressProgrammaticSelectionTrackingReason = '';
	}

	return false;
}

/**
 * Helper to find the "Deepest" focused element
 * Traverses through IFRAMES and SHADOW DOM to find where the user is actually typing.
 */
function getDeepActiveElement(root = document) {
	let element = root.activeElement;

	// If there is no active element, return the root body
	if (!element) return root.body;

	// 1. Handle Shadow DOM (common in modern web apps)
	if (element.shadowRoot && element.shadowRoot.activeElement) {
		return getDeepActiveElement(element.shadowRoot);
	}

	// 2. Handle IFRAMES
	if (element.tagName === 'IFRAME') {
		try {
			// Security Check: We can only access iframes on the same origin
			if (element.contentDocument) {
				return getDeepActiveElement(element.contentDocument);
			}
		} catch (err) {
			// If Cross-Origin restrictions block us, we must stop at the iframe itself.
			return element;
		}
	}

	// If it's not an iframe or shadow root, this is the deepest element.
	return element;
}

// Helper: Extract text from range using HTML, text, and clipboard fallbacks
// Returns object with both text and html
async function extractTextFromRange(range, targetDocument, targetWindow) {

	if (!range) return { text: '', html: '' };

	let extractedText = '';
	let extractedHtml = '';
	let selectionExtractionWinner = '';

	// Method 1: Try HTML extraction first
	if (!extractedText || extractedText.trim().length <= 1) {
		try {
			const doc = targetDocument || document;
			const container = doc.createElement('div');
			container.appendChild(range.cloneContents());
			const html = container.innerHTML;

			if (html && html.trim().length > 0) {
				extractedHtml = html;

				// Try to get text from HTML - explicit handling for <br> before getting text
				// We clone container so we don't mess up extractedHtml
				const textContainer = container.cloneNode(true);

				// Replace <br> with newlines explicitly to ensure text version has them
				const brs = textContainer.querySelectorAll('br');
				brs.forEach(br => {
					br.replaceWith('\n');
				});

				// Use innerText which handles formatting better than textContent (or fallback to textContent)
				const textFromHtml = textContainer.innerText || textContainer.textContent || '';

				if (textFromHtml && textFromHtml.trim().length > 1) {
					extractedText = textFromHtml;
					selectionExtractionWinner = 'range-clone-html';
				}
			}
		} catch (e) {
			console.error(`[Selection Extraction] Failed to extract text from cloned HTML: ${e?.stack || e?.message || String(e)}`);
		}
	}

	// Method 2: Try range.toString()
	if (!extractedText || extractedText.trim().length <= 1) {
		const text = range.toString();
		if (text && text.trim().length > 1) {
			extractedText = text;
			selectionExtractionWinner = 'range-to-string';
		}
	}

	// Method 3: Clipboard copy event as last resort
	if (!extractedText || extractedText.trim().length <= 1) {
		try {
			const clipboardData = await extractTextViaClipboard(range, targetDocument, targetWindow);
			if (clipboardData.text && clipboardData.text.trim().length > 1) {
				extractedText = clipboardData.text;
				selectionExtractionWinner = 'clipboard-fallback';
			}
			if (clipboardData.html && clipboardData.html.trim().length > 0) {
				extractedHtml = clipboardData.html;
			}
		} catch (e) {
			console.error(`[Selection Extraction] Failed to extract text via clipboard: ${e?.stack || e?.message || String(e)}`);
		}
	}

	return { text: extractedText, html: extractedHtml };
}

/**
 * Extract text using clipboard copy event
 * Returns both HTML and text, with priority to HTML
 */
async function extractTextViaClipboard(range, targetDocument, targetWindow) {
	return new Promise((resolve) => {
		try {
			let clipboardText = '';
			let clipboardHtml = '';
			const doc = targetDocument || document;
			const win = targetWindow || window;

			// Create a temporary handler for copy event
			const copyHandler = (e) => {
				try {
					if (e.clipboardData) {
						// Get both HTML and plain text from clipboard
						clipboardHtml = e.clipboardData.getData('text/html') || '';
						clipboardText = e.clipboardData.getData('text/plain') || '';
					}
				} catch (err) {
					console.error(`[Selection Extraction] Failed to read clipboard copy event: ${err?.stack || err?.message || String(err)}`);
				}
			};

			doc.addEventListener('copy', copyHandler);

			// Select the range and execute copy
			const selection = win.getSelection();
			selection.removeAllRanges();
			selection.addRange(range);

			// Execute copy command
			doc.execCommand('copy');

			// Clean up
			doc.removeEventListener('copy', copyHandler);

			setTimeout(() => {
				// Return both HTML and text
				let finalText = clipboardText;

				// If we have HTML, also extract text from it as fallback
				if (clipboardHtml && clipboardHtml.trim().length > 0) {
					try {
						const tempDiv = doc.createElement('div');
						tempDiv.innerHTML = clipboardHtml;
						const textFromHtml = tempDiv.innerText || tempDiv.textContent || '';
						if (textFromHtml && textFromHtml.trim().length > 0) {
							finalText = textFromHtml;
						}
					} catch (e) {
						// Keep clipboardText as is
					}
				}

				resolve({ text: finalText, html: clipboardHtml });
			}, 50);

		} catch (e) {
			console.error(`[Selection Extraction] Clipboard extraction failed: ${e?.stack || e?.message || String(e)}`);
			resolve({ text: '', html: '' });
		}
	});
}

function extractTextFromRangeFast(range, targetDocument = document) {
	if (!range) return { text: '', html: '' };

	let extractedText = '';
	let extractedHtml = '';

	try {
		const container = targetDocument.createElement('div');
		container.appendChild(range.cloneContents());
		extractedHtml = container.innerHTML || '';

		if (extractedHtml.trim().length > 0) {
			const textContainer = container.cloneNode(true);
			const brs = textContainer.querySelectorAll('br');
			brs.forEach(br => {
				br.replaceWith('\n');
			});
			extractedText = textContainer.innerText || textContainer.textContent || '';
		}
	} catch (_) {
		// Fall back to range.toString below.
	}

	if (!extractedText || extractedText.trim().length === 0) {
		try {
			extractedText = range.toString() || '';
		} catch (_) {
			extractedText = '';
		}
	}

	return {
		text: extractedText,
		html: extractedHtml
	};
}

// Simplified universal selection storage (pure iframe handling)
async function storeCurrentSelection(options = {}) {
	const selectionRequestId = Number.isFinite(options?.selectionRequestId) ? options.selectionRequestId : null;
	const shouldIgnoreStaleFloatingSelectionResult = () => (
		selectionRequestId !== null &&
		selectionRequestId !== latestFloatingSelectionRequestId
	);

	const selection = window.getSelection();
	const initialSelectionText = selection ? String(selection.toString() || '') : '';
	const activeEl = document.activeElement;

	// Skip sensitive fields to avoid any processing on OTP/payment inputs
	if (activeEl && isSensitiveInputField(activeEl)) {
		hideFloatingButton();
		return false;
	}

	// Ignore if interaction is with Odyssey UI elements (preserve previous selection)
	// activeEl already declared above
	if (activeEl && activeEl.closest && (
		activeEl.closest('.odyssey-floating-button')
	)) {
		return false;
	}

	const sel = window.getSelection();
	if (sel && sel.rangeCount > 0) {
		const container = sel.getRangeAt(0).commonAncestorContainer;
		const parent = container.nodeType === Node.TEXT_NODE ? container.parentElement : container;
		if (parent && parent.closest && parent.closest('.odyssey-floating-button')) {
			return false;
		}
	}

	const previousStoredSelectionInfo = storedSelectionInfo;
	storedSelectionInfo = previousStoredSelectionInfo;

	// IFRAME HANDLING: Check if active element is an iframe
	const activeElem = document.activeElement;

	if (activeElem && activeElem.tagName === 'IFRAME') {
		try {
			const iframe = activeElem;
			const iframeWindow = iframe.contentWindow;
			const iframeDocument = iframe.contentDocument || iframeWindow.document;
			const iframeSelection = iframeWindow.getSelection();

			if (iframeSelection && iframeSelection.rangeCount > 0) {
				const range = iframeSelection.getRangeAt(0).cloneRange();
				const iframeActiveElement = getDeepActiveElement(iframeDocument);
				const editableElement = findEditableAncestorInDocument(range.commonAncestorContainer, iframeDocument)
					|| findEditableAncestorInDocument(iframeActiveElement, iframeDocument)
					|| (isEditableInsertionCandidate(iframeActiveElement) ? iframeActiveElement : null);
				const isCollapsed = iframeSelection.isCollapsed || range.collapsed;
				let text = '';
				let html = '';

				if (!isCollapsed) {
					const extracted = await extractTextFromRange(range, iframeDocument, iframeWindow);
					text = extracted.text;
					html = extracted.html;
				}

				if (editableElement && (hasMinimumFloatingSelectionText(text) || isCollapsed)) {
					const nextSelectionInfo = {
						type: 'iframe',
						iframe: iframe,
						iframeWindow: iframeWindow,
						iframeDocument: iframeDocument,
						element: editableElement,
						range: range.cloneRange(),
						text,
						html,
						isEditable: true,
						hasSelection: !isCollapsed,
						isCaretOnly: isCollapsed
					};
					if (shouldIgnoreStaleFloatingSelectionResult()) {
						return false;
					}
					storedSelectionInfo = nextSelectionInfo;
					dispatchSelectionEvent();
					return true;
				}
			}

		} catch (error) {
		}
	}

	// Check if we're INSIDE an iframe
	const weAreInIframe = window !== window.top;
	if (weAreInIframe) {
		const selection = window.getSelection();

		if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
			const range = selection.getRangeAt(0).cloneRange();
			const editableElement = findEditableAncestorInDocument(range.commonAncestorContainer, document);

			// Use improved extraction with HTML and clipboard fallbacks
			// Use await if we can, but since this might be called non-async in some contexts (though it is async function), 
			// we should be careful. extractTextFromRange is async.
			const extracted = await extractTextFromRange(range, document);
			let text = extracted.text || initialSelectionText;
			let html = extracted.html;

			if (hasMinimumFloatingSelectionText(text)) {
				const nextSelectionInfo = {
					type: editableElement ? 'iframe' : 'static',
					element: editableElement || range.commonAncestorContainer.parentElement || document.body,
					range: range.cloneRange(),
					text: text,
					html: html,
					isEditable: !!editableElement,
					hasSelection: true,
					isCaretOnly: false
				};
				if (shouldIgnoreStaleFloatingSelectionResult()) {
					return false;
				}
				storedSelectionInfo = nextSelectionInfo;
				dispatchSelectionEvent();
				return true;
			}
		}
	}

	// Check for input/textarea selection or caret position for insertion
	const activeElement = document.activeElement;
	if (activeElement && (activeElement.tagName === 'TEXTAREA' ||
		(activeElement.tagName === 'INPUT' && ['text', 'search', 'url', 'email', 'tel'].includes(activeElement.type)))) {

		const start = activeElement.selectionStart;
		const end = activeElement.selectionEnd;

		if (typeof start === 'number' && typeof end === 'number' && !activeElement.disabled && !activeElement.readOnly) {
			const val = activeElement.value;
			const textVal = (start !== end && typeof val === 'string') ? val.substring(start, end) : '';

			// For Input/Textarea, HTML is just the text wrapped in a span or plain, 
			// but to satisfy "html and text" requirement, we provide a basic HTML representation.
			// Textareas preserve newlines, so we convert \n to <br> for the HTML representation.
			const htmlVal = textVal.replace(/\n/g, '<br>');

			// Store info for both selection AND just caret position
			const nextSelectionInfo = {
				type: 'input-textarea',
				element: activeElement,
				start: start,
				end: end,
				text: textVal,
				html: htmlVal,
				isEditable: true,
				hasSelection: start !== end, // Track if there's actual selection
				isCaretOnly: start === end // Just caret, no selection
			};
			if (shouldIgnoreStaleFloatingSelectionResult()) {
				return false;
			}
			if (nextSelectionInfo.hasSelection && !hasMinimumFloatingSelectionText(textVal)) {
				storedSelectionInfo = null;
				dispatchSelectionEvent();
				return false;
			}
			storedSelectionInfo = nextSelectionInfo;
			dispatchSelectionEvent();
			return true;
		}
	}

	// Check for window selection (contenteditable OR static) OR just caret in contenteditable
	if (selection.rangeCount > 0) {
		const range = selection.getRangeAt(0);
		const editableElement = findEditableAncestor(range.commonAncestorContainer);
		const isCollapsed = selection.isCollapsed;

		// Fast-path normal page selections so the floating bar can appear
		// immediately on double/triple click without waiting for slower async
		// extraction fallbacks.
		let extracted = extractTextFromRangeFast(range, document);
		if ((!extracted.text || extracted.text.trim().length === 0) && !isCollapsed) {
			extracted = await extractTextFromRange(range, document);
		}
		const text = extracted.text;
		const html = extracted.html;

		// Fallback if extraction failed but toString() works
		const plainText = text || range.toString() || initialSelectionText;
		const hasPlainTextSelection = hasMinimumFloatingSelectionText(plainText);

		// Show for text selection OR for caret in editable field
		if (hasPlainTextSelection || (isCollapsed && editableElement)) {
			const nextSelectionInfo = {
				type: editableElement ? 'contenteditable' : 'static',
				element: editableElement || range.commonAncestorContainer.parentElement,
				range: range.cloneRange(),
				text: plainText,
				html: html || plainText, // Fallback to text if HTML is empty
				isEditable: !!editableElement,
				hasSelection: hasPlainTextSelection,
				isCaretOnly: !hasPlainTextSelection && isCollapsed && !!editableElement
			};
			if (shouldIgnoreStaleFloatingSelectionResult()) {
				return false;
			}
			storedSelectionInfo = nextSelectionInfo;
			dispatchSelectionEvent();
			return true;
		}
	}

	if (shouldIgnoreStaleFloatingSelectionResult()) {
		return false;
	}

	storedSelectionInfo = null;
	dispatchSelectionEvent();
	return false;
}

function dispatchSelectionEvent() {
	document.dispatchEvent(new CustomEvent(`odyssey-selection-changed-${FLOATING_ACTION_OWNER}`, {
		detail: {
			selectionInfo: storedSelectionInfo
		}
	}));
}

// Helper function to find the nearest editable ancestor
function findEditableAncestor(node) {
	let current = node;
	if (current && current.nodeType === Node.TEXT_NODE) {
		current = current.parentElement || current.parentNode;
	}

	let fallbackEditableHost = null;

	// Traverse up the DOM tree to find an editable element
	while (current && current !== document) {
		// If it's an element node
		if (current.nodeType === Node.ELEMENT_NODE) {
			// Check if it's a textarea or input
			if (current.tagName === 'TEXTAREA' ||
				(current.tagName === 'INPUT' && (current.type === 'text' || current.type === 'search' || current.type === 'url' || current.type === 'email'))) {
				return current;
			}

			// Check if it's contenteditable
			if (isSupportedContentEditableElement(current)) {
				return current;
			}

			// Some editors expose nested descendants with inherited
			// contenteditable behavior but without an explicit attribute on the
			// exact text container that owns the selection. Keep the highest
			// editable ancestor we see as a fallback host.
			if (current.isContentEditable) {
				fallbackEditableHost = current;
			}

			// Check for popular rich text editors
			if (current.classList.contains('ql-editor') || // Quill editor
				current.classList.contains('tox-edit-area') || // TinyMCE
				current.classList.contains('cke_editable') || // CKEditor
				current.classList.contains('ProseMirror') || // ProseMirror
				current.hasAttribute('data-slate-editor')) { // Slate.js
				return current;
			}

			// Check if it's inside a known rich text editor container
			if (current.closest && (
				current.closest('.ql-container') || // Quill container
				current.closest('.tox-editor-container') || // TinyMCE container
				current.closest('.cke_contents') || // CKEditor container
				current.closest('[data-slate-editor="true"]'))) { // Slate.js container

				// Return the editor element within the container
				const editor = current.querySelector('.ql-editor, .tox-edit-area, .cke_editable, .ProseMirror, [data-slate-editor="true"]');
				if (editor) {
					return editor;
				}

				// If no specific editor found but contenteditable exists, return it
				const contentEditable = current.querySelector('[contenteditable="true"], [contenteditable="plaintext-only"]');
				if (contentEditable) {
					return contentEditable;
				}
			}
		}

		current = current.parentNode || current.host || null;
	}

	return fallbackEditableHost;
}

// Helper function to find editable ancestor in a specific document (for iframes)
function findEditableAncestorInDocument(node, doc) {
	let current = node;
	if (current && current.nodeType === Node.TEXT_NODE) {
		current = current.parentElement || current.parentNode;
	}

	let fallbackEditableHost = null;

	// Traverse up the DOM tree to find an editable element
	while (current && current !== doc) {
		// If it's an element node
		if (current.nodeType === Node.ELEMENT_NODE) {
			// Check if it's a textarea or input
			if (current.tagName === 'TEXTAREA' ||
				(current.tagName === 'INPUT' && (current.type === 'text' || current.type === 'search' || current.type === 'url' || current.type === 'email'))) {
				return current;
			}

			// Check if it's contenteditable
			if (isSupportedContentEditableElement(current)) {
				return current;
			}

			if (current.isContentEditable) {
				fallbackEditableHost = current;
			}

			// Check for popular rich text editors and generic editable elements
			if (current.classList && (
				current.classList.contains('ql-editor') ||
				current.classList.contains('tox-edit-area') ||
				current.classList.contains('cke_editable') ||
				current.classList.contains('ProseMirror') ||
				current.hasAttribute('data-slate-editor') ||
				current.getAttribute('role') === 'textbox')) {
				return current;
			}
		}

		current = current.parentNode || current.host || null;
	}

	return fallbackEditableHost;
}

// Check if element is editable
function checkEditableField(element) {
	if (!element) return false;

	// Check if element is editable
	// EXCLUDE password and sensitive fields to avoid interfering with secure inputs (like Stripe OTP)
	// We use getAttribute for autocomplete to accurately read the HTML value
	const autocomplete = element.getAttribute ? (element.getAttribute('autocomplete') || '').toLowerCase() : '';
	// Use getAttribute exclusively to avoid DOM clobbering (e.g. element.name returning a child node)
	const id = element.getAttribute ? (element.getAttribute('id') || '').toLowerCase() : '';
	const name = element.getAttribute ? (element.getAttribute('name') || '').toLowerCase() : '';

	const isSensitive = element.type === 'password' ||
		(autocomplete.includes('otp') || autocomplete.includes('one-time-code')) ||
		(id.includes('otp') || id.includes('cvc') || id.includes('cvv')) ||
		(name.includes('otp') || name.includes('cvc') || name.includes('cvv'));

	if (isSensitive) return false;

	const isInput = element.tagName === 'INPUT' && ['text', 'search', 'url', 'email', 'tel'].includes(element.type);
	const isTextarea = element.tagName === 'TEXTAREA';
	const isContentEditable = isSupportedContentEditableElement(element);

	return isInput || isTextarea || isContentEditable;
}

async function updateFloatingToolbarSetting() {
	selectionFloatingToolbarDisabled = isSelectionToolbarBlocked() || String(await getStorageData(SELECTION_FLOATING_TOOLBAR_DISABLED_KEY) || '').trim() === '1';
	if (selectionFloatingToolbarDisabled) {
		if (activeReading) {
			getSkiaSpeechController().stop('listen');
			activeReading?.finish();
		}
		hideFloatingButton('disabled-in-settings');
	}
	else {
		initializeSelectionToolbar();
		if (hasActiveTextSelection() || hasActiveEditableCaret()) handleSelection();
	}
}

async function initializeFloatingToolbars() {
	if (isSelectionToolbarBlocked()) return;
	await uiLanguageReady;
	setupVirtualClickHandler();
	await updateFloatingToolbarSetting();
}

uiLanguageEvents.addEventListener('change', () => {
	if (!floatingButton || selectionFloatingToolbarDisabled) return;
	stopTranslateLabelDetection();
	for (const link of floatingButton.querySelectorAll(OWN_FLOATING_ACTIONS)) {
		if (link.classList.contains('odyssey-copy-link')) link.title = uiMessage('copySelection');
		if (link.classList.contains(ODYSSEY_LISTEN_LINK_CLASS)) {
			link.title = uiMessage('readSelection');
			link.innerText = activeReading ? stopLabel : listenLabel;
		}
		if (link.classList.contains('odyssey-transcript-link')) {
			link.title = uiMessage('dictate');
			if (!activeDictation) link.innerText = DICTATE_DEFAULT_LABEL;
		}
		if (link.classList.contains('odyssey-spell-check-link') && !link.dataset.selectionActionPending) {
			link.title = uiMessage('checkSelection');
			link.innerText = '🍃 ' + uiMessage('spellCheck');
		}
		if (link.classList.contains('odyssey-translate-link') && !activeTranslateLink) {
			link.title = uiMessage('translateSelection');
			link.innerText = FLOATING_TRANSLATE_DEFAULT_LABEL;
			scheduleTranslateLabelDetection(link, lastStoredText, link.style.display !== 'none');
		}
		if (link.classList.contains(ODYSSEY_TRANSLATED_LISTEN_LINK_CLASS)) void syncTranslatedListenLinkContent(link);
	}
	if (document.hasFocus() && storedSelectionInfo) void updateSelectionContextMenu(storedSelectionInfo);
});

chrome.storage.onChanged.addListener(changes => {
	if (changes[SELECTION_FLOATING_TOOLBAR_DISABLED_KEY] || changes['--sync-tmp-fallback:' + SELECTION_FLOATING_TOOLBAR_DISABLED_KEY]) {
		void updateFloatingToolbarSetting();
	}
});
window.addEventListener('storage', event => {
	if (event.key === SELECTION_FLOATING_TOOLBAR_DISABLED_KEY) void updateFloatingToolbarSetting();
});
if (document.readyState === 'loading') {
	document.addEventListener('DOMContentLoaded', () => { void initializeFloatingToolbars(); });
} else {
	void initializeFloatingToolbars();
}
