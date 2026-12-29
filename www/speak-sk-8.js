document.addEventListener('DOMContentLoaded', () => {
	const bar = document.getElementById('speech-user-input');
	const mic = document.getElementById('speech-input-microphone');
	const label = bar.querySelector('.speech-input-label');
	const preview = document.getElementById('live-transcript');
	const instructions = document.getElementById('dictation-instructions');
	let active = null;
	let displayedSession = null;

	function normalizeBrowserSpeechLocale(value) {
		const raw = String(value || '').trim();
		if (!raw || raw.toLowerCase() === 'auto' || raw.toLowerCase() === 'null' || raw.toLowerCase() === 'undefined') {
			return navigator.language || 'en-US';
		}

		const parts = raw.split('-').filter(Boolean);
		if (parts.length === 1 && /^[a-z]{2,3}$/i.test(parts[0])) {
			return parts[0].toLowerCase();
		}

		if (parts.length >= 2) {
			return `${parts[0].toLowerCase()}-${parts[1].toUpperCase()}`;
		}

		return navigator.language || 'en-US';
	}

	async function resolveBrowserSpeechLocale() {
		try {
			return normalizeBrowserSpeechLocale(localStorage.getItem('speak-leaf:.skia/language.txt'));
		} catch (error) {
			console.warn(`[Speech] ${error.stack || error}`);
		}
		return normalizeBrowserSpeechLocale(navigator.language);
	}


	function releaseBar() {
		preview.textContent = '';
		preview.hidden = true;
		instructions.hidden = false;
		delete bar.dataset.recording;
		label.textContent = 'Push to Talk';
		mic.setAttribute('aria-pressed', 'false');
	}

	async function finish(session, submit) {
		if (active !== session) return;
		active = null;
		clearTimeout(session.stopTimer);
		releaseBar();
		if (!submit || !session.sentText) {
			if (submit) trigger_error('No speech recognized');
			return;
		}
		try {
			label.textContent = 'Sending…';
			preview.textContent = 'Sending to client peer ' + session.connection.peer + '…';
			preview.hidden = false;
			instructions.hidden = true;
			const received = (await Promise.all(session.deliveries)).every(Boolean);
			if (displayedSession !== session) return;
			label.textContent = received ? 'Delivered' : 'Push to Talk';
			if (received) preview.textContent = 'Delivered to client peer ' + session.connection.peer + '.';
			else releaseBar();
			if (received) setTimeout(() => {
				if (displayedSession === session) releaseBar();
			}, 1000);
		} catch (error) {
			if (displayedSession === session) releaseBar();
			trigger_error(error.message);
		}
	}

	function release(submit = true) {
		const session = active;
		if (!session || session.released) return;
		session.released = true;
		if (submit && bar.dataset.recording === 'finalizing') return;
		if (!submit || bar.dataset.recording !== 'listening') {
			finish(session, false);
			session.recognition?.abort();
			return;
		}
		if (!session.recognition) {
			finish(session, true);
			return;
		}
		bar.dataset.recording = 'finalizing';
		label.textContent = 'Transcribing…';
		mic.setAttribute('aria-pressed', 'false');
		// Leave a short audio tail for the last syllable after the button is released.
		session.stopTimer = setTimeout(() => {
			try {
				session.recognition.stop();
			} catch (error) {
				finish(session, false);
				trigger_error(error.message);
			}
		}, 350);
	}

	async function press(input) {
		if (active) return;
		if (phoneMic?.request) {
			trigger_error('Stop microphone sharing before dictating.');
			return;
		}
		if (!activeConnection?.open) {
			if (!lastPartner) trigger_error('Connect a computer to start dictating.');
			return;
		}
		if (!activeConnection.liveDictation) return trigger_error('Update Speak Leaf on the computer and reconnect to use live dictation.');
		const session = { input, connection: activeConnection, nextResult: 0, sentText: false, deliveries: [], released: false, awaitingMicrophone: true };
		session.id = crypto.randomUUID();
		active = session;
		displayedSession = session;
		preview.hidden = true;
		instructions.hidden = false;
		bar.dataset.recording = 'waiting';
		label.textContent = 'Please wait...';
		mic.setAttribute('aria-pressed', 'true');
		try {
			const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
			if (!Recognition) throw new Error('Speech recognition is unavailable on this device.');
			const locale = await resolveBrowserSpeechLocale();
			if (active !== session) return;
			const recognition = new Recognition();
			recognition.lang = locale;
			recognition.continuous = true;
			recognition.interimResults = true;
			session.recognition = recognition;
			recognition.onaudiostart = () => {
				if (active !== session || session.released) return;
				session.awaitingMicrophone = false;
				bar.dataset.recording = 'listening';
				label.textContent = 'Listening...';
			};
			recognition.onaudioend = () => {
				if (active !== session) return;
				clearTimeout(session.stopTimer);
				bar.dataset.recording = 'finalizing';
				label.textContent = 'Transcribing…';
			};
			function stopTranscription(error) {
				if (active !== session) return;
				recognition.onend = recognition.onerror = recognition.onresult = null;
				finish(session, false);
				trigger_error(error);
			}
			recognition.onresult = event => {
				if (active !== session) return;
				const results = Array.from(event.results);
				const transcript = results.map(result => result[0].transcript.trim()).join(' ').trim();
				preview.textContent = transcript;
				preview.hidden = !transcript;
				instructions.hidden = Boolean(transcript);
				const parts = [];
				while (results[session.nextResult]?.isFinal) {
					const part = results[session.nextResult++][0].transcript.trim();
					if (part) parts.push(part);
				}
				if (!parts.length) return;
				const chunk = (session.sentText ? ' ' : '') + parts.join(' ');
				session.sentText = true;
				session.deliveries.push(sendDictation(chunk, session.connection, true, session.connection.appendDictation ? 'append' : undefined, session.id)
					.catch(error => {
						if (active === session) {
							stopTranscription(error);
							recognition.abort();
						} else if (displayedSession === session) {
							trigger_error(error.message);
						}
						return false;
					}));
			};
			recognition.onerror = event => {
				if (active !== session) return;
				stopTranscription(event.message || event.error);
			};
			recognition.onend = () => {
				if (active !== session) return;
				finish(session, true);
			};
			try {
				recognition.start();
			} catch (error) {
				stopTranscription(error.message);
			}
		} catch (error) {
			if (active !== session) return;
			finish(session, false);
			trigger_error(error.message);
		}
	}

	bar.addEventListener('pointerdown', event => {
		if (active || event.button !== 0 || event.target.closest('.speech-input-actions')) return;
		event.preventDefault();
		bar.setPointerCapture(event.pointerId);
		press(event.pointerId);
	});
	bar.addEventListener('pointerup', event => {
		if (active?.input === event.pointerId) release();
	});
	bar.addEventListener('pointermove', event => {
		if (active?.input !== event.pointerId || active.released) return;
		const bounds = bar.getBoundingClientRect();
		if (event.clientX < bounds.left || event.clientX > bounds.right ||
			event.clientY < bounds.top || event.clientY > bounds.bottom) release();
	});
	for (const type of ['pointercancel', 'lostpointercapture']) {
		bar.addEventListener(type, event => {
			if (active?.input === event.pointerId) release(false);
		});
	}
	mic.addEventListener('keydown', event => {
		if (event.key !== ' ' && event.key !== 'Enter') return;
		event.preventDefault();
		if (!event.repeat) press(event.key);
	});
	mic.addEventListener('keyup', event => {
		if (active?.input === event.key) { event.preventDefault(); release(); }
	});
	document.addEventListener('keydown', event => {
		if (event.key === 'Escape' && active?.awaitingMicrophone) {
			active.recognition?.abort();
			finish(active, false);
		}
		else if (event.key === 'Escape') release(false);
	});
	window.addEventListener('blur', () => release(false));
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) return;
		if (active?.awaitingMicrophone) {
			active.recognition?.abort();
			finish(active, false);
		}
		else release(false);
	});
});
