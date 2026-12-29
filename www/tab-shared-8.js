const DOMNode = (typeof window !== 'undefined' && window.Node) ? window.Node : globalThis.Node;

/**
 * Ensure the provided HTML content is wrapped in a single <p>..</p> block
 * if it isn't already. Returns the HTML string to insert for display.
 */
/**
 * Clean text for speech synthesis.
 * @param {string} text
 * @returns {string}
 */
function cleanTextForSpeech(text) {
	let cleanedText = text;

	// Replace brackets (both literal and escaped) with space
	cleanedText = cleanedText
		.replace(/&lt;/g, ' ').replace(/&gt;/g, ' ')
		.replace(/&amp;lt;/g, ' ').replace(/&amp;gt;/g, ' ');

	// Remove any URL schema (http://, https://, ftp://, file://, mailto:, tel:, data:, etc.) AND the full URL
	// This fixes the issue where the browser reads "http colon slash slash" etc.
	cleanedText = cleanedText.replace(/\b\w+:\/\/\S+/gi, ' ');

	// Remove common filenames/extensions
	cleanedText = cleanedText.replace(/\b[\w\-_]+\.[a-z0-9]+\b/gi, ' ');

	// Remove emojis and other symbols (expanded range to cover almost all emoji & symbols)
	cleanedText = cleanedText.replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F1E0}-\u{1F1FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1FA70}-\u{1FAFF}\u{2300}-\u{23FF}\u{2B00}-\u{2BFF}\u{2190}-\u{21FF}]/gu, ' ');

	// Remove all quotes (single, double, and typographic quotes)
	cleanedText = cleanedText.replace(/['"'"„"«»]/g, '');

	// Ensure space after punctuation marks and separators (comma, period, colon, semicolon, parentheses, dashes)
	cleanedText = cleanedText.replace(/([,.:;!?)\]])/g, '$1 ');

	// Ensure space before opening punctuation (parentheses, brackets)
	cleanedText = cleanedText.replace(/([(\[])/g, ' $1');

	// Clean up multiple horizontal spaces/tabs but keep line endings (newlines)
	return cleanedText.replace(/[ \t]+/g, ' ').trim();
}

/**
 * Clean HTML for speech synthesis by removing specific elements.
 * @param {string} html
 * @returns {string}
 */
function cleanHtmlForSpeech(html) {
	const tempDiv = document.createElement('div');
	tempDiv.innerHTML = html;

	// Remove all elements with status attribute (tool tags like read_web_selection, read_file, etc.)
	const elementsWithStatus = tempDiv.querySelectorAll('[status]');
	elementsWithStatus.forEach(el => el.remove());

	// Extract raw text content using native browser function
	const textContent = tempDiv.textContent || tempDiv.innerText || '';

	// Pass through cleanTextForSpeech to remove URLs, emojis, etc.
	return cleanTextForSpeech(textContent);
}

function parseTabSharedSimpleYamlMap(rawText) {
	const source = String(rawText || '').replace(/\r\n?/g, '\n');
	const lines = source.split('\n')
		.map((line) => ({
			indentation: line.length - line.trimStart().length,
			content: line.trim()
		}))
		.filter((line) => line.content && !line.content.startsWith('#'));

	if (lines.length === 0) return null;

	const parseScalar = (text) => {
		const value = String(text || '').trim();
		if (value === 'null' || value === '~') return null;
		if (value === 'true') return true;
		if (value === 'false') return false;
		if (value === '[]') return [];
		if (value === '{}') return {};
		if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) return Number(value);
		if (value.startsWith('"') && value.endsWith('"')) {
			try {
				return JSON.parse(value);
			} catch (error) {
			}
		}
		return value;
	};

	const findKeySeparator = (content) => {
		let insideQuotes = false;
		let escaped = false;
		for (let index = 0; index < content.length; index++) {
			const character = content[index];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (character === '\\' && insideQuotes) {
				escaped = true;
				continue;
			}
			if (character === '"') {
				insideQuotes = !insideQuotes;
				continue;
			}
			if (character === ':' && !insideQuotes) return index;
		}
		return -1;
	};

	const parseKey = (text) => {
		const key = String(text || '').trim();
		if (key.startsWith('"') && key.endsWith('"')) {
			try {
				return String(JSON.parse(key));
			} catch (error) {
			}
		}
		return key;
	};

	const parseBlock = (startIndex, indentation) => {
		const isArrayBlock = lines[startIndex]?.indentation === indentation && lines[startIndex].content.startsWith('-');
		const result = isArrayBlock ? [] : {};
		let index = startIndex;

		while (index < lines.length) {
			const line = lines[index];
			if (line.indentation < indentation) break;
			if (line.indentation > indentation) {
				index++;
				continue;
			}

			if (isArrayBlock) {
				if (!line.content.startsWith('-')) break;
				const inlineValue = line.content.slice(1).trim();
				if (inlineValue) {
					result.push(parseScalar(inlineValue));
					index++;
					continue;
				}

				const nextLine = lines[index + 1];
				if (!nextLine || nextLine.indentation <= indentation) {
					result.push(null);
					index++;
					continue;
				}

				const nested = parseBlock(index + 1, nextLine.indentation);
				result.push(nested.value);
				index = nested.nextIndex;
				continue;
			}

			if (line.content.startsWith('-')) break;
			const separatorIndex = findKeySeparator(line.content);
			if (separatorIndex <= 0) {
				index++;
				continue;
			}

			const key = parseKey(line.content.slice(0, separatorIndex));
			const inlineValue = line.content.slice(separatorIndex + 1).trim();
			if (inlineValue) {
				result[key] = parseScalar(inlineValue);
				index++;
				continue;
			}

			const nextLine = lines[index + 1];
			if (!nextLine || nextLine.indentation <= indentation) {
				result[key] = null;
				index++;
				continue;
			}

			const nested = parseBlock(index + 1, nextLine.indentation);
			result[key] = nested.value;
			index = nested.nextIndex;
		}

		return { value: result, nextIndex: index };
	};

	if (lines.length === 1 && !lines[0].content.startsWith('-') && findKeySeparator(lines[0].content) < 0) {
		return parseScalar(lines[0].content);
	}
	return parseBlock(0, lines[0].indentation).value;
}

function stringifyTabSharedSimpleYamlMap(value) {
	const lines = [];
	const formatScalar = (entry) => {
		if (entry === null || entry === undefined) return 'null';
		if (typeof entry === 'number' || typeof entry === 'boolean') return String(entry);
		return JSON.stringify(String(entry));
	};
	const isContainer = (entry) => Array.isArray(entry) || (entry && typeof entry === 'object');
	const isEmptyContainer = (entry) => Array.isArray(entry)
		? entry.length === 0
		: !!entry && typeof entry === 'object' && Object.keys(entry).length === 0;

	const writeValue = (entry, indentation) => {
		const spacing = ' '.repeat(indentation);
		if (Array.isArray(entry)) {
			if (entry.length === 0) {
				lines.push(`${spacing}[]`);
				return;
			}
			for (const item of entry) {
				if (isContainer(item)) {
					if (isEmptyContainer(item)) {
						lines.push(`${spacing}- ${Array.isArray(item) ? '[]' : '{}'}`);
					} else {
						lines.push(`${spacing}-`);
						writeValue(item, indentation + 2);
					}
				} else {
					lines.push(`${spacing}- ${formatScalar(item)}`);
				}
			}
			return;
		}

		if (entry && typeof entry === 'object') {
			if (Object.keys(entry).length === 0) {
				lines.push(`${spacing}{}`);
				return;
			}
			for (const [key, childValue] of Object.entries(entry)) {
				const formattedKey = JSON.stringify(String(key));
				if (isContainer(childValue)) {
					if (isEmptyContainer(childValue)) {
						lines.push(`${spacing}${formattedKey}: ${Array.isArray(childValue) ? '[]' : '{}'}`);
					} else {
						lines.push(`${spacing}${formattedKey}:`);
						writeValue(childValue, indentation + 2);
					}
				} else {
					lines.push(`${spacing}${formattedKey}: ${formatScalar(childValue)}`);
				}
			}
			return;
		}

		lines.push(`${spacing}${formatScalar(entry)}`);
	};

	writeValue(value, 0);
	return lines.join('\n');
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
		const chatLanguage = localStorage.getItem('speak-leaf:.skia/language.txt');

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

// Add debug logging to file processing functions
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

function getSpeechLanguageFromDetectedLanguage(languageCode, fallback = 'en-US') {
	const normalizedLanguageCode = normalizeDetectedLanguageCode(languageCode);
	if (!normalizedLanguageCode) {
		return String(fallback || 'en-US');
	}

	const exactLocale = DETECTED_LANGUAGE_TO_SPEECH_LOCALE[normalizedLanguageCode];
	if (exactLocale) {
		return exactLocale;
	}

	const primaryCode = normalizedLanguageCode.split('-')[0];
	return DETECTED_LANGUAGE_TO_SPEECH_LOCALE[primaryCode] || String(fallback || 'en-US');
}

function detectLanguageFromStrongScriptSignals(text) {
	if (!text) return '';

	if (/\p{Script=Greek}/u.test(text)) {
		return 'el';
	}
	if (/[ђћљњџЂЋЉЊЏ]/.test(text)) {
		return 'sr';
	}
	if (/[їєґЇЄҐ]/.test(text)) {
		return 'uk';
	}
	if (/[ўЎ]/.test(text)) {
		return 'be';
	}
	if (/[А-Яа-яЁёЇїІіҐґ]/.test(text)) {
		return 'ru';
	}
	if (/[\u0600-\u06FF]/.test(text)) {
		return 'ar';
	}
	if (/[\u0590-\u05FF]/.test(text)) {
		return 'he';
	}
	if (/[\u4e00-\u9fff]/.test(text)) {
		return 'zh';
	}
	if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(text)) {
		return 'ja';
	}
	if (/[\uac00-\ud7af]/.test(text)) {
		return 'ko';
	}
	if (/[\u0900-\u097F]/.test(text)) {
		return 'hi';
	}
	if (/[\u0E00-\u0E7F]/.test(text)) {
		return 'th';
	}
	if (/[\u0980-\u09FF]/.test(text)) {
		return 'bn';
	}

	return '';
}

async function detectLanguage(text) {
	const originalText = String(text || '');
	text = originalText.trim();


	if (!text) {
		return 'en';
	}

	if (/\p{Script=Greek}/u.test(text)) return 'el';
	if (/[ђћљњџЂЋЉЊЏ]/.test(text)) return 'sr';
	if (/[їєґЇЄҐ]/.test(text)) return 'uk';
	if (/[ўЎ]/.test(text)) return 'be';
	if (/[А-Яа-яЁёЇїІіҐґ]/.test(text)) return 'ru';
	if (/[\u0600-\u06FF]/.test(text)) return 'ar';
	if (/[\u0590-\u05FF]/.test(text)) return 'he';
	if (/[\u4e00-\u9fff]/.test(text)) return 'zh';
	if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(text)) return 'ja';
	if (/[\uac00-\ud7af]/.test(text)) return 'ko';
	if (/[\u0900-\u097F]/.test(text)) return 'hi';
	if (/[\u0E00-\u0E7F]/.test(text)) return 'th';
	if (/[\u0980-\u09FF]/.test(text)) return 'bn';

	const lower = text.toLowerCase();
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
	} else if (/[àèéìíîòóù]/.test(text) || /\b(il|lo|la|gli|che|di|non)\b/.test(lower)) {
		// Italian
		fallbackLanguage = 'it';
		fallbackReason = 'italian-diacritics-or-keywords';
		fallbackPattern = '[àèéìíîòóù] || \\b(il|lo|la|...)\\b';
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
	} else if (/[ąćęłńóśźż]/.test(text)) {
		// Polish
		fallbackLanguage = 'pl';
		fallbackReason = 'polish-characters';
		fallbackPattern = '[ąćęłńóśźż]';
	} else if (/[čďěňřšťůž]/.test(text)) {
		// Czech / Slovak
		fallbackLanguage = 'cs';
		fallbackReason = 'czech-slovak-characters';
		fallbackPattern = '[čďěňřšťůž]';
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
	} else if (/\b(de|het|een|en)\b/.test(lower)) {
		// Dutch keywords
		fallbackLanguage = 'nl';
		fallbackReason = 'dutch-keywords';
		fallbackPattern = '\\b(de|het|een|en)\\b';
	} else if (/[åäöøæ]/i.test(text)) {
		// Scandinavian (Danish, Norwegian, Swedish)
		fallbackLanguage = 'sv';
		fallbackReason = 'scandinavian-characters';
		fallbackPattern = '[åäöøæ]';
	} else if (/\b(ja|ei|on|hän|oli)\b/.test(lower)) {
		// Finnish
		fallbackLanguage = 'fi';
		fallbackReason = 'finnish-keywords';
		fallbackPattern = '\\b(ja|ei|on|hän|oli)\\b';
	} else if (/\b(yang|dan|di|ke|dari|ini|itu)\b/.test(lower)) {
		// Indonesian
		fallbackLanguage = 'id';
		fallbackReason = 'indonesian-keywords';
		fallbackPattern = '\\b(yang|dan|di|ke|dari|ini|itu)\\b';
	} else if (/[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i.test(text)) {
		// Vietnamese (tons of diacritics)
		fallbackLanguage = 'vi';
		fallbackReason = 'vietnamese-diacritics';
		fallbackPattern = '[àáảãạă...đ]';
	}

	return fallbackLanguage;
}

function normalizeSelectionText(input) {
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
