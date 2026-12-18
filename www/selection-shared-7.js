const DOMNode = (typeof window !== 'undefined' && window.Node) ? window.Node : globalThis.Node;

// Helper: Generate XPath for an element
function getXPath(element) {
	if (element.id) {
		return `//*[@id="${element.id}"]`;
	}

	const parts = [];
	while (element && element.nodeType === DOMNode.ELEMENT_NODE) {
		let index = 0;
		let sibling = element.previousSibling;

		while (sibling) {
			if (sibling.nodeType === DOMNode.ELEMENT_NODE && sibling.nodeName === element.nodeName) {
				index++;
			}
			sibling = sibling.previousSibling;
		}

		const tagName = element.nodeName.toLowerCase();
		const pathIndex = index > 0 ? `[${index + 1}]` : '';
		parts.unshift(tagName + pathIndex);

		element = element.parentNode;
	}

	return parts.length ? '/' + parts.join('/') : '';
}

function normalizeLanguageCode(languageCode) {
	const raw = String(languageCode || '').trim();
	if (!raw) return '';

	const parts = raw.replace('_', '-').split('-').filter(Boolean);
	if (parts.length === 0) return '';

	const [primary, ...rest] = parts;
	const normalizedPrimary = primary.toLowerCase();
	const normalizedRest = rest.map(part => {
		if (part.length === 2) return part.toUpperCase();
		if (part.length === 4) return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
		return part;
	});

	return [normalizedPrimary, ...normalizedRest].join('-');
}

function getPrimaryLanguageCode(languageCode) {
	return normalizeLanguageCode(languageCode).split('-')[0] || '';
}

async function getUserPreferredLanguage() {
	let userLanguage = 'en-US';
	try {
		const chatLanguage = await getStorageData('.skia/language.txt');

		if (chatLanguage && chatLanguage !== 'auto') {
			userLanguage = chatLanguage;
		} else {
			userLanguage = navigator.language || 'en-US';
		}
	} catch (storageError) {
		userLanguage = navigator.language || 'en-US';
	}

	userLanguage = normalizeLanguageCode(userLanguage) || 'en-US';

	return { code: userLanguage };
}

function getLanguageDisplayName(languageCode, displayLocale = 'en') {
	const normalizedCode = normalizeLanguageCode(languageCode) || 'en-US';
	const normalizedLocale = normalizeLanguageCode(displayLocale) || 'en';
	const primaryCode = getPrimaryLanguageCode(normalizedCode) || 'en';

	try {
		if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
			const displayNames = new Intl.DisplayNames([normalizedLocale], { type: 'language' });
			const resolvedName = displayNames.of(primaryCode);
			if (resolvedName && String(resolvedName).trim()) {
				const trimmedName = String(resolvedName).trim();
				return trimmedName.charAt(0).toUpperCase() + trimmedName.slice(1);
			}
		}
	} catch (_) {
		// Ignore DisplayNames failures and fall back to code formatting.
	}

	return primaryCode.charAt(0).toUpperCase() + primaryCode.slice(1);
}
let languageDetectorInstance = null;
let languageDetectorCreatePromise = null;

function emitLanguageDetectorProgress(status, progress = null) {
	try {
		if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
			window.dispatchEvent(new CustomEvent('skia-language-detector-progress', {
				detail: {
					status,
					progress: Number.isFinite(progress) ? progress : null
				}
			}));
		}
	} catch (_) {
		// Ignore detector progress UI dispatch failures
	}
}

function normalizeLanguageDetectorDownloadProgress(loaded, total) {
	const loadedValue = Number(loaded);
	const totalValue = Number(total);

	if (Number.isFinite(loadedValue) && Number.isFinite(totalValue) && totalValue > 0) {
		return Math.max(0, Math.min(100, (loadedValue / totalValue) * 100));
	}

	if (Number.isFinite(loadedValue)) {
		if (loadedValue >= 0 && loadedValue <= 1) {
			return Math.max(0, Math.min(100, loadedValue * 100));
		}
		return Math.max(0, Math.min(100, loadedValue));
	}

	return 0;
}

function normalizeDetectedLanguageCode(languageCode) {
	const raw = String(languageCode || '').trim();
	if (!raw) return '';

	const parts = raw.replace('_', '-').split('-').filter(Boolean);
	if (parts.length === 0) return '';

	const [primary, ...rest] = parts;
	const normalizedPrimary = primary.toLowerCase();
	const normalizedRest = rest.map(part => {
		if (part.length === 4) {
			return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
		}
		if (part.length === 2) {
			return part.toUpperCase();
		}
		return part;
	});

	return [normalizedPrimary, ...normalizedRest].join('-');
}

function detectLanguageFromStrongScriptSignals(text) {
	if (!text) return '';

	if (/\p{Script=Greek}/u.test(text)) {
		return 'el';
	}
	if (/[\u0590-\u05FF]/.test(text)) {
		return 'he';
	}
	if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(text)) {
		return 'ja';
	}
	if (/[\u4e00-\u9fff]/.test(text)) {
		return 'zh';
	}
	if (/(?:^|[^\p{L}])(?:съм|сме|сте|това|тези|също|защото|какво|който|която|които|няма|български)(?=$|[^\p{L}])/iu.test(text)) {
		return 'bg';
	}

	return '';
}

async function ensureLanguageDetectorReady() {
	if (languageDetectorInstance) {
		return languageDetectorInstance;
	}

	if (languageDetectorCreatePromise) {
		return languageDetectorCreatePromise;
	}

	if (typeof LanguageDetector === 'undefined' || typeof LanguageDetector.create !== 'function') {
		return null;
	}

	languageDetectorCreatePromise = (async () => {
		let shouldShowDownloadToast = false;

		try {
			if (typeof LanguageDetector.availability === 'function') {
				const availability = await LanguageDetector.availability();

				if (availability === 'unavailable' || availability === 'no') {
					return null;
				}

				if (availability === 'downloadable' || availability === 'downloading' || availability === 'after-download') {
					shouldShowDownloadToast = true;
				}
			}

			const createOptions = shouldShowDownloadToast
				? {
					monitor(m) {
						m.addEventListener('downloadprogress', (e) => {
							emitLanguageDetectorProgress(
								'downloading',
								normalizeLanguageDetectorDownloadProgress(e?.loaded, e?.total)
							);
						});
					}
				}
				: undefined;

			languageDetectorInstance = await LanguageDetector.create(createOptions);
			return languageDetectorInstance;
		} finally {
			languageDetectorCreatePromise = null;
		}
	})();

	return languageDetectorCreatePromise;
}

async function detectLanguage(text) {
	const originalText = String(text || '');
	text = originalText.trim();


	if (!text) {
		return 'en';
	}

	// Let's not touch this function again to make it override the built-in
	// LanguageDetector of Google/Chrome. We trust it and it's better
	// than our own heuristics, so when it gives a result, that's the source of truth.
	//
	// Our patterns exist only as a fallback when the built-in detector
	// is missing, crashes, or returns no result. They never "correct" a valid
	// result from the Google detector.
	try {
		if (typeof LanguageDetector !== 'undefined' && LanguageDetector.create) {
			const detector = await ensureLanguageDetectorReady();
			if (detector) {
				const results = await languageDetectorInstance.detect(text);

				if (results && results.length > 0) {
					const aiDetectedLanguage = normalizeDetectedLanguageCode(results[0].detectedLanguage) || 'en';
					return aiDetectedLanguage;
				} else {
					console.warn('[Tab Shared] No results from AI detector');
				}
			}
		} else {
			console.warn('[Tab Shared] LanguageDetector API not found in this environment');
		}
	} catch (e) {
			console.warn(`[LanguageDetector] Detection failed, falling back to regex detection: ${e?.stack || e?.message || String(e)}`);
		// Silently fall back to regex detection
	}

	// Fallback only: this branch is for when the built-in Google/Chrome detector
	// could not be used successfully. These heuristics are intentionally secondary.
	const scriptLanguage = detectLanguageFromStrongScriptSignals(text);
	if (scriptLanguage) return scriptLanguage;

	const lower = text.toLowerCase();
	// Check distinctive letters before accents shared by several languages.
	if (/[őű]/.test(lower)) return 'hu';
	if (/[ășşțţ]/.test(lower) && !/[ğış]/.test(lower)) return 'ro';
	if (/[ğıİş]/.test(text)) return 'tr';
	if (/[ãõ]/.test(lower)) return 'pt';
	if (/[æøå]/.test(lower)) return 'da';

	let fallbackLanguage = 'en';
	let fallbackReason = 'default-english-fallback';
	let fallbackPattern = '';

	// English (Strong indicators - check first to prevent false French/Spanish detection)
	// Using very common English words that are rare in Romance languages
	if (/\b(the|this|that|these|those|what|which|who|where|when|how|why|will|would|should|could|can|must|have|has|had|with|from|about|into|through|during|before|after|above|below|between|among)\b/.test(lower)) {
		fallbackLanguage = 'en';
		fallbackReason = 'english-keywords';
		fallbackPattern = '\\b(the|this|that|...)\\b';
	} else if (/[ñ¡¿]/.test(text) || /\b(el|la|los|las|un|una|es|son|pero|por|para|como|está|están)\b/.test(lower)) {
		// Spanish (distinctive characters or common words)
		fallbackLanguage = 'es';
		fallbackReason = 'spanish-characters-or-keywords';
		fallbackPattern = '[ñ¡¿] || \\b(el|la|los|...)\\b';
	} else if (/[éèêëàâîïôûç]/.test(text)) {
		// French (distinctive characters FIRST, then common words)
		fallbackLanguage = 'fr';
		fallbackReason = 'french-diacritics';
		fallbackPattern = '[éèêëàâîïôûç]';
	} else if (/\b(le|la|les|un|une|des|est|sont|mais|pour|avec|dans|sur|qui|que|dont|où)\b/.test(lower) && !/\b(the|this|that|will|can)\b/.test(lower)) {
		// French words only if accents not found (more restrictive to avoid false positives)
		fallbackLanguage = 'fr';
		fallbackReason = 'french-keywords';
		fallbackPattern = '\\b(le|la|les|...)\\b && !english-keywords';
	} else if (/[ãõáéíóúç]/.test(text) || /\b(o|a|os|as|que|de)\b/.test(lower)) {
		// Portuguese
		fallbackLanguage = 'pt';
		fallbackReason = 'portuguese-diacritics-or-keywords';
		fallbackPattern = '[ãõáéíóúç] || \\b(o|a|os|...)\\b';
	} else if (/[äöüß]/.test(text)) {
		// German
		fallbackLanguage = 'de';
		fallbackReason = 'german-diacritics';
		fallbackPattern = '[äöüß]';
	} else if (/[çğıöş]/.test(text)) {
		// Turkish
		fallbackLanguage = 'tr';
		fallbackReason = 'turkish-characters';
		fallbackPattern = '[çğıöş]';
	} else if (/[ăâîșșţț]/i.test(text)) {
		// Romanian
		fallbackLanguage = 'ro';
		fallbackReason = 'romanian-characters';
		fallbackPattern = '[ăâîșșţț]';
	} else if (/[őűŐŰ]/.test(text)) {
		// Hungarian
		fallbackLanguage = 'hu';
		fallbackReason = 'hungarian-characters';
		fallbackPattern = '[őűŐŰ]';
	} else if (/\b(og|ikke|jeg|hvad|hvor|dette|eller|meget|også)\b/.test(lower)) {
		// Danish
		fallbackLanguage = 'da';
		fallbackReason = 'danish-keywords';
		fallbackPattern = '\\b(og|ikke|jeg|...)\\b';
	} else if (/\b(yang|dan|di|ke|dari|ini|itu)\b/.test(lower)) {
		// Indonesian
		fallbackLanguage = 'id';
		fallbackReason = 'indonesian-keywords';
		fallbackPattern = '\\b(yang|dan|di|ke|dari|ini|itu)\\b';
	}

	return fallbackLanguage;
}

function normalizeSelectionTextForAi(input) {
	if (!input || typeof input !== 'string') return '';

	if (!(input.includes('<') && input.includes('>'))) {
		return input.trim();
	}

	const temp = document.createElement('div');
	temp.innerHTML = input;

	temp.querySelectorAll('script, style, template, noscript, iframe, object, embed, svg, canvas, audio, video, source, track, link, meta').forEach((element) => {
		element.remove();
	});

	temp.querySelectorAll('br').forEach((br) => {
		br.replaceWith('\n');
	});

	const blockSelector = [
		'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'dialog',
		'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form',
		'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav',
		'ol', 'p', 'pre', 'section', 'table', 'ul'
	].join(',');

	Array.from(temp.querySelectorAll(blockSelector)).reverse().forEach((element) => {
		if (!element.textContent.endsWith('\n')) {
			element.appendChild(document.createTextNode('\n'));
		}
	});

	return (temp.textContent || '')
		.replace(/\u00a0/g, ' ')
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}


/**
 * AI responses sometimes emit near-markdown like ##Heading without the required space.
 * Normalize those block markers before marked parses the message, but leave code fences untouched.
 */
function normalizeMarkdownBlockMarkers(markdown) {
	const lines = String(markdown || '').split('\n');
	const normalizedLines = [];
	let insideFence = false;
	let fenceChar = '';
	let fenceLength = 0;
	const fenceRegex = /^(\s{0,3})(`{3,}|~{3,})/;

	lines.forEach(line => {
		const fenceMatch = line.match(fenceRegex);
		if (fenceMatch) {
			const currentFence = fenceMatch[2];
			const currentFenceChar = currentFence[0];

			if (!insideFence) {
				insideFence = true;
				fenceChar = currentFenceChar;
				fenceLength = currentFence.length;
			} else if (currentFenceChar === fenceChar && currentFence.length >= fenceLength) {
				insideFence = false;
				fenceChar = '';
				fenceLength = 0;
			}

			normalizedLines.push(line);
			return;
		}

		if (insideFence) {
			normalizedLines.push(line);
			return;
		}

		normalizedLines.push(
			line.replace(/^(\s{0,3})(#{1,6}(?:\s*#){0,5})(\s*)(\S.*)$/, (match, indent, rawHashes, _spacing, content) => {
				const headingLevel = (rawHashes.match(/#/g) || []).length;
				if (headingLevel < 1 || headingLevel > 6) {
					return match;
				}

				// Normalize broken heading prefixes like "##Title" or "# #Title" to valid markdown.
				return `${indent}${'#'.repeat(headingLevel)} ${content}`;
			})
		);
	});

	return normalizedLines.join('\n');
}

function looksLikeUnifiedDiffText(text) {
	const value = String(text || '');
	return /^diff --git /m.test(value) || /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(value);
}

function compactDiffCodeBlockText(diffText) {
	const rawText = String(diffText || '');
	const firstHunkIndex = rawText.indexOf('@@');
	const sourceText = firstHunkIndex === -1 ? rawText : rawText.slice(firstHunkIndex);
	// Keep blank lines, indentation and trailing spaces visible in the review.
	return sourceText;
}

function escapeHtml(unsafe) {
	const map = {
		'&': '&amp;',
		'<': '&lt;',
		'>': '&gt;',
		'"': '&quot;',
		"'": '&#039;'
	};
	return String(unsafe).replace(/[&<>"']/g, m => map[m]);
}

function createMessageMarkedRenderer() {
	const renderer = new marked.Renderer();
	const linkRenderer = renderer.link;
	const codeRenderer = typeof renderer.code === 'function' ? renderer.code.bind(renderer) : null;

	renderer.link = (href, title, text) => {
		const html = linkRenderer.call(renderer, href, title, text);
		return html.replace(/^<a /, '<a target="_blank" rel="noopener noreferrer" ');
	};

	renderer.code = (...args) => {
		let blockCode = '';
		let infoString = '';

		if (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
			blockCode = String(args[0].text || '');
			infoString = String(args[0].lang || args[0].language || '');
		} else {
			blockCode = String(args[0] || '');
			infoString = String(args[1] || '');
		}

		const language = infoString.trim().split(/\s+/)[0].toLowerCase();
		/* Παλιός κώδικας: εμφάνιση Mermaid μέσω του αυτόματου renderer.
		if (language === 'mermaid') {
			return `<div class="mermaid">${escapeHtml(blockCode)}</div>`;
		}
		*/

		if (language === 'diff' || looksLikeUnifiedDiffText(blockCode)) {
			return `<pre><code class="language-diff">${escapeHtml(compactDiffCodeBlockText(blockCode))}</code></pre>`;
		}

		if (codeRenderer) {
			return codeRenderer(...args);
		}

		const className = language ? ` class="language-${language}"` : '';
		return `<pre><code${className}>${escapeHtml(blockCode)}</code></pre>`;
	};

	return renderer;
}

function parseMarkdownChunk(markdown, renderer) {
	let normalizedMarkdown = String(markdown || '');
	if (!normalizedMarkdown.trim()) {
		return normalizedMarkdown;
	}

	normalizedMarkdown = normalizedMarkdown.replace(/\r\n|\r/g, "\n");
	normalizedMarkdown = normalizeMarkdownBlockMarkers(normalizedMarkdown);
	const sourceLines = normalizedMarkdown.split('\n');
	const normalizedLines = [];
	let openFence = null;
	const fencePattern = /^(\s{0,3})(`{3,}|~{3,})(.*)$/;

	for (const line of sourceLines) {
		const fenceMatch = line.match(fencePattern);
		if (!fenceMatch) {
			normalizedLines.push(line);
			continue;
		}

		const indent = fenceMatch[1];
		const fence = fenceMatch[2];
		const suffix = String(fenceMatch[3] || '');
		const fenceChar = fence[0];
		const fenceLength = fence.length;
		const trimmedSuffix = suffix.trim();

		if (
			openFence &&
			openFence.char === fenceChar &&
			fenceLength >= openFence.length &&
			trimmedSuffix === ''
		) {
			normalizedLines.push(line);
			openFence = null;
			continue;
		}

		if (openFence && trimmedSuffix !== '') {
			normalizedLines.push(`${indent}${openFence.char.repeat(openFence.length)}`);
			normalizedLines.push(line);
			openFence = { char: fenceChar, length: fenceLength };
			continue;
		}

		normalizedLines.push(line);
		if (!openFence) {
			openFence = { char: fenceChar, length: fenceLength };
		}
	}

	if (openFence) {
		normalizedLines.push(openFence.char.repeat(openFence.length));
	}

	normalizedMarkdown = normalizedLines.join('\n');

	let html = marked.parse(normalizedMarkdown, {
		renderer,
		gfm: true,
	});

	return html;
}

function restoreHtmlPlaceholderBlocks(html, placeholders) {
	let restoredHtml = String(html || '');

	Object.entries(placeholders).forEach(([placeholder, replacement]) => {
		const wrappedParagraphPattern = new RegExp(`<p>${placeholder}</p>`, 'g');
		restoredHtml = restoredHtml.replace(wrappedParagraphPattern, () => replacement);
		restoredHtml = restoredHtml.split(placeholder).join(replacement);
	});

	return restoredHtml;
}

function decodeHtmlEntities(value = '') {
	const decoder = document.createElement('textarea');
	decoder.innerHTML = String(value || '');
	return decoder.value;
}

function renderCustomToolTagForDisplay(rawToolTag = '') {
	const rawTag = String(rawToolTag || '');
	const openTagMatch = rawTag.match(/^<([a-zA-Z0-9_-]+)\b([^>]*)>/);
	if (!openTagMatch) {
		return rawTag;
	}

	const [, tagName, attributeText = ''] = openTagMatch;
	const toolElement = document.createElement(tagName);

	attributeText.replace(/([^\s=]+)\s*=\s*(["'])([\s\S]*?)\2/g, (_match, name, _quote, value) => {
		toolElement.setAttribute(name, decodeHtmlEntities(value));
		return '';
	});

	['id', 'location', 'timestamp'].forEach((childName) => {
		const childMatch = rawTag.match(new RegExp(`<${childName}>([\\s\\S]*?)<\\/${childName}>`, 'i'));
		if (!childMatch) {
			return;
		}

		const childElement = document.createElement(childName);
		childElement.textContent = decodeHtmlEntities(childMatch[1]);
		toolElement.appendChild(childElement);
	});

	return toolElement.outerHTML;
}

/**
 * Formats Markdown text into HTML, resolving known streaming issues
 * (such as unclosed code blocks and broken fences).
 * * Requires the marked.js library.
 */
function formatMessageWithMarkdownJS(markdown) {
	if (typeof marked === 'undefined') {
		return markdown;
	}

	const renderer = createMessageMarkedRenderer();
	let processedMarkdown = String(markdown || '');

	// Tool tags stay untouched by markdown parsing.
	const customTagPlaceholders = {};
	let customTagCounter = 0;
	const customTagPattern = /<([a-zA-Z0-9_-]+)((?:\s+[^>]*?\s)?status\s*=\s*["'][^"']*["'][^>]*)>([\s\S]*?)<\/\1>/gi;
	processedMarkdown = processedMarkdown.replace(customTagPattern, (match) => {
		const placeholder = `SKIA_CUSTOM_TAG_PLACEHOLDER_${customTagCounter++}_END`;
		customTagPlaceholders[placeholder] = renderCustomToolTagForDisplay(match);
		return placeholder;
	});

	// Raw blockquotes are treated as markdown containers, otherwise marked
	// leaves the first markdown block literal inside the HTML block.
	const blockquotePlaceholders = {};
	let blockquoteCounter = 0;
	const blockquotePattern = /<blockquote\b([^>]*)>([\s\S]*?)<\/blockquote>/gi;
	processedMarkdown = processedMarkdown.replace(blockquotePattern, (match, attrs = '', innerContent = '') => {
		const placeholder = `SKIA_BLOCKQUOTE_PLACEHOLDER_${blockquoteCounter++}_END`;
		const renderedInnerHtml = parseMarkdownChunk(String(innerContent || '').trim(), renderer);
		blockquotePlaceholders[placeholder] = `<blockquote${attrs || ''}>${renderedInnerHtml}</blockquote>`;
		return placeholder;
	});

	// Streaming responses often contain an opening <blockquote> before the closing
	// tag arrives. Treat the dangling tail as a temporary markdown container so the
	// first heading renders live during streaming too.
	const danglingBlockquotePattern = /<blockquote\b([^>]*)>([\s\S]*)$/i;
	const danglingBlockquoteMatch = processedMarkdown.match(danglingBlockquotePattern);
	if (danglingBlockquoteMatch) {
		const [fullMatch, attrs = '', innerContent = ''] = danglingBlockquoteMatch;
		const placeholder = `SKIA_BLOCKQUOTE_PLACEHOLDER_${blockquoteCounter++}_END`;
		const renderedInnerHtml = parseMarkdownChunk(String(innerContent || '').trim(), renderer);
		blockquotePlaceholders[placeholder] = `<blockquote${attrs || ''}>${renderedInnerHtml}</blockquote>`;
		processedMarkdown = processedMarkdown.slice(0, danglingBlockquoteMatch.index) + placeholder;
	}

	processedMarkdown = processedMarkdown.replace(/([^\n])(\s*SKIA_(?:CUSTOM_TAG|BLOCKQUOTE)_PLACEHOLDER_\d+_END)/g, '$1\n\n$2');
	processedMarkdown = processedMarkdown.replace(/(SKIA_(?:CUSTOM_TAG|BLOCKQUOTE)_PLACEHOLDER_\d+_END)([^\n])/g, '$1\n\n$2');

	let html = parseMarkdownChunk(processedMarkdown, renderer);
	html = restoreHtmlPlaceholderBlocks(html, blockquotePlaceholders);
	html = restoreHtmlPlaceholderBlocks(html, customTagPlaceholders);
	return html;
}
