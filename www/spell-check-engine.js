'use strict';

const spellCheckWorkers = new Map();
const spellCheckRequests = new Map();

export async function spellCheckText(text, html = '', requestId = crypto.randomUUID(), detectOnly = false, trace) {
	if (typeof text !== 'string' || !text.trim()) throw new Error('No text selected.');

	const container = document.createElement('div');
	let groups = [];
	let group = { text: '', nodes: [] };
	if (html) {
		container.innerHTML = html;
		container.querySelectorAll('script, style, template, noscript, iframe, object, embed, svg, canvas, audio, video, link, meta').forEach(element => {
			element.remove();
		});
		// Inline text shares context; blocks, line breaks and protected elements end it.
		const visit = node => {
			if (node.nodeType === Node.TEXT_NODE) {
				group.nodes.push({ node, start: group.text.length, end: group.text.length + node.data.length });
				group.text += node.data;
				return;
			}
			if (node.nodeType !== Node.ELEMENT_NODE) return;
			const boundary = node.matches('address,article,aside,blockquote,br,dd,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,table,tbody,td,th,thead,tr,ul,a,code,[contenteditable="false"]');
			const protectedElement = node.matches('a,code,pre,[contenteditable="false"]');
			const inlineProtection = protectedElement && !node.matches('pre,div,p,li,section,article');
			if (boundary && group.nodes.length) {
				groups.push(group);
				group = { text: '', nodes: [] };
			}
			if (boundary && !inlineProtection) group.paragraphStart = true;
			if (protectedElement) {
				const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
				while (walker.nextNode()) visit(walker.currentNode);
				if (group.nodes.length) group.protected = true;
			} else {
				for (const child of node.childNodes) visit(child);
			}
			if (boundary && group.nodes.length) {
				groups.push(group);
				group = { text: '', nodes: [], paragraphStart: !inlineProtection };
			}
		};
		for (const child of container.childNodes) visit(child);
		if (group.nodes.length) groups.push(group);
	} else {
		groups.push({ text, nodes: [] });
	}

	// Ο παλιός τεμαχισμός ανά 2.000 χαρακτήρες μπορούσε να χωρίσει γειτονικές
	// λέξεις που ο ορθογραφικός έλεγχος αξιολογεί μαζί. Κρατάμε κάθε γραμμή ακέραιη.
	// Τα φυσικά όρια επιτρέπουν την ανίχνευση γλώσσας ανά παράγραφο και οι θέσεις
	// στους κόμβους κειμένου επιτρέπουν διορθώσεις με διατήρηση της μορφοποίησης.
	groups = groups.flatMap(item => {
		if (item.protected) return [item];
		const segments = [];
		for (const line of item.text.matchAll(/[^\r\n]+|\r\n|[\r\n]/g)) {
			const start = line.index;
			const end = start + line[0].length;
			segments.push({
				text: line[0],
				paragraphStart: start > 0 || item.paragraphStart !== false,
				protected: !line[0].trim(),
				nodes: item.nodes.filter(entry => entry.end > start && entry.start < end).map(entry => ({
					node: entry.node, nodeOffset: Math.max(start - entry.start, 0),
					start: Math.max(entry.start, start) - start, end: Math.min(entry.end, end) - start
				}))
			});
		}
		return segments;
	});
	const activeGroups = groups.filter(item => !item.protected);
	let noticeSent = false;
	async function resolveLanguages(item) {
		const detection = await chrome.runtime.sendMessage({
			type: 'CERES_SPELL_LANGUAGE', target: 'service-worker', text: item.text
		});
		if (!detection.success) throw new Error(detection.error);
		const code = detection.language;
		const languages = resolveSpellLanguages(item.text, code);
		if (languages.length) return languages;
		if (detectOnly) return [];
		if (!noticeSent) {
			noticeSent = true;
			const reason = !code || code === 'und' ? 'Language not identified.' : `${getLanguageDisplayName(code)} is not supported.`;
			void chrome.runtime.sendMessage({
				type: 'CERES_SPELL_CHECK_LOG', target: 'service-worker', requestId, level: 'notice',
				text: `${reason} Using English.`
			}).catch(error => console.error(`[Language] Notice delivery failed: ${error.message}`));
		}
		return ['en'];
	}
	async function checkLanguage(item, language) {
		// Keep up to three idle language dictionaries for mixed-language paragraphs.
		for (const [loadedLanguage, worker] of spellCheckWorkers) {
			if (spellCheckWorkers.size < 3 || spellCheckWorkers.has(language)) break;
			if (Array.from(spellCheckRequests.values()).some(request => request.language === loadedLanguage)) continue;
			trace?.(`evicting worker | language=${loadedLanguage}`);
			worker.terminate();
			spellCheckWorkers.delete(loadedLanguage);
		}
		let spellCheckWorker = spellCheckWorkers.get(language);
		const useLeipzig = !Object.hasOwn(nspellDictionaries, language);
		const workerFile = useLeipzig ? 'www/leipzig-machine.js' : 'www/nspell-worker.js';
		trace?.(`worker | language=${language} | cached=${Boolean(spellCheckWorker)} | engine=${workerFile}`);
		if (!spellCheckWorker) {
			spellCheckWorker = new Worker(chrome.runtime.getURL(workerFile));
			if (useLeipzig) console.log(`[Leipzig][Offscreen] worker created | language=${language} | file=${workerFile}`);
			spellCheckWorkers.set(language, spellCheckWorker);
			spellCheckWorker.onmessage = ({ data }) => {
				if (data.type === 'CERES_SPELL_CHECK_LOG') {
					chrome.runtime.sendMessage({ ...data, target: 'service-worker' }).catch(error => {
						console.error(`[Ceres][Leipzig][Debug] delivery failed | request=${data.requestId} | message=${error.message}`);
					});
					return;
				}
				if (useLeipzig) console.log(`[Leipzig][Offscreen] worker response | language=${language} | request=${data.requestId} | success=${data.success} | segments=${data.segments?.length} | error=${data.error || ''}`);
				const request = spellCheckRequests.get(data.requestId);
				if (!request) return;
				spellCheckRequests.delete(data.requestId);
				if (data.success) request.resolve(data.segments);
				else request.reject(new Error(data.error));
			};
			spellCheckWorker.onerror = event => {
				if (useLeipzig) console.error(`[Leipzig][Offscreen] worker failed | language=${language} | message=${event.message} | file=${event.filename} | line=${event.lineno} | column=${event.colno}`);
				for (const [id, request] of spellCheckRequests) {
					if (request.language !== language) continue;
					request.reject(new Error(event.message));
					spellCheckRequests.delete(id);
				}
				spellCheckWorker.terminate();
				spellCheckWorkers.delete(language);
			};
		}
		const uppercase = uppercaseSpellPositions(item.text, language);
		const result = await new Promise((resolve, reject) => {
			spellCheckRequests.set(requestId, { resolve, reject, language });
			spellCheckWorker.postMessage({ requestId, language, detectOnly, segments: [item.text], uppercase, paragraphStart: item.paragraphStart });
		});
		return result[0];
	}

	trace?.(`blocks prepared | active=${activeGroups.length} | total=${groups.length}`);
	const results = [];
	const processingErrors = [];
	for (const item of activeGroups) {
		const passes = [];
		const block = results.length + 1;
		function reportError(error, language) {
			const detail = error.code != null ? `[${error.code}] ${error.message}` : error.message || String(error);
			console.error(`[Spell Check] request=${requestId} | block=${block} | language=${language} | ${detail}`);
			processingErrors.push(detail);
		}
		try {
			const languages = await resolveLanguages(item);
			trace?.(`language resolved | block=${block} | language=${languages.join(',')} | chars=${item.text.length}`);
			// Requests share a requestId, so finish each dictionary before starting the next.
			for (const language of languages) {
				try {
					passes.push(await checkLanguage(item, language));
					trace?.(`worker returned | block=${block} | language=${language}`);
				} catch (error) {
					spellCheckRequests.delete(requestId);
					reportError(error, language);
				}
			}
			results.push(mergeLeipzigResults(item.text, passes, detectOnly));
		} catch (error) {
			reportError(error, 'detection');
			results.push({ text: item.text, edits: [], corrections: [], errors: [] });
		}
	}
	if (detectOnly) {
		const errors = [];
		let sourceOffset = 0;
		let resultIndex = 0;
		for (const item of groups) {
			if (!item.protected) {
				for (const error of results[resultIndex++].errors) {
					errors.push({ start: sourceOffset + error.start, end: sourceOffset + error.end });
				}
			}
			sourceOffset += item.text.length;
		}
		return { errors, processingErrors };
	}
	const corrections = [];
	const pendingEdits = [];
	let resultIndex = 0;
	let offset = 0;
	for (const item of groups) {
		if (item.protected) {
			offset += item.text.length;
			continue;
		}
		const result = results[resultIndex++];
		for (let i = result.edits.length - 1; i >= 0; i--) {
			const edit = result.edits[i];
			// Keep every original element, even when a word spans several inline nodes.
			if (!html) continue;
			// A space at an inline boundary belongs after the punctuation, outside the next word.
			const anchor = edit.spacing ? edit.start - 1 : edit.start;
			const first = item.nodes.find(entry => anchor >= entry.start && (anchor < entry.end || (anchor === item.text.length && anchor === entry.end)));
			if (!first) throw new Error('Could not locate a spell check replacement in the selected formatting.');
			for (let j = item.nodes.length - 1; j >= 0; j--) {
				const entry = item.nodes[j];
				if (entry.end <= edit.start || entry.start >= edit.end) continue;
				const from = Math.max(0, edit.start - entry.start);
				const to = Math.min(entry.end, edit.end) - entry.start;
				pendingEdits.push({ node: entry.node, start: entry.nodeOffset + from, length: to - from, text: '' });
			}
			pendingEdits.push({ node: first.node, start: first.nodeOffset + edit.start - first.start, length: 0, text: edit.text });
		}
		for (const correction of result.corrections) {
			corrections.push({ ...correction, start: offset + correction.start, end: offset + correction.end });
		}
		offset += result.text.length;
	}
	// Apply later segments first so edits do not move earlier offsets in shared text nodes.
	const nodeEdits = new Map();
	for (const edit of pendingEdits) {
		if (!nodeEdits.has(edit.node)) nodeEdits.set(edit.node, []);
		nodeEdits.get(edit.node).push(edit);
	}
	for (const [node, edits] of nodeEdits) {
		edits.sort((a, b) => b.start - a.start || b.length - a.length);
		for (const edit of edits) node.replaceData(edit.start, edit.length, edit.text);
	}
	let plainResultIndex = 0;
	let correctedText = html ? '' : groups.map(item => item.protected ? item.text : results[plainResultIndex++].text).join('');
	if (html) {
		const plainContainer = container.cloneNode(true);
		plainContainer.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
		Array.from(plainContainer.querySelectorAll('address,article,aside,blockquote,dd,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,table,tr,ul')).reverse().forEach(node => {
			if (!node.textContent.endsWith('\n')) node.appendChild(document.createTextNode('\n'));
		});
		correctedText = plainContainer.textContent;
	}
	return {
		supported: true,
		processingErrors,
		changed: results.some(result => result.edits.length > 0),
		text: correctedText,
		html: html ? container.innerHTML : null,
		corrections,
		highlightTextLength: offset
	};
}
