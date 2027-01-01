'use strict';

let capturing = false;

const PHONE_MIC_PEER_KEY = 'ext-phone-mic-peer-id';
const MIC_SOURCE_KEY = 'mic-source';
const phoneHost = {
	peer: null,
	peerId: '',
	starting: null,
	connection: null,
	sessionId: '',
	allowed: false,
	micSource: localStorage.getItem(MIC_SOURCE_KEY) === 'phone' ? 'phone' : 'local',
	error: '',
	heartbeat: null,
	activeRequest: null,
	pendingStream: null,
	seenDictationIds: new Set(),
	dictationQueue: Promise.resolve()
};

function setMicSource(source) {
	phoneHost.micSource = source === 'phone' ? 'phone' : 'local';
	localStorage.setItem(MIC_SOURCE_KEY, phoneHost.micSource);
}

function phoneMicStatusPayload() {
	return {
		peerId: phoneHost.peerId,
		connected: Boolean(phoneHost.connection?.open),
		allowed: Boolean(phoneHost.connection?.open && phoneHost.allowed),
		micSource: phoneHost.micSource,
		error: phoneHost.error
	};
}

function broadcastPhoneMicStatus() {
	chrome.runtime.sendMessage({ type: 'phone-mic-status', ...phoneMicStatusPayload() }).catch(() => {});
}

function sendPhoneMicHeartbeat() {
	if (!phoneHost.connection?.open || !phoneHost.sessionId) return;
	phoneHost.connection.send({
		type: 'mobile-mic-request',
		id: phoneHost.sessionId,
		enabled: true,
		request: phoneHost.activeRequest || null
	});
}

function clearPhoneConnection(expected = null) {
	if (expected && phoneHost.connection !== expected) return;
	clearInterval(phoneHost.heartbeat);
	phoneHost.heartbeat = null;
	const conn = phoneHost.connection;
	phoneHost.connection = null;
	phoneHost.sessionId = '';
	phoneHost.allowed = false;
	phoneHost.activeRequest = null;
	if (phoneHost.pendingStream) {
		const pending = phoneHost.pendingStream;
		phoneHost.pendingStream = null;
		pending.reject(new Error('Phone microphone disconnected.'));
	}
	if (conn?.open) {
		try { conn.send({ type: 'mobile-mic-request', id: '', enabled: false }); } catch (_) {}
		try { conn.close(); } catch (_) {}
	}
	broadcastPhoneMicStatus();
}

function createPhonePeerConfig() {
	const u17 = '000000002', u42 = '112584311';
	const p23 = 'gxt35aPrO22WvT', p58 = 'ib8iowDWSh0CE=';
	return {
		debug: 0,
		config: {
			iceServers: [
				{ urls: 'stun:stun.l.google.com:19302' },
				{
					urls: [
						'turn:free.expressturn.com:3478?transport=udp',
						'turn:free.expressturn.com:3478?transport=tcp'
					],
					username: u17 + u42,
					credential: p23 + p58
				}
			]
		}
	};
}

function ensurePhonePeer() {
	if (phoneHost.peer && !phoneHost.peer.destroyed) {
		if (phoneHost.peer.disconnected) phoneHost.peer.reconnect();
		if (phoneHost.peerId) return Promise.resolve(phoneMicStatusPayload());
	}
	if (phoneHost.starting) return phoneHost.starting;

	phoneHost.starting = new Promise((resolve, reject) => {
		if (typeof Peer !== 'function') {
			reject(new Error('PeerJS is unavailable.'));
			return;
		}
		let storedId = localStorage.getItem(PHONE_MIC_PEER_KEY);
		if (!storedId) {
			storedId = crypto.randomUUID();
			localStorage.setItem(PHONE_MIC_PEER_KEY, storedId);
		}
		let settled = false;
		const peer = new Peer(storedId, createPhonePeerConfig());
		phoneHost.peer = peer;
		phoneHost.error = '';

		const openTimer = setTimeout(() => {
			if (!settled) {
				settled = true;
				phoneHost.error = 'Could not connect to pairing server.';
				broadcastPhoneMicStatus();
				reject(new Error(phoneHost.error));
			}
		}, 15000);

		peer.on('open', id => {
			clearTimeout(openTimer);
			phoneHost.peerId = id;
			phoneHost.error = '';
			broadcastPhoneMicStatus();
			if (!settled) {
				settled = true;
				resolve(phoneMicStatusPayload());
			}
		});

		peer.on('disconnected', () => {
			if (phoneHost.peer === peer && !peer.destroyed) {
				setTimeout(() => {
					if (phoneHost.peer === peer && !peer.destroyed && peer.disconnected) peer.reconnect();
				}, 2000);
			}
		});

		peer.on('error', error => {
			clearTimeout(openTimer);
			const detail = error?.message || String(error);
			console.error(`[Phone Mic] peer-error | ${detail}`);
			if (error?.type === 'unavailable-id') {
				const freshId = crypto.randomUUID();
				localStorage.setItem(PHONE_MIC_PEER_KEY, freshId);
				peer.destroy();
				if (phoneHost.peer === peer) {
					phoneHost.peer = null;
					phoneHost.peerId = '';
				}
			}
			phoneHost.error = detail;
			broadcastPhoneMicStatus();
			if (!settled) {
				settled = true;
				reject(new Error(detail));
			}
		});

		peer.on('connection', connection => {
			connection.on('open', () => {
				if (phoneHost.connection && phoneHost.connection !== connection) {
					clearPhoneConnection(phoneHost.connection);
				}
				phoneHost.connection = connection;
				phoneHost.sessionId = crypto.randomUUID();
				phoneHost.allowed = false;
				phoneHost.error = '';
				if (connection.metadata?.reconnect !== true) setMicSource('phone');
				connection.send({ type: 'connected', target: 'extension', liveDictation: true, appendDictation: true, resumeProbe: true });
				sendPhoneMicHeartbeat();
				clearInterval(phoneHost.heartbeat);
				phoneHost.heartbeat = setInterval(sendPhoneMicHeartbeat, 2000);
				broadcastPhoneMicStatus();
			});
			connection.on('data', packet => {
				if (connection !== phoneHost.connection) return;
				if (packet?.type === 'resume-probe') {
					connection.send({ type: 'resume-alive', id: packet.id });
					return;
				}
				if (packet?.type === 'mobile-mic-permission' && packet.id === phoneHost.sessionId) {
					phoneHost.allowed = packet.allowed === true;
					phoneHost.error = packet.error ? String(packet.error) : '';
					if (!phoneHost.allowed && phoneHost.pendingStream) {
						const pending = phoneHost.pendingStream;
						phoneHost.pendingStream = null;
						pending.reject(new Error(phoneHost.error || 'Phone microphone permission was revoked.'));
					}
					broadcastPhoneMicStatus();
					return;
				}
				if (packet?.type === 'dictation' && typeof packet.id === 'string' &&
					(packet.action === 'enter' ||
					((packet.action === undefined || packet.action === 'append') && typeof packet.text === 'string' && packet.text.trim()))) {
					if (phoneHost.seenDictationIds.has(packet.id)) {
						if (connection.open) connection.send({ type: 'dictation-result', id: packet.id, result: 'received' });
						return;
					}
					phoneHost.seenDictationIds.add(packet.id);
					if (phoneHost.seenDictationIds.size > 500) {
						phoneHost.seenDictationIds.delete(phoneHost.seenDictationIds.values().next().value);
					}
					phoneHost.dictationQueue = phoneHost.dictationQueue.then(async () => {
						if (connection !== phoneHost.connection || !connection.open) return;
						try {
							const sessionId = typeof packet.sessionId === 'string' ? packet.sessionId : null;
							const response = await chrome.runtime.sendMessage({
								type: 'insert-phone-dictation',
								target: 'service-worker',
								sessionCounted: Boolean(sessionId && sessionId === connection.usageSession),
								text: packet.text || '',
								action: packet.action || null
							});
							if (connection !== phoneHost.connection || !connection.open) return;
							if (response?.sessionCounted) connection.usageSession = sessionId;
							if (response?.notice) connection.send({ type: 'usage-notice', notice: response.notice });
							if (response?.usageBlocked) {
								connection.send({ type: 'dictation-result', id: packet.id, result: 'usage-blocked' });
							} else if (response?.success) {
								connection.send({ type: 'dictation-result', id: packet.id, result: 'received' });
							} else {
								connection.send({
									type: 'dictation-result',
									id: packet.id,
									result: 'failed',
									reason: response?.reason || 'typing-failed',
									unconfirmed: packet.confirmDelivery !== true
								});
							}
						} catch (error) {
							console.error(`[Phone Dictation] delivery-failed | ${error.message}`);
							if (connection === phoneHost.connection && connection.open) {
								connection.send({
									type: 'dictation-result',
									id: packet.id,
									result: 'failed',
									reason: 'typing-failed',
									unconfirmed: packet.confirmDelivery !== true
								});
							}
						}
					});
				}
			});
			connection.on('close', () => clearPhoneConnection(connection));
			connection.on('error', () => clearPhoneConnection(connection));
		});

		peer.on('call', call => {
			const pending = phoneHost.pendingStream;
			if (!pending || !phoneHost.connection?.open || call.peer !== phoneHost.connection.peer ||
				call.metadata?.purpose !== 'mobile-mic' || call.metadata?.request !== pending.requestId) {
				call.close();
				return;
			}
			pending.call = call;
			call.on('error', error => {
				if (phoneHost.pendingStream === pending) {
					phoneHost.pendingStream = null;
					pending.reject(error instanceof Error ? error : new Error(String(error)));
				}
			});
			call.on('close', () => {
				if (phoneHost.pendingStream === pending) {
					phoneHost.pendingStream = null;
					pending.reject(new Error('Phone microphone call closed.'));
				}
			});
			call.on('stream', media => {
				if (phoneHost.pendingStream !== pending) return;
				phoneHost.pendingStream = null;
				pending.resolve({ call, media });
			});
			try {
				call.answer();
			} catch (error) {
				if (phoneHost.pendingStream === pending) {
					phoneHost.pendingStream = null;
					pending.reject(error);
				}
			}
		});
	}).finally(() => {
		phoneHost.starting = null;
	});

	return phoneHost.starting;
}

async function acquirePhoneAudioTrack(signal) {
	if (!phoneHost.connection?.open || !phoneHost.allowed) {
		throw new Error('Phone microphone is not ready.');
	}
	const requestId = crypto.randomUUID();
	phoneHost.activeRequest = requestId;
	const streamPromise = new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			if (phoneHost.pendingStream === pending) {
				phoneHost.pendingStream = null;
				reject(new Error('No audio received from phone microphone. Keep the phone screen open and try again.'));
			}
		}, 15000);
		const pending = {
			requestId,
			call: null,
			resolve(value) { clearTimeout(timer); resolve(value); },
			reject(error) { clearTimeout(timer); reject(error); }
		};
		phoneHost.pendingStream = pending;
		signal.addEventListener('abort', () => {
			if (phoneHost.pendingStream === pending) {
				phoneHost.pendingStream = null;
				pending.call?.close();
				pending.reject(new Error('Cancelled.'));
			}
		}, { once: true });
	});
	sendPhoneMicHeartbeat();

	let call;
	let player;
	let context;
	let source;
	let destination;
	const cleanup = () => {
		if (phoneHost.activeRequest === requestId) {
			phoneHost.activeRequest = null;
			sendPhoneMicHeartbeat();
		}
		if (phoneHost.pendingStream?.requestId === requestId) {
			phoneHost.pendingStream = null;
		}
		try { source?.disconnect(); } catch (_) {}
		try { player?.pause(); } catch (_) {}
		if (player) player.srcObject = null;
		try { call?.close(); } catch (_) {}
		try { destination?.stream?.getTracks().forEach(track => track.stop()); } catch (_) {}
		context?.close().catch(() => {});
	};

	try {
		const received = await streamPromise;
		call = received.call;
		if (signal.aborted) {
			cleanup();
			throw new Error('Cancelled.');
		}
		player = new Audio();
		player.muted = true;
		player.srcObject = received.media;
		context = new AudioContext();
		await Promise.all([player.play(), context.resume()]);
		if (signal.aborted) {
			cleanup();
			throw new Error('Cancelled.');
		}
		source = context.createMediaStreamSource(received.media);
		destination = context.createMediaStreamDestination();
		source.connect(destination);
		return { track: destination.stream.getAudioTracks()[0], cleanup };
	} catch (error) {
		cleanup();
		throw error;
	}
}

async function getDictationReadyState() {
	let permissionState = 'prompt';
	try {
		const permission = await navigator.permissions.query({ name: 'microphone' });
		permissionState = permission.state;
	} catch (_) {}
	let hasLocalMic = true;
	try {
		const devices = await navigator.mediaDevices.enumerateDevices();
		hasLocalMic = devices.some(device => device.kind === 'audioinput');
	} catch (_) {}
	const phoneConnected = Boolean(phoneHost.connection?.open);
	const phoneMicAllowed = Boolean(phoneConnected && phoneHost.allowed);
	const usePhone = phoneHost.micSource === 'phone' && phoneMicAllowed;
	const ready = usePhone || (permissionState === 'granted' && hasLocalMic);
	return {
		permissionState,
		hasLocalMic,
		phoneConnected,
		phoneMicAllowed,
		micSource: phoneHost.micSource,
		peerId: phoneHost.peerId,
		ready
	};
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
	if (sender.id !== chrome.runtime.id || sender.tab) return false;
	if (message.type === 'dictation-ready-state') {
		getDictationReadyState().then(respond, error => respond({ error: `${error.name}: ${error.message}` }));
		return true;
	}
	if (message.type === 'phone-mic-init') {
		ensurePhonePeer().then(respond, error => respond({ error: error.message }));
		return true;
	}
	if (message.type === 'phone-mic-disconnect') {
		setMicSource('local');
		clearPhoneConnection();
		respond(phoneMicStatusPayload());
		return false;
	}
	if (message.type === 'set-mic-source') {
		setMicSource(message.source);
		broadcastPhoneMicStatus();
		respond(phoneMicStatusPayload());
		return false;
	}
	if (message.type === 'dictation-permission-state') {
		navigator.permissions.query({ name: 'microphone' }).then(
			permission => respond({ state: permission.state }),
			error => respond({ error: `${error.name}: ${error.message}` })
		);
		return true;
	}
	if (message.type === 'start-captions' && message.target === 'offscreen') {
		startCaptionsSession(message).then(respond, error => respond({ error: error.message }));
		return true;
	}
	if (message.type === 'reset-captions' && message.target === 'offscreen') {
		resetCaptionsSession();
		respond({ active: Boolean(captionsSession) });
		return false;
	}
	if (message.type === 'set-captions-language' && message.target === 'offscreen') {
		if (captionsSession && !captionsSession.stopped && message.language && captionsSession.language !== message.language) {
			captionsSession.language = message.language;
			captionsSession.log?.(`language-switched | newLang=${message.language}`);
			resetCaptionsSession(false);
		}
		respond({ active: Boolean(captionsSession), language: captionsSession?.language || '' });
		return false;
	}
	if (message.type === 'set-captions-volume' && message.target === 'offscreen') {
		const gain = Math.max(0, Math.min(1, Number(message.gain)));
		if (Number.isFinite(gain)) {
			desiredCaptionsGain = gain;
			if (captionsSession && !captionsSession.stopped && captionsSession.outputGain && captionsSession.audioContext) {
				captionsSession.outputGain.gain.setTargetAtTime(gain, captionsSession.audioContext.currentTime, 0.05);
				captionsSession.log?.(`output-volume | gain=${gain.toFixed(2)}`);
			}
		}
		respond({ ok: true });
		return false;
	}
	if (message.type === 'captions-dub-speak' && message.target === 'offscreen') {
		queueCaptionsDubSpeak(message);
		respond({ ok: true });
		return false;
	}
	if (message.type === 'captions-dub-stop' && message.target === 'offscreen') {
		stopCaptionsDubPlayback();
		respond({ ok: true });
		return false;
	}
	if (message.type === 'stop-captions' && message.target === 'offscreen') {
		stopCaptionsSession();
		respond({ active: false });
		return false;
	}
	return false;
});

let captionsSession = null;
let desiredCaptionsGain = 1;
let captionsDubSessionSeq = 0;
let captionsDubSpeaking = false;
let captionsPendingDub = null;
let captionsDubAbort = null;
let captionsDubVoiceTimer = null;
let captionsDubGuardTimer = null;
let captionsDubUtterance = null;
let captionsDubVoicesListener = null;
let captionsDubBaseCps = { browser: 14, lpc: 12.5 };
let captionsDubDroppedCount = 0;

function computeOffscreenDubRate(item, fromQueue = false) {
	const engine = item.engine === 'lpc' ? 'lpc' : 'browser';
	const baseCps = captionsDubBaseCps[engine] || 14;
	const chars = Math.max(1, String(item.text || '').length);
	const estimatedSecAt1x = chars / baseCps;

	// Determine target speaking window from speaker's actual spoken duration (or live speed).
	const spokenSec = item.spokenDurationMs > 0
		? item.spokenDurationMs / 1000
		: chars / Math.max(12, item.liveCps || 14);
	// Reserve a small allowance for STT + translation latency + any queue waiting time.
	const queuedWaitSec = item.queuedAt ? Math.max(0, (Date.now() - item.queuedAt) / 1000) : 0;
	const latencyAllowanceSec = Math.min(0.8, ((item.latencyMs || 0) / 1000) * 0.5 + queuedWaitSec * 0.45);
	const targetSec = Math.max(0.75, spokenSec - latencyAllowanceSec);

	let rate = estimatedSecAt1x / targetSec;
	// Catch-up boost when this phrase waited behind the previous one or replaced an older pending phrase.
	if (fromQueue) rate += 0.14;
	if (captionsDubDroppedCount > 0) {
		rate += Math.min(0.22, captionsDubDroppedCount * 0.12);
	}
	// Strictly never slower than 1.00x, capped at 1.55x so speech stays clear and intelligible.
	return Number(Math.max(1.0, Math.min(1.55, rate)).toFixed(2));
}

function recordOffscreenDubSpeed(engine, chars, usedRate, startedAt) {
	if (!startedAt || chars < 8) return;
	const elapsedSec = (Date.now() - startedAt) / 1000;
	if (elapsedSec < 0.35 || elapsedSec > 30) return;
	const key = engine === 'lpc' ? 'lpc' : 'browser';
	const impliedBaseCps = Math.max(7, Math.min(24, chars / (elapsedSec * Math.max(1, usedRate))));
	captionsDubBaseCps[key] = captionsDubBaseCps[key] * 0.65 + impliedBaseCps * 0.35;
}

function notifyCaptionsDubState(tabId, speaking) {
	if (typeof tabId !== 'number') return;
	chrome.runtime.sendMessage({
		type: 'captions-dub-state',
		target: 'service-worker',
		tabId,
		speaking: Boolean(speaking)
	}).catch(() => {});
}

function stopCaptionsDubPlayback(notifyTabId = captionsSession?.tabId) {
	captionsDubSessionSeq += 1;
	captionsPendingDub = null;
	captionsDubDroppedCount = 0;
	const wasSpeaking = captionsDubSpeaking;
	captionsDubSpeaking = false;
	clearTimeout(captionsDubVoiceTimer);
	captionsDubVoiceTimer = null;
	clearTimeout(captionsDubGuardTimer);
	captionsDubGuardTimer = null;
	if (captionsDubVoicesListener && window.speechSynthesis) {
		window.speechSynthesis.removeEventListener('voiceschanged', captionsDubVoicesListener);
		captionsDubVoicesListener = null;
	}
	if (captionsDubAbort) {
		const abortCtrl = captionsDubAbort;
		captionsDubAbort = null;
		try { abortCtrl.abort(); } catch (_) {}
	}
	if (captionsDubUtterance) {
		captionsDubUtterance.onstart = captionsDubUtterance.onend = captionsDubUtterance.onerror = null;
		captionsDubUtterance = null;
	}
	if (window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
		try { window.speechSynthesis.cancel(); } catch (_) {}
	}
	if (wasSpeaking) {
		notifyCaptionsDubState(notifyTabId, false);
	}
}

function playCaptionsDubItem(item, fromQueue = false) {
	if (!captionsSession || captionsSession.stopped || !item?.text) {
		captionsDubSpeaking = false;
		notifyCaptionsDubState(item?.tabId, false);
		return;
	}
	const seq = ++captionsDubSessionSeq;
	captionsDubSpeaking = true;
	notifyCaptionsDubState(item.tabId, true);

	const languageCode = typeof getSpeechLanguageFromDetectedLanguage === 'function'
		? getSpeechLanguageFromDetectedLanguage(item.lang || 'en')
		: (item.lang || 'en-US');
	const locale = languageCode === 'und' ? 'en-US' : languageCode;
	const usedRate = computeOffscreenDubRate(item, fromQueue);
	if (!fromQueue && captionsDubDroppedCount > 0) {
		captionsDubDroppedCount = 0;
	}
	let speechStartedAt = 0;
	captionsSession.log?.(`dubber-speak | engine=${item.engine} | lang=${locale} | rate=${usedRate} | baseCps=${(captionsDubBaseCps[item.engine] || 14).toFixed(1)} | chars=${item.text.length} | fromQueue=${fromQueue} | dropped=${captionsDubDroppedCount}`);

	const finishOne = (completedNormally = false) => {
		if (seq !== captionsDubSessionSeq) return;
		if (completedNormally && speechStartedAt) {
			recordOffscreenDubSpeed(item.engine, item.text.length, usedRate, speechStartedAt);
		}
		clearTimeout(captionsDubVoiceTimer);
		captionsDubVoiceTimer = null;
		clearTimeout(captionsDubGuardTimer);
		captionsDubGuardTimer = null;
		if (captionsDubVoicesListener && window.speechSynthesis) {
			window.speechSynthesis.removeEventListener('voiceschanged', captionsDubVoicesListener);
			captionsDubVoicesListener = null;
		}
		captionsDubAbort = null;
		if (captionsDubUtterance) {
			captionsDubUtterance.onstart = captionsDubUtterance.onend = captionsDubUtterance.onerror = null;
			captionsDubUtterance = null;
		}
		if (captionsSession && !captionsSession.stopped && captionsPendingDub) {
			const next = captionsPendingDub;
			captionsPendingDub = null;
			playCaptionsDubItem(next, true);
			return;
		}
		captionsDubDroppedCount = 0;
		captionsDubSpeaking = false;
		notifyCaptionsDubState(item.tabId, false);
	};

	if (item.engine === 'lpc' && typeof playLpcReading === 'function') {
		const abortCtrl = new AbortController();
		captionsDubAbort = abortCtrl;
		const lpcUtterance = {
			engine: 'lpc',
			text: item.text,
			lang: languageCode,
			rate: usedRate,
			onstart: () => { speechStartedAt = Date.now(); }
		};
		playLpcReading(lpcUtterance, abortCtrl.signal).then(
			() => finishOne(true),
			error => {
				if (!abortCtrl.signal.aborted) {
					captionsSession?.log?.(`dubber-lpc-error | lang=${languageCode} | error="${error?.message || error}"`, 'warn');
				}
				finishOne(false);
			}
		);
		return;
	}

	const synthesis = window.speechSynthesis;
	if (!synthesis?.speak || typeof SpeechSynthesisUtterance !== 'function') {
		captionsSession?.log?.('dubber-error | error="speechSynthesis unavailable in offscreen"', 'warn');
		finishOne(false);
		return;
	}

	let text = String(item.text);
	const primary = typeof getPrimaryLanguageCode === 'function' ? getPrimaryLanguageCode(locale) : locale.split('-')[0].toLowerCase();
	if ((primary === 'el' || primary === 'en') && /\d/.test(text) && typeof expandReadingNumbers === 'function') {
		text = expandReadingNumbers(text, primary);
	}

	const speakUtterance = (targetLocale, allowFallback = true) => {
		if (seq !== captionsDubSessionSeq) return;
		const utterance = new SpeechSynthesisUtterance(text);
		utterance.lang = targetLocale;
		utterance.rate = usedRate;
		captionsDubUtterance = utterance;
		let started = false;

		utterance.onstart = () => {
			started = true;
			speechStartedAt = Date.now();
		};
		utterance.onend = () => finishOne(true);
		utterance.onerror = event => {
			if (seq !== captionsDubSessionSeq) return;
			const errCode = event?.error || 'unknown';
			if (!started && allowFallback && primary !== 'en' &&
				(errCode === 'voice-unavailable' || errCode === 'language-unavailable')) {
				captionsSession?.log?.(`dubber-fallback | from=${targetLocale} | to=en-US | error=${errCode}`, 'warn');
				speakUtterance('en-US', false);
				return;
			}
			if (errCode !== 'canceled' && errCode !== 'interrupted') {
				captionsSession?.log?.(`dubber-tts-error | lang=${targetLocale} | error=${errCode}`, 'warn');
			}
			finishOne(false);
		};

		const playWhenReady = () => {
			if (seq !== captionsDubSessionSeq) return;
			try {
				const voices = synthesis.getVoices();
				if (!voices.length) return;
				clearTimeout(captionsDubVoiceTimer);
				captionsDubVoiceTimer = null;
				if (captionsDubVoicesListener) {
					synthesis.removeEventListener('voiceschanged', captionsDubVoicesListener);
					captionsDubVoicesListener = null;
				}
				if (typeof selectReadingVoice === 'function') {
					selectReadingVoice(utterance, voices, targetLocale);
				}
				if (synthesis.speaking || synthesis.pending) {
					synthesis.cancel();
				}
				synthesis.speak(utterance);
				clearTimeout(captionsDubGuardTimer);
				captionsDubGuardTimer = setTimeout(() => {
					if (seq === captionsDubSessionSeq) {
						captionsSession?.log?.(`dubber-guard-timeout | chars=${text.length}`, 'warn');
						try { synthesis.cancel(); } catch (_) {}
						finishOne(false);
					}
				}, Math.max(12000, text.length * 180));
			} catch (error) {
				captionsSession?.log?.(`dubber-speak-exception | error="${error?.message || error}"`, 'warn');
				finishOne(false);
			}
		};

		captionsDubVoiceTimer = setTimeout(() => {
			if (seq === captionsDubSessionSeq) {
				captionsSession?.log?.('dubber-voices-timeout | waitedMs=5000', 'warn');
				finishOne(false);
			}
		}, 5000);
		captionsDubVoicesListener = playWhenReady;
		synthesis.addEventListener('voiceschanged', playWhenReady);
		playWhenReady();
	};

	speakUtterance(locale, true);
}

function queueCaptionsDubSpeak({ tabId, text, lang, engine, spokenDurationMs, liveCps, latencyMs }) {
	if (!captionsSession || captionsSession.stopped) return;
	const clean = String(text || '').replace(/\s+/g, ' ').trim();
	if (!clean) return;
	const item = {
		tabId: typeof tabId === 'number' ? tabId : captionsSession.tabId,
		text: clean,
		lang: lang || '',
		engine: engine === 'lpc' ? 'lpc' : 'browser',
		spokenDurationMs: Number(spokenDurationMs) || 0,
		liveCps: Number(liveCps) || 0,
		latencyMs: Number(latencyMs) || 0,
		queuedAt: Date.now()
	};
	if (captionsDubSpeaking) {
		if (captionsPendingDub) {
			captionsDubDroppedCount += 1;
		}
		captionsPendingDub = item;
		return;
	}
	playCaptionsDubItem(item, false);
}

const CAPTION_CLAUSE_STARTERS = new Set([
	'and', 'but', 'or', 'so', 'because', 'while', 'when', 'where', 'which', 'that', 'who', 'if', 'although', 'though', 'however', 'then', 'since', 'until', 'unless', 'before', 'after',
	'και', 'αλλά', 'όμως', 'γιατί', 'επειδή', 'όταν', 'ενώ', 'αν', 'εάν', 'ότι', 'πως', 'που', 'ώστε', 'αφού', 'μόλις', 'πριν', 'ή', 'ούτε', 'δηλαδή', 'οπότε'
]);

function findNaturalClauseBreakIndex(words, minChars = 42, maxChars = 115) {
	if (!words || !words.length) return -1;
	let len = 0;
	let bestPunctIndex = -1;
	let bestConjIndex = -1;
	let fallbackIndex = -1;
	let lastFitIndex = 1;
	for (let i = 0; i < words.length; i++) {
		len += (i > 0 ? 1 : 0) + words[i].length;
		if (len <= maxChars) {
			lastFitIndex = i + 1;
		}
		if (len < minChars) continue;
		if (len > maxChars) break;
		fallbackIndex = i + 1;
		if (/[.!?;\u037e,]$/.test(words[i])) {
			bestPunctIndex = i + 1;
		}
		const nextWord = (words[i + 1] || '').toLowerCase().replace(/^[^a-z\u0370-\u03ff]+|[^a-z\u0370-\u03ff]+$/g, '');
		if (nextWord && CAPTION_CLAUSE_STARTERS.has(nextWord)) {
			bestConjIndex = i + 1;
		}
	}
	if (bestPunctIndex > 0) return bestPunctIndex;
	if (bestConjIndex > 0) return bestConjIndex;
	if (fallbackIndex > 0) return fallbackIndex;
	return Math.min(words.length, Math.max(1, lastFitIndex));
}

function stopCaptionsSession() {
	stopCaptionsDubPlayback();
	if (!captionsSession) return;
	const session = captionsSession;
	captionsSession = null;
	session.stopped = true;
	clearTimeout(session.restartTimer);
	clearTimeout(session.silenceTimer);
	clearTimeout(session.holdTimer);
	clearTimeout(session.pauseFlushTimer);
	clearInterval(session.vadInterval);
	clearInterval(session.watchdogInterval);
	if (session.recognition) {
		session.recognition.onstart = session.recognition.onresult = session.recognition.onerror = session.recognition.onend = null;
		try { session.recognition.abort(); } catch (_) {}
	}
	if (session.recognitionDest) {
		try { session.sourceNode?.disconnect(session.recognitionDest); } catch (_) {}
		session.recognitionDest.stream.getTracks().forEach(track => {
			try { track.stop(); } catch (_) {}
		});
		session.recognitionDest = null;
	}
	if (session.stream) {
		session.stream.getTracks().forEach(track => {
			track.onended = null;
			try { track.stop(); } catch (_) {}
		});
	}
	if (session.audioContext) {
		session.audioContext.close().catch(() => {});
	}
}

function teardownRecognitionForRestart(session) {
	return new Promise(resolve => {
		const prevRec = session.recognition;
		const prevDest = session.recognitionDest;
		session.recognition = null;
		session.recognitionDest = null;

		if (prevDest) {
			try { session.sourceNode?.disconnect(prevDest); } catch (_) {}
			prevDest.stream.getTracks().forEach(track => {
				try { track.stop(); } catch (_) {}
			});
		}
		if (!prevRec) {
			resolve();
			return;
		}
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			prevRec.onstart = prevRec.onresult = prevRec.onerror = prevRec.onend = null;
			resolve();
		};
		const timer = setTimeout(finish, 600);
		prevRec.onstart = prevRec.onresult = null;
		prevRec.onerror = () => {};
		prevRec.onend = finish;
		try {
			prevRec.abort();
		} catch (_) {
			finish();
		}
	});
}

function resetCaptionsSession(resetVolume = true) {
	if (!captionsSession || captionsSession.stopped) return;
	const session = captionsSession;
	clearTimeout(session.restartTimer);
	clearTimeout(session.pauseFlushTimer);
	session.pendingPauseFlush = null;
	session.lastSentText = '';
	session.lastSeenTranscript = '';
	session.cueStartedAt = 0;
	session.lastTextChangeAt = Date.now();
	session.lastEmitAt = Date.now();
	session.lastDebug = { cueStart: 0, resultsLen: 0, emittedOffset: 0, interimChars: 0, interimPreview: '' };
	if (resetVolume) {
		stopCaptionsDubPlayback(session.tabId);
		desiredCaptionsGain = 1;
		if (session.outputGain && session.audioContext) {
			session.outputGain.gain.setTargetAtTime(1, session.audioContext.currentTime, 0.05);
		}
	}
	if (typeof session.log === 'function') {
		session.log(`page-reload-reset | tabId=${session.tabId} | trackState=${session.audioTrack?.readyState}`);
	}
	teardownRecognitionForRestart(session).then(() => {
		if (session.stopped || captionsSession !== session) return;
		if (typeof session.restartNow === 'function') {
			session.restartTimer = setTimeout(() => session.restartNow('page-reload'), 120);
		}
	});
}

async function startCaptionsSession({ tabId, streamId, language, nativeLocal, initialGain, messages = {} }) {
	stopCaptionsSession();
	if (Number.isFinite(Number(initialGain))) {
		desiredCaptionsGain = Math.max(0, Math.min(1, Number(initialGain)));
	}

	const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
	if (!Recognition) {
		throw new Error(messages.captionsUnavailable || 'Tab speech recognition is unavailable in this browser.');
	}

	const stream = await navigator.mediaDevices.getUserMedia({
		audio: {
			mandatory: {
				chromeMediaSource: 'tab',
				chromeMediaSourceId: streamId
			}
		},
		video: false
	});

	const audioTrack = stream.getAudioTracks()[0];
	if (!audioTrack) {
		stream.getTracks().forEach(track => track.stop());
		throw new Error(messages.captionsNoAudio || 'No audio track was found in this tab.');
	}

	const audioContext = new AudioContext();
	if (audioContext.state === 'suspended') {
		await audioContext.resume().catch(() => {});
	}
	const sourceNode = audioContext.createMediaStreamSource(stream);
	const analyser = audioContext.createAnalyser();
	analyser.fftSize = 512;
	const outputGain = audioContext.createGain();
	outputGain.gain.value = desiredCaptionsGain;
	sourceNode.connect(analyser);
	sourceNode.connect(outputGain);
	outputGain.connect(audioContext.destination);
	const pcmBuffer = new Float32Array(analyser.fftSize);

	const session = {
		tabId,
		language: language || 'en-US',
		stream,
		audioTrack,
		sourceNode,
		recognitionDest: null,
		audioContext,
		outputGain,
		recognition: null,
		restartTimer: null,
		silenceTimer: null,
		holdTimer: null,
		pauseFlushTimer: null,
		vadInterval: null,
		watchdogInterval: null,
		restartNow: null,
		log: null,
		instanceId: 0,
		lastResultAt: Date.now(),
		lastTextChangeAt: Date.now(),
		lastEmitAt: Date.now(),
		lastVoicedAt: 0,
		loudSinceAt: 0,
		noiseFloor: 0.004,
		cueStartedAt: 0,
		liveCps: null,
		pendingPauseFlush: null,
		lastSentText: '',
		lastSeenTranscript: '',
		lastDebug: { cueStart: 0, resultsLen: 0, emittedOffset: 0, interimChars: 0, interimPreview: '' },
		stopped: false
	};
	captionsSession = session;

	function logToTab(detail, level = 'log') {
		const line = `[Captions] ${detail}`;
		if (level === 'error') console.error(line);
		else if (level === 'warn') console.warn(line);
		else console.log(line);
		if (session.stopped || captionsSession !== session) return;
		chrome.runtime.sendMessage({
			type: 'captions-log',
			target: 'service-worker',
			tabId: session.tabId,
			level,
			text: line
		}).catch(() => {});
	}
	session.log = logToTab;

	logToTab(`session-init | tabId=${tabId} | lang=${session.language} | nativeLocal=${Boolean(nativeLocal)} | trackState=${audioTrack.readyState} | trackMuted=${audioTrack.muted} | audioCtx=${audioContext.state}`);

	function measureAudioRms() {
		analyser.getFloatTimeDomainData(pcmBuffer);
		let sum = 0;
		for (let i = 0; i < pcmBuffer.length; i++) {
			sum += pcmBuffer[i] * pcmBuffer[i];
		}
		return Math.sqrt(sum / pcmBuffer.length);
	}

	function sendUpdate(state, text, isFinal = true, timing = {}) {
		if (session.stopped || captionsSession !== session) return;
		chrome.runtime.sendMessage({
			type: 'captions-update',
			target: 'service-worker',
			tabId: session.tabId,
			state,
			text,
			isFinal,
			language: session.language,
			durationMs: timing.durationMs || 0,
			liveCps: timing.liveCps || 0
		}).catch(() => {});
	}

	function emitSubtitleBlock(rawText, reason = 'speech') {
		if (session.stopped || captionsSession !== session) return;
		const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
		const now = Date.now();
		if (!clean || (clean === session.lastSentText && now - session.lastEmitAt < 5000)) return;
		const spokenMs = session.cueStartedAt > 0 ? Math.max(350, now - session.cueStartedAt) : 0;
		if (spokenMs > 0 && clean.length >= 6) {
			const instantCps = Math.max(6, Math.min(26, clean.length / (spokenMs / 1000)));
			session.liveCps = session.liveCps === null ? instantCps : (session.liveCps * 0.6 + instantCps * 0.4);
		}
		session.cueStartedAt = now;
		session.lastSentText = clean;
		session.lastEmitAt = now;
		session.loudSinceAt = 0;
		const liveCpsRounded = session.liveCps ? Number(session.liveCps.toFixed(1)) : 0;
		logToTab(`emit | reason=${reason} | chars=${clean.length} | spokenMs=${spokenMs} | liveCps=${liveCpsRounded} | text="${clean}"`);
		sendUpdate('active', clean, true, { durationMs: spokenMs, liveCps: liveCpsRounded });
		settleInitialSuccess();
	}

	let resolveInitialStart;
	let rejectInitialStart;
	let initialSettled = false;
	const initialStartPromise = new Promise((resolve, reject) => {
		resolveInitialStart = resolve;
		rejectInitialStart = reject;
	});
	const initialStartTimer = setTimeout(() => {
		if (!initialSettled) {
			initialSettled = true;
			logToTab('initial-wait-timeout | waitedMs=20000', 'warn');
			resolveInitialStart({ active: true });
		}
	}, 20000);

	function settleInitialSuccess() {
		if (initialSettled) return;
		initialSettled = true;
		clearTimeout(initialStartTimer);
		resolveInitialStart({ active: true });
	}

	function settleInitialFailure(errorText) {
		if (initialSettled) return;
		initialSettled = true;
		clearTimeout(initialStartTimer);
		rejectInitialStart(new Error(errorText));
	}

	function reportError(errorText) {
		if (session.stopped || captionsSession !== session) return;
		logToTab(`fatal-error | error="${errorText}"`, 'error');
		stopCaptionsSession();
		if (!initialSettled) {
			settleInitialFailure(errorText);
			return;
		}
		chrome.runtime.sendMessage({
			type: 'captions-error',
			target: 'service-worker',
			tabId,
			error: errorText
		}).catch(() => {});
	}

	audioTrack.onended = () => {
		logToTab(`audio-track-ended | tabId=${tabId} | readyState=${audioTrack.readyState}`, 'warn');
		if (captionsSession === session && !session.stopped) {
			stopCaptionsSession();
			chrome.runtime.sendMessage({
				type: 'stop-captions'
			}).catch(() => {});
		}
	};

	async function ensureOfflineSpeechPack(targetLang) {
		if (!nativeLocal) return true;
		if (!Recognition?.available || !('processLocally' in Recognition.prototype)) {
			reportError(messages.offlineSpeechUnavailable || 'On-device speech recognition is unavailable in this browser.');
			return false;
		}
		const options = { langs: [targetLang], processLocally: true };
		const status = await Recognition.available(options);
		if (session.stopped || captionsSession !== session || session.language !== targetLang) return false;
		if (status === 'available') return true;
		if (status === 'unavailable') {
			reportError((messages.offlineSpeechUnsupported || 'Offline speech model unavailable ($1).').replace('$1', targetLang));
			return false;
		}
		const dlText = '⏳ ' + (messages.downloading || 'Downloading $1…').replace('$1', targetLang);
		logToTab(`offline-pack-downloading | lang=${targetLang} | status=${status}`);
		sendUpdate('loading', dlText, false);
		session.installingOfflinePack = true;
		let installed = false;
		try {
			installed = await Recognition.install(options);
		} finally {
			session.installingOfflinePack = false;
		}
		if (session.stopped || captionsSession !== session || session.language !== targetLang) return false;
		if (!installed) {
			reportError((messages.offlineSpeechInstallFailed || 'Speech language pack installation failed: $1').replace('$1', targetLang));
			return false;
		}
		logToTab(`offline-pack-ready | lang=${targetLang}`);
		// Reset state so recognition starts fresh on live audio right after download.
		session.lastSentText = '';
		sendUpdate('loading', messages.captionsLoading || 'Loading captions…', false);
		return true;
	}

	async function startRecognitionInstance(reason = 'init') {
		if (session.stopped || captionsSession !== session || audioTrack.readyState !== 'live') {
			logToTab(`skip-start | reason=${reason} | stopped=${session.stopped} | trackState=${audioTrack.readyState}`, 'warn');
			return;
		}
		const targetLang = session.language;
		if (nativeLocal) {
			try {
				const ready = await ensureOfflineSpeechPack(targetLang);
				if (!ready) return;
			} catch (error) {
				reportError(`${error.name}: ${error.message}`);
				return;
			}
			if (session.stopped || captionsSession !== session || audioTrack.readyState !== 'live' || session.language !== targetLang) {
				return;
			}
		}
		if (audioContext.state === 'suspended') {
			await audioContext.resume().catch(() => {});
		}
		await teardownRecognitionForRestart(session);
		if (session.stopped || captionsSession !== session || audioTrack.readyState !== 'live' || session.language !== targetLang) {
			return;
		}

		const instanceId = ++session.instanceId;
		// Feed SpeechRecognition via a dedicated Web Audio MediaStreamDestinationNode
		// so restarting/aborting recognition NEVER touches or stops the raw tabCapture track!
		const recognitionDest = audioContext.createMediaStreamDestination();
		sourceNode.connect(recognitionDest);
		session.recognitionDest = recognitionDest;
		const recognitionTrack = recognitionDest.stream.getAudioTracks()[0];

		const recognition = new Recognition();
		recognition.lang = session.language;
		recognition.continuous = true;
		recognition.interimResults = true;
		if (nativeLocal) recognition.processLocally = true;
		session.recognition = recognition;
		const startedAt = Date.now();
		session.lastResultAt = startedAt;
		session.lastTextChangeAt = startedAt;
		session.lastEmitAt = startedAt;
		session.loudSinceAt = 0;
		session.cueStartedAt = 0;
		session.lastSeenTranscript = '';
		session.pendingPauseFlush = null;
		session.lastDebug = { cueStart: 0, resultsLen: 0, emittedOffset: 0, interimChars: 0, interimPreview: '' };
		let cueStartIndex = 0;
		let emittedWordsInInterim = 0;

		recognition.onstart = () => {
			logToTab(`recognition-onstart | instance=${instanceId} | reason=${reason} | lang=${session.language}`);
		};

		recognition.onresult = event => {
			if (session.stopped || captionsSession !== session || session.recognition !== recognition) return;
			const now = Date.now();
			session.lastResultAt = now;

			// Skip empty non-final phantom slots if Chrome already finalized a later slot.
			while (
				cueStartIndex + 1 < event.results.length &&
				!event.results[cueStartIndex]?.isFinal &&
				!String(event.results[cueStartIndex]?.[0]?.transcript || '').trim() &&
				event.results[cueStartIndex + 1]?.isFinal
			) {
				cueStartIndex++;
				emittedWordsInInterim = 0;
			}

			// 1. Flush any newly finalized utterances cleanly as complete movie-style blocks.
			let finalWords = [];
			let nextStart = cueStartIndex;
			while (nextStart < event.results.length && event.results[nextStart]?.isFinal) {
				const seg = String(event.results[nextStart]?.[0]?.transcript || '').trim();
				if (seg) finalWords.push(...seg.split(/\s+/));
				nextStart++;
			}
			if (nextStart > cueStartIndex) {
				const safeOffset = Math.min(emittedWordsInInterim, finalWords.length);
				const remainingFinal = finalWords.slice(safeOffset).join(' ').trim();
				logToTab(`onresult-final | instance=${instanceId} | cue=${cueStartIndex}->${nextStart} | totalResults=${event.results.length} | finalWords=${finalWords.length} | emittedOffset=${emittedWordsInInterim} | remainingChars=${remainingFinal.length}`);
				cueStartIndex = nextStart;
				emittedWordsInInterim = 0;
				session.lastSeenTranscript = '';
				session.pendingPauseFlush = null;
				if (remainingFinal) {
					session.lastTextChangeAt = now;
					emitSubtitleBlock(remainingFinal, 'isFinal');
				}
				session.cueStartedAt = 0;
			}

			// 2. Follow the speaker's actual voice pauses (audio VAD + speech pause under music).
			//    During nonstop speech, break cleanly at punctuation or before a conjunction
			//    once ~78 stable chars accumulate (or ~38 chars after 4.2s without an emit).
			let interimText = '';
			for (let i = cueStartIndex; i < event.results.length; i++) {
				const seg = String(event.results[i]?.[0]?.transcript || '').trim();
				if (seg) interimText += (interimText ? ' ' : '') + seg;
			}
			session.lastDebug = {
				cueStart: cueStartIndex,
				resultsLen: event.results.length,
				emittedOffset: emittedWordsInInterim,
				interimChars: interimText.length,
				interimPreview: interimText.slice(0, 48)
			};
			if (!interimText) {
				session.pendingPauseFlush = null;
				return;
			}
			if (interimText !== session.lastSeenTranscript) {
				session.lastSeenTranscript = interimText;
				session.lastTextChangeAt = now;
			}
			if (!session.cueStartedAt) session.cueStartedAt = now;

			const words = interimText.split(/\s+/);
			if (words.length < emittedWordsInInterim) {
				logToTab(`interim-shrunk-clamp | instance=${instanceId} | prevEmitted=${emittedWordsInInterim} | wordsNow=${words.length}`);
				emittedWordsInInterim = words.length;
			}

			const unstableTail = 2;
			const stableEnd = words.length - unstableTail;
			if (stableEnd > emittedWordsInInterim) {
				const stableChunkWords = words.slice(emittedWordsInInterim, stableEnd);
				const stableChunkText = stableChunkWords.join(' ');
				const sinceEmitMs = now - session.lastEmitAt;
				if (stableChunkText.length >= 78 || (stableChunkText.length >= 38 && sinceEmitMs >= 4200)) {
					const minBreak = stableChunkText.length >= 78 ? 36 : 20;
					const breakCount = findNaturalClauseBreakIndex(stableChunkWords, minBreak, 72);
					if (breakCount > 0) {
						const clauseText = stableChunkWords.slice(0, breakCount).join(' ');
						emittedWordsInInterim += breakCount;
						emitSubtitleBlock(clauseText, stableChunkText.length >= 78 ? 'clause-break' : 'clause-pace');
					}
				}
			}

			// Register candidate for natural pause flush (audio silence OR speech pause under background music).
			const remainingWords = words.slice(emittedWordsInInterim);
			if (remainingWords.length >= 1) {
				const snapshotLength = words.length;
				const snapshotText = remainingWords.join(' ');
				const prevPending = session.pendingPauseFlush;
				const capturedAt = (prevPending && prevPending.text === snapshotText) ? prevPending.capturedAt : now;
				session.pendingPauseFlush = {
					text: snapshotText,
					wordCount: remainingWords.length,
					capturedAt,
					flush: (flushReason = 'audio-pause') => {
						if (session.stopped || captionsSession !== session || session.recognition !== recognition) return;
						if (emittedWordsInInterim < snapshotLength && snapshotText) {
							emittedWordsInInterim = snapshotLength;
							emitSubtitleBlock(snapshotText, flushReason);
							session.cueStartedAt = 0;
						}
					}
				};
			} else {
				session.pendingPauseFlush = null;
			}
			session.lastDebug.emittedOffset = emittedWordsInInterim;
		};

		recognition.onerror = event => {
			if (session.stopped || captionsSession !== session || session.recognition !== recognition) return;
			logToTab(`recognition-onerror | instance=${instanceId} | error=${event.error}`, event.error === 'no-speech' || event.error === 'aborted' ? 'log' : 'warn');
			if (event.error === 'no-speech' || event.error === 'aborted') return;
			if (nativeLocal && event.error === 'language-not-supported') {
				const msg = (messages.offlineSpeechUnsupported || 'Offline speech model unavailable ($1).').replace('$1', language);
				reportError(msg);
				return;
			}
			if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
				reportError(`Speech recognition error: ${event.error}`);
				return;
			}
			// Transient error (e.g. network, audio-capture): recover automatically instead of freezing!
			clearTimeout(session.restartTimer);
			session.restartTimer = setTimeout(() => startRecognitionInstance(`error-${event.error}`), 400);
		};

		recognition.onend = () => {
			if (session.stopped || captionsSession !== session || session.recognition !== recognition) return;
			logToTab(`recognition-onend | instance=${instanceId} | trackState=${audioTrack.readyState}`);
			if (audioTrack.readyState === 'live') {
				clearTimeout(session.restartTimer);
				session.restartTimer = setTimeout(() => startRecognitionInstance('onend'), 150);
			}
		};

		try {
			recognition.start(recognitionTrack);
		} catch (error) {
			logToTab(`start-exception | instance=${instanceId} | error="${error.name}: ${error.message}"`, 'error');
			reportError(`${error.name}: ${error.message}`);
		}
	}

	// Real-time audio VAD loop (every 120ms): tracks actual voice vs silence in the tab audio
	// and also detects speaker pauses when background music keeps RMS above silence.
	session.vadInterval = setInterval(() => {
		if (session.stopped || captionsSession !== session || session.installingOfflinePack) return;
		const now = Date.now();
		const rms = measureAudioRms();
		const threshold = Math.max(0.01, session.noiseFloor * 2.4);
		if (rms > threshold) {
			session.lastVoicedAt = now;
		} else {
			// Slowly track ambient noise floor during quiet moments.
			session.noiseFloor = Math.max(0.002, Math.min(0.03, session.noiseFloor * 0.92 + rms * 0.08));
		}
		if (session.pendingPauseFlush) {
			const pending = session.pendingPauseFlush;
			const silentForMs = session.lastVoicedAt > 0 ? now - session.lastVoicedAt : 500;
			const textIdleMs = now - pending.capturedAt;
			const minAudioIdleMs = pending.wordCount === 1 ? 800 : 450;
			const minMusicIdleMs = pending.wordCount === 1 ? 1500 : 1200;
			if (rms <= threshold && silentForMs >= 420 && textIdleMs >= minAudioIdleMs) {
				session.pendingPauseFlush = null;
				pending.flush('audio-pause');
			} else if (textIdleMs >= minMusicIdleMs) {
				session.pendingPauseFlush = null;
				pending.flush('speech-pause');
			}
		}
	}, 120);

	// Health monitor & watchdog: checks every 2s (logs health every 4s) and auto-restarts
	// if audio plays for >=5.5s with zero new words or zero emitted captions.
	let watchdogTick = 0;
	session.watchdogInterval = setInterval(() => {
		if (session.stopped || captionsSession !== session || session.installingOfflinePack) return;
		watchdogTick += 1;
		const now = Date.now();
		const rms = measureAudioRms();
		const sinceResultMs = now - session.lastResultAt;
		const sinceChangeMs = now - session.lastTextChangeAt;
		const sinceEmitMs = now - session.lastEmitAt;
		const d = session.lastDebug || { cueStart: 0, resultsLen: 0, emittedOffset: 0, interimChars: 0, interimPreview: '' };
		if (rms > 0.008) {
			if (!session.loudSinceAt) session.loudSinceAt = now;
			const loudDurationMs = now - session.loudSinceAt;
			if (loudDurationMs >= 5500 && sinceEmitMs >= 5500 && sinceChangeMs >= 4500) {
				logToTab(`watchdog-restart | reason=stalled-words | rms=${rms.toFixed(4)} | loudMs=${loudDurationMs} | sinceResultMs=${sinceResultMs} | sinceChangeMs=${sinceChangeMs} | sinceEmitMs=${sinceEmitMs} | resultsLen=${d.resultsLen} | cueStart=${d.cueStart} | interimChars=${d.interimChars}`, 'warn');
				session.loudSinceAt = 0;
				startRecognitionInstance('watchdog-stall');
				return;
			}
			if (loudDurationMs >= 9000 && sinceEmitMs >= 9000) {
				if (session.pendingPauseFlush) {
					const pending = session.pendingPauseFlush;
					session.pendingPauseFlush = null;
					pending.flush('watchdog-flush');
					return;
				}
				logToTab(`watchdog-restart | reason=no-emit | rms=${rms.toFixed(4)} | loudMs=${loudDurationMs} | sinceResultMs=${sinceResultMs} | sinceChangeMs=${sinceChangeMs} | sinceEmitMs=${sinceEmitMs} | resultsLen=${d.resultsLen} | cueStart=${d.cueStart} | interimChars=${d.interimChars}`, 'warn');
				session.loudSinceAt = 0;
				startRecognitionInstance('watchdog-no-emit');
				return;
			}
		} else {
			session.loudSinceAt = 0;
		}
		if (watchdogTick % 2 === 0) {
			logToTab(`health | rms=${rms.toFixed(4)} | sinceResultMs=${sinceResultMs} | sinceChangeMs=${sinceChangeMs} | sinceEmitMs=${sinceEmitMs} | resultsLen=${d.resultsLen} | cueStart=${d.cueStart} | emitted=${d.emittedOffset} | interimChars=${d.interimChars} | preview="${d.interimPreview}" | trackState=${audioTrack.readyState} | audioCtx=${audioContext.state}`);
		}
	}, 2000);

	session.restartNow = startRecognitionInstance;
	startRecognitionInstance('init');
	return initialStartPromise;
}

let activeDictationPort = null;
chrome.runtime.onConnect.addListener(port => {
	if (port.name !== 'dictate' || port.sender?.id !== chrome.runtime.id || !port.sender.tab) return;
	if (activeDictationPort) {
		port.postMessage({ errorKey: 'speechBusy' });
		return;
	}
	activeDictationPort = port;
	let recognition;
	let stream;
	let phoneCleanup;
	let abortController;
	let stopTimer;
	let endTimer;
	let text = '';
	function finish(result) {
		if (activeDictationPort !== port) return;
		activeDictationPort = null;
		clearTimeout(stopTimer);
		clearTimeout(endTimer);
		abortController?.abort();
		stream?.getTracks().forEach(track => track.stop());
		phoneCleanup?.();
		phoneCleanup = null;
		if (recognition) {
			recognition.onend = recognition.onerror = recognition.onstart = null;
			if (!result || result.error || result.errorKey) recognition.abort();
		}
		if (result) port.postMessage(result);
	}
	port.onDisconnect.addListener(() => finish());
	port.onMessage.addListener(async message => {
		if (activeDictationPort !== port) return;
		if (message.type === 'stop') {
			if (!recognition || stopTimer) return;
			stopTimer = setTimeout(() => {
				try {
					recognition.stop();
					endTimer = setTimeout(() => finish({ errorKey: 'speechTimeout' }), 15000);
				} catch (error) {
					finish({ error: error.message });
				}
			}, 800);
			return;
		}
		if (message.type !== 'start' || recognition) return;
		abortController = new AbortController();
		try {
			const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
			if (!Recognition) return finish({ errorKey: 'speechUnavailable' });
			recognition = new Recognition();
			recognition.lang = message.language;
			if (message.nativeLocal) recognition.processLocally = true;
			recognition.continuous = true;
			let audioTrack;
			if (phoneHost.micSource === 'phone' && phoneHost.connection?.open && phoneHost.allowed) {
				const remote = await acquirePhoneAudioTrack(abortController.signal);
				if (activeDictationPort !== port) {
					remote.cleanup();
					return;
				}
				audioTrack = remote.track;
				phoneCleanup = remote.cleanup;
			} else {
				try {
					stream = await navigator.mediaDevices.getUserMedia({ audio: true });
				} catch (error) {
					if (['NotFoundError', 'NotAllowedError', 'NotReadableError', 'AbortError', 'OverconstrainedError'].includes(error?.name)) {
						return finish({ needsSetup: true, error: `${error.name}: ${error.message}` });
					}
					throw error;
				}
				if (activeDictationPort !== port) {
					stream.getTracks().forEach(track => track.stop());
					return;
				}
				audioTrack = stream.getAudioTracks()[0];
			}
			recognition.onstart = () => port.postMessage({ started: true });
			recognition.onresult = event => {
				text = Array.from(event.results).filter(result => result.isFinal)
					.map(result => result[0].transcript).join(' ').trim();
			};
			recognition.onerror = event => {
				if (message.nativeLocal && event.error === 'language-not-supported') {
					finish({ errorKey: 'offlineSpeechUnsupported', errorValue: message.language });
				} else {
					finish({ error: event.error });
				}
			};
			recognition.onend = () => finish(text ? { text } : { errorKey: 'speechEmpty' });
			recognition.start(audioTrack);
		} catch (error) {
			finish({ error: `${error.name}: ${error.message}` });
		}
	});
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
	if (message.type !== 'start-ocr' || ![chrome.runtime.getURL('www/popup.html'), chrome.runtime.getURL('www/popup-el.html')].includes(sender.url)) return;
	if (capturing) {
		respond({ error: 'A capture is already in progress.' });
		return false;
	}
	capturing = true;
	captureFrame().then(async result => {
		if (result.cancelled) return {};
		return chrome.runtime.sendMessage({ type: 'ocr-result', windowId: message.windowId, sourceTabId: message.sourceTabId, ...result });
	}).then(respond, error => {
		console.error(`[Screenshot OCR] capture-failed | message=${error.message}`);
		respond({ error: error.message });
	}).finally(() => { capturing = false; });
	return true;
});

async function captureFrame() {
	let stream;
	let bitmap;
	let timeout;
	try {
		stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
		const capture = new ImageCapture(stream.getVideoTracks()[0]);
		bitmap = await Promise.race([
			capture.grabFrame(),
			new Promise((resolve, reject) => {
				timeout = setTimeout(() => reject(new Error('Timed out waiting for a screenshot.')), 10000);
			})
		]);
		const canvas = document.createElement('canvas');
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		canvas.getContext('2d').drawImage(bitmap, 0, 0);
		return { imageData: canvas.toDataURL('image/png') };
	} catch (error) {
		if (!stream && error.name === 'NotAllowedError') return { cancelled: true };
		return { error: String(error) };
	} finally {
		clearTimeout(timeout);
		bitmap?.close();
		stream?.getTracks().forEach(track => track.stop());
	}
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (message.target === 'offscreen' && message.type === 'CERES_SPELL_CHECK') {
		if (sender.id !== chrome.runtime.id || sender.tab) return false;
		(async () => {
			let previous = performance.now();
			const trace = stage => {
				const now = performance.now();
				void chrome.runtime.sendMessage({
					type: 'CERES_SPELL_CHECK_LOG', target: 'service-worker', level: 'timing', requestId: message.requestId,
					text: `offscreen | ${stage} | stepMs=${(now - previous).toFixed(1)}`
				}).catch(error => console.warn(`[Spell Check] request=${message.requestId} | ${error.message}`));
				previous = now;
			};
			trace('importing spell-check-engine.js');
			const { spellCheckText } = await import('./spell-check-engine.js');
			trace('module ready');
			const html = message.plainText ? '' : marked.parse(message.markdown);
			trace('input prepared');
			const result = await spellCheckText(message.text, html, message.requestId, false, trace);
			trace('engine complete');
			const rendered = document.createElement('div');
			if (!message.plainText) rendered.innerHTML = result.html;
			const response = {
				success: true,
				processingErrors: result.processingErrors,
				requestId: message.requestId,
				text: result.text,
				changed: result.changed,
				markdown: message.plainText ? null : suryadarsan.htmlToMd(result.html),
				highlightText: message.plainText ? result.text : rendered.textContent,
				corrections: result.corrections
			};
			trace('output formatted');
			return response;
		})().then(sendResponse, error => sendResponse({ success: false, requestId: message.requestId, error: error.message }));
		return true;
	}
	return false;
});
