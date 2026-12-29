
const installDictateButton = document.getElementById('install-astra-dictate');
const installDictateLabel = installDictateButton.querySelector('.install-app-label');
if (window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true) installDictateLabel.textContent = 'Installed';
let pendingInstallPrompt = null;

window.addEventListener('beforeinstallprompt', event => {
	event.preventDefault();
	pendingInstallPrompt = event;
	installDictateLabel.textContent = 'Install App';
	installDictateButton.disabled = false;
});

installDictateButton.addEventListener('click', async () => {
	if (!pendingInstallPrompt) return;
	const installPrompt = pendingInstallPrompt;
	pendingInstallPrompt = null;
	installDictateButton.disabled = true;
	installDictateLabel.textContent = 'Please wait...';
	try {
		await installPrompt.prompt();
		await installPrompt.userChoice;
	} catch (error) {
		console.warn(`Unable to open the installation prompt: ${error.message}`);
	} finally {
		if (installDictateLabel.textContent === 'Please wait...') installDictateLabel.textContent = 'Install App';
	}
});

window.addEventListener('appinstalled', () => {
	pendingInstallPrompt = null;
	installDictateButton.disabled = true;
	installDictateLabel.textContent = 'Installed';
	const menu = document.getElementById('nav');
	if (menu.classList.contains('open')) {
		setTimeout(() => {
			if (menu.classList.contains('open')) document.getElementById('menux').click();
		}, 1000);
	}
});



function getEnvironment() {
	// Check if Chrome extension
	// Regular web environment
	return 'web';
}

function isBrowserRuntimeForVisibility() {
	const protocol = String(window.location.protocol || '').toLowerCase();
	return protocol === 'http:' || protocol === 'https:' || protocol === 'file:';
}


function applyRuntimeVisibility() {
	const isBrowserRuntime = isBrowserRuntimeForVisibility();
	const isChromeExtension = getEnvironment() === 'chrome';
	const isMobileBrowser = isBrowserRuntime && window.matchMedia('(max-width: 899px)').matches;

	document.querySelectorAll(
		'.not-in-browser, .only-in-browser, .not-in-chrome-extension, .only-on-chrome-extension, .only-in-chrome-extension, .not-in-mobile-browser'
	).forEach((element) => {
		const shouldHide =
			(element.classList.contains('not-in-browser') && isBrowserRuntime) ||
			(element.classList.contains('only-in-browser') && !isBrowserRuntime) ||
			(element.classList.contains('not-in-chrome-extension') && isChromeExtension) ||
			((element.classList.contains('only-on-chrome-extension') || element.classList.contains('only-in-chrome-extension')) && !isChromeExtension) ||
			(element.classList.contains('not-in-mobile-browser') && isMobileBrowser);

		element.style.display = shouldHide ? 'none' : '';
	});
}

window.addEventListener('load', applyRuntimeVisibility);
window.addEventListener('resize', applyRuntimeVisibility);

window.addEventListener('load', () => {
	const menuButton = document.getElementById('menud');
	const closeButton = document.getElementById('menux');
	const menu = document.getElementById('nav');
	menuButton.addEventListener('click', () => {
		closeAllModalsAndResetButtons(true);
		open_menu_new();
		menu.classList.add('open');
		menuButton.setAttribute('aria-expanded', 'true');
		closeButton.focus({ preventScroll: true });
	});
	closeButton.addEventListener('click', () => {
		closeAllModalsAndResetButtons();
		menuButton.focus({ preventScroll: true });
	});
	document.getElementById('mobile-block').addEventListener('click', () => {
		closeAllModalsAndResetButtons();
		menuButton.focus({ preventScroll: true });
	});
	document.addEventListener('keydown', event => {
		if (event.key === 'Escape' && isPanelOpen(menu)) {
			closeAllModalsAndResetButtons();
			menuButton.focus({ preventScroll: true });
		}
	});
});

function setSidebarFeedbackContainer(containerId, text = '') {
	const container = document.getElementById(containerId);
	if (!container) return;

	const textElement = container.querySelector('.text');
	if (textElement) textElement.textContent = String(text || '');

	container.classList.remove('collapsed');
	container.classList.add('expanded');
}

function clearSidebarFeedbackContainer(containerId) {
	const container = document.getElementById(containerId);
	if (!container) return;

	container.classList.remove('expanded');
	container.classList.add('collapsed');

	const textElement = container.querySelector('.text');
	if (textElement) textElement.textContent = '';
}

function formatSidebarFeedbackProgress(progress = 0) {
	const numericProgress = Number(progress);
	const safeProgress = Math.max(0, Math.min(100, Number.isFinite(numericProgress) ? numericProgress : 0));
	return safeProgress.toFixed(2);
}

function appendSidebarStreamingChunk(chunk = '') {
	const container = document.getElementById('streaming-container');
	if (!container) return;

	const textElement = container.querySelector('.text');
	const currentText = String(textElement?.textContent || '');
	setSidebarFeedbackContainer('streaming-container', `${currentText}${String(chunk || '')}`);
}

function getOpenPanels() {
	return [
		document.getElementById('connect-panel'),
		document.getElementById('settingsdiv')
	].filter(Boolean);
}

function isPanelOpen(panel) {
	return panel.style.display === 'block' || panel.classList.contains('open');
}

function closeSettingsPanelUI() {
	const settingsDiv = document.getElementById('settingsdiv');
	const settingsButton = document.getElementById('settings-button');
	if (!settingsDiv || settingsDiv.style.display !== 'block') {
		return false;
	}

	settingsDiv.style.display = 'none';
	settingsDiv.classList.remove('open');
	if (settingsButton) {
		settingsButton.innerHTML = '⚙️ <span class="desktop">Settings</span>';
	}
	return true;
}

// Settings panel
window.addEventListener("load", function () {
	const settingsButton = document.getElementById('settings-button');
	const settingsDiv = document.getElementById('settingsdiv');

	if (settingsButton && settingsDiv) {
		settingsButton.addEventListener('click', async function (e) {
			e.preventDefault();

			if (settingsDiv.style.display === 'block') {
				closeSettingsPanelUI();
			} else {
				openSettingsPanelUI();
			}
		});

		document.addEventListener('keydown', function (event) {
			if (event.key === 'Escape') {
				closeSettingsPanelUI();
			}
		});
	}
});

function update_chat_loading(loading = false) {
	const sendButton = document.getElementById('send-button');
	const inputContainer = document.getElementById('chat-input-container');
	sendButton.disabled = loading;
	inputContainer.classList.toggle('loading', loading);
}

function setProgressPanelState(containerId, text = '', expanded = false) {
	const container = document.getElementById(containerId);
	if (!container) {
		return;
	}

	const textSpan = container.querySelector('.text');
	if (textSpan) {
		textSpan.textContent = String(text || '');
	}

	container.classList.toggle('expanded', expanded);
	container.classList.toggle('collapsed', !expanded);
}

function showOcrProcessingStatus(text = '') {
	setProgressPanelState('processing-container', text, true);
}

function hideOcrProcessingStatus() {
	setProgressPanelState('processing-container', '', false);
}

function showOcrDownloadStatus(text = '') {
	setProgressPanelState('download-container', text, true);
}

function hideOcrDownloadStatus() {
	setProgressPanelState('download-container', '', false);
}

window.showOcrProcessingStatus = showOcrProcessingStatus;
window.hideOcrProcessingStatus = hideOcrProcessingStatus;
window.showOcrDownloadStatus = showOcrDownloadStatus;
window.hideOcrDownloadStatus = hideOcrDownloadStatus;

// Function to detect operating system from user agent
function detectOperatingSystem() {
	const userAgent = navigator.userAgent;
	const platform = navigator.platform;

	if (userAgent.includes('Windows NT 10.0')) return 'Windows 10/11';
	if (userAgent.includes('Windows NT 6.3')) return 'Windows 8.1';
	if (userAgent.includes('Windows NT 6.2')) return 'Windows 8';
	if (userAgent.includes('Windows NT 6.1')) return 'Windows 7';
	if (userAgent.includes('Windows NT')) return 'Windows';
	if (userAgent.includes('Mac OS X')) {
		const match = userAgent.match(/Mac OS X (\d+[._]\d+[._]?\d*)/);
		if (match) {
			const version = match[1].replace(/_/g, '.');
			return `macOS ${version}`;
		}
		return 'macOS';
	}
	if (userAgent.includes('Linux')) {
		if (userAgent.includes('Android')) {
			const match = userAgent.match(/Android (\d+\.?\d*)/);
			return match ? `Android ${match[1]}` : 'Android';
		}
		if (userAgent.includes('Ubuntu')) return 'Ubuntu Linux';
		return 'Linux';
	}
	if (userAgent.includes('iPhone OS') || userAgent.includes('iOS')) {
		const match = userAgent.match(/OS (\d+[._]\d+[._]?\d*)/);
		if (match) {
			const version = match[1].replace(/_/g, '.');
			return `iOS ${version}`;
		}
		return 'iOS';
	}
	if (userAgent.includes('CrOS')) return 'Chrome OS';
	if (platform.includes('Win')) return 'Windows';
	if (platform.includes('Mac')) return 'macOS';
	if (platform.includes('Linux')) return 'Linux';

	return 'Unknown OS';
}

// Textarea auto-resize
function resizeTextarea3() {

	// Always get the fresh element from the DOM using id=user-input, never use cached/stale references
	const element = document.getElementById("user-input");
	if (!element) {
		return;
	}

	// Check if element or its container is hidden/collapsed (sidebar hidden bug)
	// When sidebar is hidden, offsetWidth can be 0 or very small, causing incorrect scrollHeight
	const elementWidth = element.offsetWidth;

	if (elementWidth < 50) {
		// Element is likely in a hidden/collapsed container, skip resize
		return;
	}

	// Count the actual text content (excluding HTML tags)
	const textContent = element.textContent || '';
	const characterCount = textContent.length;

	// If less than 2 characters, don't resize - just use minimum height
	if (characterCount < 2) {
		element.style.height = '23px';
		element.style.overflowY = 'hidden';
		return;
	}

	const MIN_HEIGHT = 23; // Minimum height matching CSS min-height

	// Temporarily set height to 0 to get accurate scrollHeight measurement
	// Using 'auto' can cause issues with contenteditable divs
	element.style.height = '0';

	// Calculate content height based on current scrollHeight
	const contentHeight = element.scrollHeight;

	// Apply the full content height so the composer always grows with its text.
	const newHeight = Math.max(MIN_HEIGHT, contentHeight);
	element.style.height = newHeight + 'px';

	element.style.overflowY = 'hidden';
}

// Listen for input events
document.addEventListener("DOMContentLoaded", () => {
	const userInput = document.getElementById("user-input");
	userInput?.addEventListener("input", () => resizeTextarea3());
});

document.addEventListener("DOMContentLoaded", function () {
	const userInput = document.getElementById("user-input");
	if (!userInput) return;

	userInput.addEventListener('drop', event => event.preventDefault());
	userInput.addEventListener("paste", function (e) {
		const clipboardData = e.clipboardData || window.clipboardData;
		if (!clipboardData) return;

		e.preventDefault();
		const pastedText = clipboardData.getData('text/plain');
		if (!pastedText) return;

		e.preventDefault();

		userInput.focus();
		userInput.appendChild(document.createTextNode(pastedText));

		const range = document.createRange();
		const selection = window.getSelection();
		range.selectNodeContents(userInput);
		range.collapse(false);
		selection.removeAllRanges();
		selection.addRange(range);

		userInput.dispatchEvent(new Event('input', { bubbles: true }));
		resizeTextarea3();
	});
});

// Utility function to close all modals and reset their buttons
function closeAllModalsAndResetButtons() {
	close_menu_new();
	document.getElementById('nav').classList.remove('open');
	document.getElementById('menud').setAttribute('aria-expanded', 'false');
	// Modals
	const modals = [
		document.getElementById('connect-panel'),
		document.getElementById('settingsdiv')
	];
	modals.forEach(div => {
		if (div) {
			div.style.display = 'none';
			div.classList.remove('open');
		}
	});

	// Buttons
	const settingsButton = document.getElementById('settings-button');
	if (settingsButton) settingsButton.innerHTML = '⚙️ <span class="desktop">Settings</span>';

}

// Voice input language
const DEFAULT_LANGUAGE_STORAGE_KEY = 'speak-leaf:.skia/language.txt';
async function initializeDefaultLanguageSetting() {
	const chatLanguageSelect = document.getElementById('chat-language');
	if (!chatLanguageSelect) {
		return;
	}

	try {
		const storedLanguage = (localStorage.getItem(DEFAULT_LANGUAGE_STORAGE_KEY) || '').trim();
		if (storedLanguage && Array.from(chatLanguageSelect.options).some((option) => option.value === storedLanguage)) {
			chatLanguageSelect.value = storedLanguage;
		} else if (!storedLanguage) {
			chatLanguageSelect.value = 'auto';
			localStorage.setItem(DEFAULT_LANGUAGE_STORAGE_KEY, 'auto');
		} else {
			chatLanguageSelect.value = 'auto';
		}
	} catch (error) {
		console.error('[View] Failed to load default chat language:', error?.message || error);
	}

	chatLanguageSelect.addEventListener('change', () => {
		saveDefaultLanguagePreference().catch(err => console.error('[View] Failed to save default language preference:', err?.message || err));
	});
}

async function saveDefaultLanguagePreference() {
	const chatLanguageSelect = document.getElementById('chat-language');
	if (!chatLanguageSelect) {
		return;
	}

	const selectedLanguage = String(chatLanguageSelect.value || '').trim();
	const safeLanguage = Array.from(chatLanguageSelect.options).some((option) => option.value === selectedLanguage) ? selectedLanguage : 'auto';
	if (safeLanguage !== selectedLanguage) {
		chatLanguageSelect.value = safeLanguage;
	}

	localStorage.setItem(DEFAULT_LANGUAGE_STORAGE_KEY, safeLanguage);
	console.log(`[View] setting-changed | setting=language | value=${safeLanguage}`);
}

document.addEventListener('DOMContentLoaded', initializeDefaultLanguageSetting);

function isUserInputEffectivelyEmpty(element) {
	if (!element) {
		return true;
	}

	const invisibleCharsRegex = /[\u200B\u200C\u200D\uFEFF\u00A0\u2060\u180E\u2000-\u200A\u202F\u205F\u3000]/g;
	const text = String(element.textContent || '')
		.replace(invisibleCharsRegex, '')
		.trim();
	const placeholder = String(element.dataset.placeholder || '').trim();

	if (placeholder && text === placeholder && element.querySelectorAll('.tool-command-tag, .slash-command-chip').length === 0) {
		return true;
	}

	if (text !== '') {
		return false;
	}

	const normalizedHtml = String(element.innerHTML || '')
		.replace(/&nbsp;/gi, '')
		.replace(invisibleCharsRegex, '')
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/\s+/g, '')
		.toLowerCase();

	if (normalizedHtml === '') {
		return true;
	}

	const strippedHtml = normalizedHtml
		.replace(/<br\s*\/?>/g, '')
		.replace(/<(div|p)><\/\1>/g, '')
		.replace(/<(div|p)><br><\/\1>/g, '');

	return strippedHtml === '';
}

function syncUserInputPlaceholderState(element = document.getElementById('user-input')) {
	if (!element) {
		return true;
	}

	const placeholder = String(element.dataset.placeholder || '').trim();
	if (placeholder && String(element.textContent || '').trim() === placeholder && element.querySelectorAll('.tool-command-tag, .slash-command-chip').length === 0) {
		element.replaceChildren();
	}

	const shouldShowPlaceholder = isUserInputEffectivelyEmpty(element);
	element.classList.toggle('empty', shouldShowPlaceholder);
	return shouldShowPlaceholder;
}

if (typeof window !== 'undefined') {
	window.isUserInputEffectivelyEmpty = isUserInputEffectivelyEmpty;
	window.syncUserInputPlaceholderState = syncUserInputPlaceholderState;
}

/**
 * Manages placeholder text for contenteditable div elements.
 * Since contenteditable doesn't support native placeholder attribute,
 * this implements a custom placeholder using CSS and JavaScript.
 */
function initContentEditablePlaceholder() {
	['user-input'].forEach((inputId) => {
		const userInput = document.getElementById(inputId);
		if (!userInput) {
			return;
		}

		const updatePlaceholder = () => syncUserInputPlaceholderState(userInput);

		if (!userInput.__placeholderHandlersBound) {
			userInput.addEventListener('input', updatePlaceholder);
			userInput.addEventListener('focus', updatePlaceholder);
			userInput.addEventListener('blur', updatePlaceholder);
			userInput.addEventListener('paste', () => {
				setTimeout(updatePlaceholder, 0);
			});
			userInput.__placeholderHandlersBound = true;
		}

		if (userInput.__placeholderObserver) {
			userInput.__placeholderObserver.disconnect();
		}

		userInput.__placeholderObserver = new MutationObserver(() => {
			updatePlaceholder();
		});

		userInput.__placeholderObserver.observe(userInput, {
			childList: true,
			subtree: true,
			characterData: true
		});

		updatePlaceholder();
		setTimeout(updatePlaceholder, 0);
	});
}

// Initialize on page load
window.addEventListener('load', initContentEditablePlaceholder);



function isChromeExtension() { return false; }

function openSettingsPanelUI() {
	const settingsDiv = document.getElementById('settingsdiv');
	const settingsButton = document.getElementById('settings-button');

	if (settingsDiv && settingsButton) {
		if (isPanelOpen(settingsDiv)) return;
		console.log('[View] settings-open');
		closeAllModalsAndResetButtons(true);
		settingsDiv.style.display = 'block';
		settingsDiv.classList.add('open');
		settingsButton.innerHTML = '❌ <span class="desktop">Close</span>';
		return true;
	}

	return false;
}

window.addEventListener('load', function () {
	const openTarget = new URLSearchParams(window.location.search).get('open');
	if (openTarget !== 'settings') {
		return;
	}

	openSettingsPanelUI();
	const url = new URL(window.location.href);
	url.searchParams.delete('open');
	window.history.replaceState({}, '', url.toString());
});

/**
 * Setup close buttons for error overlays.
 */
function setupCloseErrorPopup() {
	const closeButtons = document.querySelectorAll('#nice-msg-screen .close-popup');

	closeButtons.forEach(closeButton => {
		closeButton.addEventListener('click', function (e) {
			e.preventDefault();
			e.stopPropagation();

			const parentScreen = this.closest('#nice-msg-screen');
			if (parentScreen) {
				parentScreen.style.display = 'none';
			}

		});
	});
}

window.addEventListener('load', function () {
	setupCloseErrorPopup();
});

/**
 * Patch: Clean up user input if it contains only whitespace or line endings
 * This ensures the input matches the empty CSS classes when there's no actual content
 */
function cleanupUserInputWhitespace() {
	const userInput = document.getElementById('user-input');
	if (!userInput) return;

	// Get the text content and check if it's only whitespace/line endings
	const textContent = userInput.textContent || '';

	// Remove invisible characters:
	// \u200B - Zero-width space
	// \u200C - Zero-width non-joiner
	// \u200D - Zero-width joiner
	// \uFEFF - Byte order mark / Zero-width no-break space
	// \u00A0 - Non-breaking space
	// \u2060 - Word joiner
	// \u180E - Mongolian vowel separator
	// \u2000-\u200A - Various width spaces
	// \u202F - Narrow no-break space
	// \u205F - Medium mathematical space
	// \u3000 - Ideographic space
	const cleanedContent = textContent
		.replace(/[\u200B\u200C\u200D\uFEFF\u00A0\u2060\u180E\u2000-\u200A\u202F\u205F\u3000]/g, '')
		.trim();

	// If the content is empty after trimming and removing invisible chars, clear the innerHTML completely
	if (cleanedContent === '') {
		userInput.innerHTML = '';
	}
}
window.addEventListener('load', function () {
	cleanupUserInputWhitespace();
});

// Fire cleanup on input events (typing, backspace, delete, etc.)
document.addEventListener('DOMContentLoaded', function () {
	const userInput = document.getElementById('user-input');
	if (userInput) {
		// Fire on input event (includes typing, backspace, paste, etc.)
		userInput.addEventListener('input', function () {
			cleanupUserInputWhitespace();
		});

		// Also fire on keyup to catch backspace and delete
		userInput.addEventListener('keyup', function () {
			cleanupUserInputWhitespace();
		});
	}
});

// Smart UI update: Reload storage only when user returns to the page
window.addEventListener('load', function () {
	// 1. When tab/page becomes visible
	document.addEventListener('visibilitychange', async () => {
		if (document.visibilityState === 'visible') {
		}
	});
});

// Keep the back button usable for settings.
// When either layer opens, add #open without reloading; when back removes #open,
// close the layer instead of leaving the page.
window.addEventListener('load', function () {
	const watchedLayers = getOpenPanels();

	if (watchedLayers.length === 0) {
		return;
	}

	let syncingLayerHash = false;

	function isLayerOpen(layer) {
		if (!layer) {
			return false;
		}

		const openClasses = ['open', 'opened', 'active', 'show', 'visible', 'is-open'];
		const hasOpenClass = openClasses.some((className) => layer.classList.contains(className));
		return hasOpenClass || window.getComputedStyle(layer).display !== 'none';
	}

	function hasOpenLayer() {
		return watchedLayers.some(isLayerOpen);
	}

	function setOpenLayerHash(shouldBeOpen) {
		if (!window.history || typeof history.pushState !== 'function') {
			return;
		}

		const nextUrl = new URL(window.location.href);
		nextUrl.hash = shouldBeOpen ? 'open' : '';

		if (nextUrl.toString() !== window.location.href) {
			if (shouldBeOpen) {
				history.pushState(history.state, '', nextUrl.toString());
			} else {
				history.replaceState(history.state, '', nextUrl.toString());
			}
		}
	}

	function syncOpenLayerHash() {
		if (syncingLayerHash) {
			return;
		}

		syncingLayerHash = true;
		try {
			if (hasOpenLayer()) {
				if (window.location.hash !== '#open') {
					setOpenLayerHash(true);
				}
			} else if (window.location.hash === '#open') {
				setOpenLayerHash(false);
			}
		} finally {
			syncingLayerHash = false;
		}
	}

	const observer = new MutationObserver(syncOpenLayerHash);
	watchedLayers.forEach((layer) => {
		observer.observe(layer, {
			attributes: true,
			attributeFilter: ['style', 'class']
		});
	});

	window.addEventListener('popstate', function () {
		if (window.location.hash !== '#open' && hasOpenLayer()) {
			closeAllModalsAndResetButtons();
		}
	});

	syncOpenLayerHash();
});

window.addEventListener('load', () => {
	console.log(`[View] ready | environment=${getEnvironment()}`);
});

