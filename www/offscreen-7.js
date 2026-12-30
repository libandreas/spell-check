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
							const response = await chrome.runtime.sendMessage({
								type: 'insert-phone-dictation',
								target: 'service-worker',
								text: packet.text || '',
								action: packet.action || null
							});
							if (connection !== phoneHost.connection || !connection.open) return;
							if (response?.trialExpired) {
								connection.send({ type: 'trial-expired' });
								connection.send({ type: 'dictation-result', id: packet.id, result: 'trial' });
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
	if (message.type === 'stop-captions' && message.target === 'offscreen') {
		stopCaptionsSession();
		respond({ active: false });
		return false;
	}
	return false;
});

let captionsSession = null;

const CAPTION_CLAUSE_STARTERS = new Set([
	'and', 'but', 'or', 'so', 'because', 'while', 'when', 'where', 'which', 'that', 'who', 'if', 'although', 'though', 'however', 'then', 'since', 'until', 'unless', 'before', 'after',
	'και', 'αλλά', 'όμως', 'γιατί', 'επειδή', 'όταν', 'ενώ', 'αν', 'εάν', 'ότι', 'πως', 'που', 'ώστε', 'αφού', 'μόλις', 'πριν', 'ή', 'ούτε', 'δηλαδή', 'οπότε'
]);

function findNaturalClauseBreakIndex(words, minChars = 42, maxChars = 115) {
	let len = 0;
	let bestPunctIndex = -1;
	let bestConjIndex = -1;
	let fallbackIndex = -1;
	for (let i = 0; i < words.length; i++) {
		len += (i > 0 ? 1 : 0) + words[i].length;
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
	return fallbackIndex;
}

function stopCaptionsSession() {
	if (!captionsSession) return;
	const session = captionsSession;
	captionsSession = null;
	session.stopped = true;
	clearTimeout(session.restartTimer);
	clearTimeout(session.silenceTimer);
	clearTimeout(session.holdTimer);
	if (session.recognition) {
		session.recognition.onstart = session.recognition.onresult = session.recognition.onerror = session.recognition.onend = null;
		try { session.recognition.abort(); } catch (_) {}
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

async function startCaptionsSession({ tabId, streamId, language, nativeLocal, messages = {} }) {
	stopCaptionsSession();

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
	const sourceNode = audioContext.createMediaStreamSource(stream);
	sourceNode.connect(audioContext.destination);

	const session = {
		tabId,
		language: language || 'en-US',
		stream,
		audioTrack,
		audioContext,
		recognition: null,
		restartTimer: null,
		silenceTimer: null,
		holdTimer: null,
		lastSentText: '',
		stopped: false
	};
	captionsSession = session;

	function sendUpdate(state, text, isFinal = true) {
		if (session.stopped || captionsSession !== session) return;
		chrome.runtime.sendMessage({
			type: 'captions-update',
			target: 'service-worker',
			tabId: session.tabId,
			state,
			text,
			isFinal,
			language: session.language
		}).catch(() => {});
	}

	function emitSubtitleBlock(rawText) {
		if (session.stopped || captionsSession !== session) return;
		const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
		if (!clean || clean === session.lastSentText) return;
		session.lastSentText = clean;
		sendUpdate('active', clean, true);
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
		if (captionsSession === session && !session.stopped) {
			stopCaptionsSession();
			chrome.runtime.sendMessage({
				type: 'stop-captions'
			}).catch(() => {});
		}
	};

	function startRecognitionInstance() {
		if (session.stopped || captionsSession !== session || audioTrack.readyState !== 'live') return;
		const recognition = new Recognition();
		recognition.lang = session.language;
		recognition.continuous = true;
		recognition.interimResults = true;
		if (nativeLocal) recognition.processLocally = true;
		session.recognition = recognition;
		let cueStartIndex = 0;
		let emittedWordsInInterim = 0;

		recognition.onstart = () => {};

		recognition.onresult = event => {
			if (session.stopped || captionsSession !== session) return;

			// 1. Flush any newly finalized utterances cleanly as complete movie-style blocks.
			let finalWords = [];
			let nextStart = cueStartIndex;
			while (nextStart < event.results.length && event.results[nextStart]?.isFinal) {
				const seg = String(event.results[nextStart]?.[0]?.transcript || '').trim();
				if (seg) finalWords.push(...seg.split(/\s+/));
				nextStart++;
			}
			if (nextStart > cueStartIndex) {
				const remainingFinal = finalWords.slice(emittedWordsInInterim).join(' ').trim();
				cueStartIndex = nextStart;
				emittedWordsInInterim = 0;
				if (remainingFinal) {
					emitSubtitleBlock(remainingFinal);
				}
			}

			// 2. Prefer natural speech pauses (isFinal). Only split nonstop speech
			//    once the buffered stable text exceeds ~115 chars, and break at
			//    punctuation or before a natural conjunction.
			let interimText = '';
			for (let i = cueStartIndex; i < event.results.length; i++) {
				const seg = String(event.results[i]?.[0]?.transcript || '').trim();
				if (seg) interimText += (interimText ? ' ' : '') + seg;
			}
			if (!interimText) return;

			const words = interimText.split(/\s+/);
			const unstableTail = 3;
			const stableEnd = words.length - unstableTail;
			if (stableEnd <= emittedWordsInInterim) return;

			const stableChunkWords = words.slice(emittedWordsInInterim, stableEnd);
			const stableChunkText = stableChunkWords.join(' ');
			// Keep at least ~40 chars buffered for the continuation up to isFinal
			// so neither the early chunk nor the final remainder is a tiny orphan fragment.
			if (stableChunkText.length >= 125) {
				const breakCount = findNaturalClauseBreakIndex(stableChunkWords, 50, 82);
				if (breakCount > 0) {
					const clauseText = stableChunkWords.slice(0, breakCount).join(' ');
					emittedWordsInInterim += breakCount;
					emitSubtitleBlock(clauseText);
				}
			}
		};

		recognition.onerror = event => {
			if (session.stopped || captionsSession !== session) return;
			if (event.error === 'no-speech' || event.error === 'aborted') return;
			if (nativeLocal && event.error === 'language-not-supported') {
				const msg = (messages.offlineSpeechUnsupported || 'Offline speech model unavailable ($1).').replace('$1', language);
				reportError(msg);
				return;
			}
			reportError(`Speech recognition error: ${event.error}`);
		};

		recognition.onend = () => {
			if (session.stopped || captionsSession !== session) return;
			if (audioTrack.readyState === 'live') {
				clearTimeout(session.restartTimer);
				session.restartTimer = setTimeout(startRecognitionInstance, 150);
			}
		};

		try {
			recognition.start(audioTrack);
		} catch (error) {
			reportError(`${error.name}: ${error.message}`);
		}
	}

	startRecognitionInstance();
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
