'use strict';

let spellCheckInProgress = false;

chrome.runtime.onMessage.addListener(message => {
	if (message.type !== 'CERES_SPELL_CHECK_LOG' || message.target !== 'spell-check-client') return false;
	if (message.level === 'error') console.error(message.text);
	else if (message.level === 'timing' || message.level === 'log') {
		console.log(`[Spell Check] request=${message.requestId} | ${message.text}`);
	}
	else if (message.level === 'notice') trigger_notice(message.text);
	return false;
});

async function handleVirtualSpellCheckAction(link, current, requestId = crypto.randomUUID(), started = performance.now()) {
	if (spellCheckInProgress) {
		console.log(`[Spell Check] request=${requestId} | skipped: check in progress`);
		return;
	}
	spellCheckInProgress = true;
	const originalLabel = link?.innerText;
	const originalTitle = link?.title;
	const action = 'Spell Check';
	let previous = started;
	const trace = stage => {
		const now = performance.now();
		console.log(`[Spell Check] request=${requestId} | ${stage} | stepMs=${(now - previous).toFixed(1)} | totalMs=${(now - started).toFixed(1)}`);
		previous = now;
	};
	trace('selection ready');
	const progress = message => {
		if (message.type !== 'CERES_SPELL_CHECK_LOG' || message.target !== 'spell-check-client' ||
			message.requestId !== requestId || message.level !== 'progress') return;
		if (link) {
			link.innerText = `⏳ ${message.text}`;
			link.title = message.text;
		}
		if (message.downloading && !link?.checkVisibility()) trigger_notice(message.text);
	};
	chrome.runtime.onMessage.addListener(progress);
	try {
		if (!current || current.isCaretOnly || !(current.isEditable || current.remoteIsEditable)) {
			throw new Error('Select editable text first.');
		}
		const selectionInfo = { ...current, range: current.range?.cloneRange() };
		const text = String(selectionInfo.text || '');
		if (!text.trim()) throw new Error('Select text first.');
		const allowed = await checkUserTrial();
		trace(`trial checked | allowed=${Boolean(allowed)}`);
		if (!allowed) return;
		const plainText = selectionInfo.type === 'input-textarea' || !selectionInfo.html;
		const markdown = plainText ? null : suryadarsan.htmlToMd(selectionInfo.html);
		if (link) link.innerText = '⏳ Checking…';
		trace(`sending selection | type=${selectionInfo.type} | chars=${text.length} | plainText=${plainText}`);
		const response = await chrome.runtime.sendMessage({
			type: 'CERES_SPELL_CHECK', target: 'service-worker', requestId,
			text, markdown, plainText
		});
		trace(`service worker returned | success=${response?.success}`);
		if (!response.success) throw new Error(response.error);
		if (response.processingErrors?.length) trigger_error(response.processingErrors.join('\n'));
		console.log(`[Spell Check] request=${requestId} | response | changed=${response.changed} | corrections=${response.corrections.length} | chars=${response.text.length}`);
		if (!response.corrections.length && !response.changed) {
			await clearSpellCheckSelection(selectionInfo);
			trace('selection cleared');
			return;
		}
		const html = plainText ? '' : formatMessageWithMarkdownJS(response.markdown);
		const rendered = document.createElement('div');
		if (plainText) rendered.textContent = response.text;
		else rendered.innerHTML = html;
		const finalText = plainText ? response.text : normalizeSelectionTextForAi(html);
		const renderedText = rendered.textContent;
		// Markdown rendering can change whitespace. Map exact character positions, never word searches.
		const offsets = new Map();
		let sourceOffset = 0;
		let outputOffset = 0;
		while (sourceOffset < response.highlightText.length || outputOffset < renderedText.length) {
			if (/\s/u.test(response.highlightText[sourceOffset] || '')) { sourceOffset++; continue; }
			if (/\s/u.test(renderedText[outputOffset] || '')) { outputOffset++; continue; }
			if (response.highlightText[sourceOffset] !== renderedText[outputOffset]) {
				throw new Error(`${action} formatting changed the corrected text. No replacement was made.`);
			}
			offsets.set(sourceOffset++, outputOffset++);
		}
		const corrections = [];
		for (const correction of response.corrections) {
			const start = offsets.get(correction.start);
			const last = offsets.get(correction.end - 1);
			if (start === undefined || last === undefined || last < start) {
				console.warn(`[${action}] Skipped highlight | start=${correction.start} | end=${correction.end}`);
				continue;
			}
			corrections.push({ ...correction, start, end: last + 1 });
		}
		trace('formatting and highlight mapping complete');
		const result = await replaceCurrentSelectionFromFloatingToolbar(finalText, html, selectionInfo, {
			highlightInsertedText: false,

			preserveExactText: true,
			expectedText: text,
			useCapturedSelection: true,
			corrections: corrections.length ? corrections : null
		});
		trace(`replacement complete | success=${result.success} | highlights=${corrections.length}`);
		if (!result.success) throw new Error(result.message);
		if (!response.processingErrors?.length) await checkUserReviewPrompt();
		trace('review step complete');
	} catch (error) {
		console.error(`[${action}] request=${requestId} | Failed: ${error.stack || error.message || String(error)}`);
		trigger_error(error.message || String(error));
	} finally {
		chrome.runtime.onMessage.removeListener(progress);
		spellCheckInProgress = false;
		if (link) {
			link.innerText = originalLabel;
			link.title = originalTitle;
		}
		console.log(`[Spell Check] request=${requestId} | action ended | elapsed=${Math.round(performance.now() - started)}ms`);
	}
}

function showSpellCheckControlHighlights({ control, startOffset, targetDocument }, corrections) {
	const targetWindow = targetDocument.defaultView;
	const value = control.value;
	const overlay = targetDocument.createElement('div');
	overlay.className = 'ceres-spell-control-overlay';
	overlay.setAttribute('popover', 'manual');
	overlay.setAttribute('aria-hidden', 'true');
	const mirror = targetDocument.createElement('div');
	mirror.className = 'ceres-spell-control-mirror';
	mirror.textContent = value + '\u200b';
	overlay.append(mirror);
	targetDocument.documentElement.append(overlay);
	let frame;
	targetWindow.setTimeout(() => {
		targetWindow.cancelAnimationFrame(frame);
		overlay.remove();
	}, 1400);
	overlay.showPopover();
	const style = targetWindow.getComputedStyle(control);
	for (const property of ['font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch',
		'font-variant', 'font-feature-settings', 'font-variation-settings', 'font-kerning', 'font-optical-sizing',
		'line-height', 'letter-spacing', 'word-spacing', 'text-align', 'text-indent', 'text-transform',
		'direction', 'tab-size', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
		'word-break', 'writing-mode']) {
		mirror.style.setProperty(property, style.getPropertyValue(property));
	}
	const singleLine = control.tagName === 'INPUT';
	mirror.style.whiteSpace = singleLine || control.wrap === 'off' ? 'pre' : 'pre-wrap';
	mirror.style.overflowWrap = singleLine || control.wrap === 'off' ? 'normal' : 'break-word';
	mirror.style.transformOrigin = 'top left';
	const position = () => {
		if (!control.isConnected || control.value !== value) { overlay.remove(); return; }
		const rect = control.getBoundingClientRect();
		const scaleX = rect.width / control.offsetWidth;
		const scaleY = rect.height / control.offsetHeight;
		const contentLeft = rect.left + control.clientLeft * scaleX;
		const contentTop = rect.top + control.clientTop * scaleY;
		let left = Math.max(0, contentLeft);
		let top = Math.max(0, contentTop);
		let right = Math.min(targetWindow.innerWidth, contentLeft + control.clientWidth * scaleX);
		let bottom = Math.min(targetWindow.innerHeight, contentTop + control.clientHeight * scaleY);
		for (let parent = control.parentElement; parent; parent = parent.parentElement) {
			const parentStyle = targetWindow.getComputedStyle(parent);
			const bounds = parent.getBoundingClientRect();
			if (/(auto|scroll|hidden|clip)/.test(parentStyle.overflowX)) { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right); }
			if (/(auto|scroll|hidden|clip)/.test(parentStyle.overflowY)) { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom); }
		}
		overlay.style.setProperty('left', `${left}px`, 'important');
		overlay.style.setProperty('top', `${top}px`, 'important');
		overlay.style.setProperty('width', `${Math.max(0, right - left)}px`, 'important');
		overlay.style.setProperty('height', `${Math.max(0, bottom - top)}px`, 'important');
		mirror.style.width = `${control.clientWidth}px`;
		mirror.style.transform = `scale(${scaleX}, ${scaleY})`;
		const verticalOffset = singleLine ? (control.clientHeight - mirror.offsetHeight) / 2 : 0;
		mirror.style.left = `${contentLeft - left - control.scrollLeft * scaleX}px`;
		mirror.style.top = `${contentTop - top + (verticalOffset - control.scrollTop) * scaleY}px`;
		frame = targetWindow.requestAnimationFrame(position);
	};
	position();
	showSpellCheckCorrectionHighlights({ root: mirror, startOffset, targetDocument }, corrections);
}
