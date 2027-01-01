'use strict';

const desktopPage = document.getElementById('computer-qr') !== null;
const linuxDesktop = desktopPage && window.computerHostOS === 'linux';
const manualPairing = desktopPage && DESKTOP_MANUAL_PAIRING;
async function loadLocalPeerId() {
	if (!navigator.locks) throw new Error('Device pairing requires Web Locks in a secure browser connection.');
	return navigator.locks.request('dictate-peer-identity', () => {
		const key = desktopPage ? 'dictate-peer-id' : '.skia/host-peer-id.txt';
		const stored = localStorage.getItem(key);
		if (stored) return stored;
		const id = crypto.randomUUID();
		localStorage.setItem(key, id);
		return id;
	});
}
let computerPeer;
let activeConnection = null;
let pendingInvitation = null;
let incomingPhone = null;
const partnerKey = desktopPage ? 'dictate-last-phone' : 'dictate-last-computer';
let lastPartner = localStorage.getItem(partnerKey);
// ΜΕΘΟΔΟΣ ΕΠΑΝΑΣΥΝΔΕΣΗΣ: κράτησε ενεργή μία από τις δύο γραμμές.
// const announceBeforeReconnect = false; // Απευθείας κλήση στην τελευταία συσκευή.
const announceBeforeReconnect = true; // Το κινητό επιλέγει ανάμεσα στους συζευγμένους υπολογιστές που περιμένουν.
let cancelOutgoingAttempt = null;
let phoneRetryTimer;
let phoneRetryDelay = 1000;
let invitedComputer = null;
let phoneAttempt = 0;
const pairedComputers = new Set(JSON.parse(localStorage.getItem('dictate-paired-computers') || '[]'));
if (!desktopPage && lastPartner) pairedComputers.add(lastPartner);
const peerTargetsKey = 'dictate-peer-targets';
const peerTargets = (() => {
	try { return JSON.parse(localStorage.getItem(peerTargetsKey) || '{}') || {}; }
	catch (_) { return {}; }
})();
function rememberPeerTarget(peerId, target) {
	if (desktopPage || !peerId || !['desktop', 'extension'].includes(target)) return;
	if (peerTargets[peerId] === target) return;
	peerTargets[peerId] = target;
	try { localStorage.setItem(peerTargetsKey, JSON.stringify(peerTargets)); } catch (_) {}
}
const dictationTargetSelect = document.getElementById('dictation-target');
const dictationTargetKey = 'dictate-target-mode';
let dictationTargetMode = localStorage.getItem(dictationTargetKey);
if (!['both', 'desktop', 'extension'].includes(dictationTargetMode)) dictationTargetMode = 'both';
if (dictationTargetSelect) {
	dictationTargetSelect.value = dictationTargetMode;
	dictationTargetSelect.addEventListener('change', () => {
		dictationTargetMode = ['both', 'desktop', 'extension'].includes(dictationTargetSelect.value) ? dictationTargetSelect.value : 'both';
		try { localStorage.setItem(dictationTargetKey, dictationTargetMode); } catch (_) {}
		if (activeConnection && !matchesTargetMode(activeConnection.peer)) {
			selectConnection(null);
		} else {
			triedComputers.clear();
			reconnectLastPartner();
		}
	});
}
function matchesTargetMode(peerId) {
	if (desktopPage || dictationTargetMode === 'both') return true;
	const known = peerTargets[peerId];
	if (dictationTargetMode === 'desktop') return known !== 'extension';
	if (dictationTargetMode === 'extension') return known !== 'desktop';
	return true;
}
const availableComputers = new Map();
const triedComputers = new Set();
let claimStarted = performance.now();
let phoneClaim = null;
let claimTimer;

const iceOutput = document.getElementById('ice-output');
function logIce(message, level = 'info') {
	const line = '[ICE] ' + message;
	console[level](line);
	if (!iceOutput) return;
	iceOutput.append(new Date().toISOString() + ' [' + level + '] ' + line + '\n');
	if (iceOutput.childNodes.length > 500) iceOutput.firstChild.remove();
}
document.getElementById('copy-ice-logs')?.addEventListener('click', async () => {
	try {
		await navigator.clipboard.writeText(iceOutput.textContent);
		trigger_correct('Debug logs copied.');
	} catch (error) {
		trigger_error(error);
		window.getSelection()?.selectAllChildren(iceOutput);
	}
});

const turnMode = document.getElementById('turn-mode');
const turnDescription = document.getElementById('turn-description');
const turnStatus = document.getElementById('turn-status');
const turnModeKey = 'dictate-turn-mode';
const turnDescriptions = {
	auto: 'Prefer a direct connection and use TURN if needed.',
	none: 'Do not use a TURN server on this device.',
	required: 'Always connect through TURN.'
};
let iceConfig;

function updateTurnStatus() {
	if (!turnStatus) return;
	turnStatus.textContent = activeConnection?.open
		? 'Current connection: ' + (activeConnection.turnRoute || 'Checking route…')
		: 'No active connection.';
}

function configureTurn(mode) {
	const defaults = window.peerjs.util.defaultConfig;
	const u17 = '000000002', u42 = '112584311';
	const p23 = 'gxt35aPrO22WvT', p58 = 'ib8iowDWSh0CE=';
	const configuredServers = [
		{ urls: 'stun:stun.l.google.com:19302' },
		// PeerJS discontinued its public TURN service.
		// { urls: [
		// 	'turn:eu-0.turn.peerjs.com:3478',
		// 	'turn:us-0.turn.peerjs.com:3478'
		// ], username: 'peerjs', credential: 'peerjsp' },
	];
	if (u17 && u42 && p23 && p58) {
		configuredServers.push({
			urls: [
				'turn:free.expressturn.com:3478?transport=udp',
				'turn:free.expressturn.com:3478?transport=tcp'
			],
			username: u17 + u42,
			credential: p23 + p58
		});
	}
	const iceServers = configuredServers.flatMap(server => {
		const urls = [server.urls].flat().filter(url => {
			const relay = /^turns?:/i.test(url);
			return mode === 'auto' || (mode === 'required' ? relay : !relay);
		});
		return urls.length ? [{ ...server, urls }] : [];
	});
	iceConfig = { ...defaults, iceServers, iceTransportPolicy: mode === 'required' ? 'relay' : 'all' };
	if (computerPeer) computerPeer.options.config = iceConfig;
	if (turnMode) {
		const servers = iceServers.flatMap(server => server.urls).filter(url => /^turns?:/i.test(url));
		turnMode.value = mode;
		turnDescription.textContent = turnDescriptions[mode] + ' Applies to new connections.' +
			(servers.length ? ' Configured TURN servers: ' + servers.join(', ') :
				mode === 'required' ? ' No TURN server configured. New connections cannot open.' :
				mode === 'auto' ? ' No TURN server configured. Direct connections only.' : '');
		updateTurnStatus();
	}
	logIce('TURN mode=' + mode);
}
const savedTurnMode = localStorage.getItem(turnModeKey);
configureTurn(Object.hasOwn(turnDescriptions, savedTurnMode) ? savedTurnMode : 'auto');
turnMode?.addEventListener('change', () => {
	configureTurn(turnMode.value);
	try { localStorage.setItem(turnModeKey, turnMode.value); }
	catch (error) { trigger_error(error); }
});

function showPeerError(error, automatic = false) {
	if (error?.notificationShown) return;
	const type = error?.type || 'PeerJS';
	const detail = formatOriginalError(error);
	const reason = error?.message ? '' : error?.reason || error?.stack || '';
	const message = '[' + type + '] ' + detail + (reason ? ' ' + reason : '');
	// Linux also reports ICE failures after a channel opened, including QR pairing.
	if ((linuxDesktop || automatic) && ['peer-unavailable', 'negotiation-failed', 'connection-closed'].includes(type)) {
		console.info((linuxDesktop ? '[Phone] ' : '[Reconnect] ') + message);
		return;
	}
	console.error(message);
	if (type === 'network' && activeConnection?.open &&
		['connected', 'completed'].includes(activeConnection.peerConnection?.iceConnectionState)) return;
	trigger_error(message);
}

function describeIceCandidate(candidate) {
	if (!candidate) return '?';
	const address = (candidate.address || candidate.ip || '').replace(/^\[|\]$/g, '');
	const family = !address ? 'hidden' : address.endsWith('.local') ? 'mDNS' : address.includes(':') ? 'IPv6' : 'IPv4';
	const endpoint = family === 'IPv6' ? '[' + address + ']' : address || 'hidden';
	let details = `${candidate.candidateType ?? candidate.type}/${candidate.protocol}/${family} ${endpoint}:${candidate.port ?? '?'}`;
	if (candidate.relatedAddress) details += ` related=${candidate.relatedAddress} port=${candidate.relatedPort ?? '?'}`;
	if (candidate.tcpType) details += ' tcp=' + candidate.tcpType;
	if (candidate.relayProtocol) details += ' relay=' + candidate.relayProtocol;
	if (candidate.networkType) details += ' network=' + candidate.networkType;
	return details;
}

function traceIce(connection, purpose) {
	const rtc = connection.peerConnection;
	if (!rtc) return;
	const label = `id=${connection.connectionId} purpose=${purpose} peer=${connection.peer}`;
	const started = performance.now();
	const relayUrls = new Map();
	function selectedRoute(localType, remoteType, url) {
		if (!localType || !remoteType) return;
		connection.turnRoute = localType === 'relay' ? url || 'TURN (server unavailable in stats)'
			: remoteType === 'relay' ? 'TURN on the other device' : 'Direct';
		logIce(`${label} route=${connection.turnRoute} local=${localType} remote=${remoteType}`);
		if (activeConnection === connection) updateTurnStatus();
	}
	function state() {
		return `ms=${Math.round(performance.now() - started)} signal=${rtc.signalingState} ice=${rtc.iceConnectionState} connection=${rtc.connectionState ?? '-'}`;
	}
	logIce(`${label} stage=start ${state()}`);
	rtc.addEventListener('iceconnectionstatechange', () => logIce(`${label} ${state()}`));
	if (window.computerDataRTC) {
		// Pion reports candidates and pair counters in the desktop debug log.
		rtc.addEventListener('selectedcandidatepairchange', event => selectedRoute(event.localType, event.remoteType));
		return;
	}
	rtc.addEventListener('icecandidateerror', event => {
		logIce(`${label} local=${event.address || 'hidden'} port=${event.port ?? '?'} server=${event.url} code=${event.errorCode} message=${event.errorText}`, 'warn');
	});
	rtc.addEventListener('icecandidate', ({ candidate }) => {
		if (!candidate?.candidate) return;
		if (candidate.type === 'relay' && candidate.url) relayUrls.set(candidate.port, candidate.url);
		logIce(`${label} local candidate=${describeIceCandidate(candidate)} priority=${candidate.priority}`);
	});
	function routeUnavailable() {
		if (connection.turnRoute) return;
		connection.turnRoute = 'Route unavailable in browser stats';
		if (activeConnection === connection) updateTurnStatus();
	}
	if (!rtc.getStats) return routeUnavailable();
	async function logRoutes(stage) {
		try {
			const report = await rtc.getStats();
			const stats = [...report.values()];
			const selected = stats.find(item => item.type === 'transport' && item.selectedCandidatePairId)?.selectedCandidatePairId;
			const pairs = stats.filter(item => item.type === 'candidate-pair');
			const pair = report.get(selected) || pairs.find(item => item.selected);
			const source = pair && report.get(pair.localCandidateId);
			const destination = pair && report.get(pair.remoteCandidateId);
			if (source && destination) {
				selectedRoute(source.candidateType, destination.candidateType, source.url || relayUrls.get(source.port));
			} else if (stage === 'open') routeUnavailable();
			const local = stats.filter(item => item.type === 'local-candidate').map(describeIceCandidate);
			const remote = stats.filter(item => item.type === 'remote-candidate').map(describeIceCandidate);
			const details = pairs.map(item =>
				`${item === pair ? 'selected ' : ''}${describeIceCandidate(report.get(item.localCandidateId))} → ${describeIceCandidate(report.get(item.remoteCandidateId))} ${item.state} nominated=${item.nominated ?? '?'} sent=${item.requestsSent ?? '?'} replies=${item.responsesReceived ?? '?'} incoming=${item.requestsReceived ?? '?'} responsesSent=${item.responsesSent ?? '?'} rttMs=${item.currentRoundTripTime == null ? '?' : Math.round(item.currentRoundTripTime * 1000)} bytesSent=${item.bytesSent ?? '?'} bytesReceived=${item.bytesReceived ?? '?'}`);
			logIce(`${label} stage=${stage} ${state()} local=[${local}] remote=[${remote}] pairs=${pairs.length} ${details.join(' | ')}`);
		} catch (error) {
			if (stage === 'open') routeUnavailable();
			logIce(`${label} stage=${stage} ${state()} getStats: ${formatOriginalError(error)}`, 'warn');
		}
	}
	const timers = [1500, 6000].map(delay => setTimeout(() => logRoutes('pending'), delay));
	const routeChanged = () => logRoutes('route-change');
	let transport;
	function cleanup() {
		timers.forEach(clearTimeout);
		transport?.removeEventListener('selectedcandidatepairchange', routeChanged);
	}
	connection.once('close', cleanup);
	connection.once('error', cleanup);
	function opened() {
		timers.forEach(clearTimeout);
		transport = rtc.sctp?.transport?.iceTransport;
		transport?.addEventListener('selectedcandidatepairchange', routeChanged);
		void logRoutes('open');
	}
	if (connection.type === 'media') {
		rtc.addEventListener('connectionstatechange', () => {
			if (rtc.connectionState === 'connected') opened();
		});
	} else connection.once('open', opened);
	rtc.addEventListener('signalingstatechange', () => {
		if (rtc.signalingState === 'closed') cleanup();
	});
	rtc.addEventListener('iceconnectionstatechange', () => {
		if (rtc.iceConnectionState === 'failed') void logRoutes('failed');
		if (['failed', 'closed'].includes(rtc.iceConnectionState)) cleanup();
	});
}

function traceDesktopConnection(connection, purpose) {
	const rtc = connection.peerConnection;
	const label = `[RTC] ${purpose} peer=${connection.peer} connection=${connection.connectionId} host=${rtc?.id || 'native'}`;
	const started = performance.now();
	function state(event) {
		console.info(`${label} +${Math.round(performance.now() - started)}ms ${event} signaling=${rtc?.signalingState} ICE=${rtc?.iceConnectionState} channel=${connection.dataChannel?.readyState || 'absent'}`);
	}
	state('start');
	for (const name of ['signalingstatechange', 'iceconnectionstatechange', 'connectionstatechange', 'datachannel']) {
		rtc?.addEventListener(name, () => state(name));
	}
	connection.on('open', () => state('open'));
	connection.on('close', () => state('close'));
	connection.on('error', error => console.error(`${label} ${error.type || 'error'} ${formatOriginalError(error)}`));
	connection.on('data', packet => {
		if (['phone-ready', 'resume-probe', 'check-connection'].includes(packet?.type)) state('received ' + packet.type);
	});
}

function announceComputer() {
	if (manualPairing || !announceBeforeReconnect) return;
	if (!ownsWindow() || !computerPeer?.open || !lastPartner || phoneClaim) return;
	const claim = computerPeer.connect(lastPartner, { reliable: true, metadata: { role: 'dictation-computer' } });
	phoneClaim = claim;
	traceIce(claim, 'availability-out');
	traceDesktopConnection(claim, 'availability outbound');
	function retry() {
		if (phoneClaim !== claim) return;
		console.info(`[Availability] connection=${claim.connectionId} retry in 5s peer=${claim.peer}`);
		phoneClaim = null;
		clearTimeout(claimTimer);
		claim.close();
		claimTimer = setTimeout(announceComputer, 5000);
	}
	claimTimer = setTimeout(() => {
		console.warn(`[Availability] Timeout after 15s peer=${claim.peer} connection=${claim.connectionId}`);
		retry();
	}, 15000);
	function publishAvailability() {
		if (phoneClaim !== claim || !claim.open) return;
		clearTimeout(claimTimer);
		claim.send({ type: 'computer-open', age: performance.now() - claimStarted,
			connectionId: activeConnection?.connectionId || null });
		claimTimer = setTimeout(publishAvailability, 5000);
	}
	claim.on('open', publishAvailability);
	claim.on('data', packet => {
		if (phoneClaim !== claim || packet?.type !== 'check-connection' || typeof packet.connectionId !== 'string') return;
		if (activeConnection?.connectionId !== packet.connectionId) {
			claim.send({ type: 'connection-expired', connectionId: packet.connectionId });
		}
	});
	claim.on('error', error => {
		showPeerError(error, true);
		retry();
	});
	claim.on('close', retry);
}

function acceptComputerClaim(claim) {
	if (claim.metadata?.role !== 'dictation-computer' || !pairedComputers.has(claim.peer)) {
		claim.close();
		return;
	}
	traceIce(claim, 'availability-in');
	claim.on('data', packet => {
		if (packet?.type === 'connection-expired' && activeConnection?.peer === claim.peer &&
			activeConnection.connectionId === packet.connectionId && availableComputers.get(claim.peer)?.claim === claim) {
			selectConnection(null);
			reconnectLastPartner();
			return;
		}
		if (packet?.type !== 'computer-open' || !Number.isFinite(packet.age) || packet.age < 0) return;
		rememberPeerTarget(claim.peer, 'desktop');
		const previous = availableComputers.get(claim.peer);
		if (previous?.claim !== claim) availableComputers.set(claim.peer, { claim, opened: performance.now() - packet.age });
		if (previous && previous.claim !== claim) previous.claim.close();
		if (activeConnection?.peer === claim.peer && packet.connectionId !== undefined &&
			activeConnection.connectionId !== packet.connectionId) {
			claim.send({ type: 'check-connection', connectionId: activeConnection.connectionId });
		}
		reconnectLastPartner();
	});
	function remove() {
		if (availableComputers.get(claim.peer)?.claim !== claim) return;
		availableComputers.delete(claim.peer);
		if (pendingInvitation?.automatic && pendingInvitation.connection.peer === claim.peer) pendingInvitation.cancel();
		reconnectLastPartner();
	}
	claim.on('close', remove);
	claim.on('error', remove);
}

function showPhoneState() {
	const id = incomingPhone?.peer || activeConnection?.peer || (manualPairing ? null : lastPartner);
	const state = incomingPhone ? 'connecting' : activeConnection ? 'connected' : id ? 'offline' : 'empty';
	document.getElementById('phone-state').dataset.state = state;
	console.info(`[Phone] state=${state} peer=${id} pending=${incomingPhone?.connectionId || '-'} active=${activeConnection?.connectionId || '-'}`);
	document.getElementById('phone-dot').textContent = { connecting: '🟠', connected: '🟢', offline: '⚪', empty: '⚪' }[state];
	document.getElementById('phone-state-text').textContent = {
		connecting: 'Connecting to phone · ' + id,
		connected: 'Phone connected · ' + id,
		offline: 'Waiting for your phone to reconnect · ' + id,
		empty: 'Connect a phone to start.'
	}[state];
}

function canReconnect() {
	return ownsWindow() && lastPartner && computerPeer?.open && !activeConnection && !incomingPhone && !pendingInvitation;
}

function reconnectLastPartner() {
	if (manualPairing) return;
	if (!announceBeforeReconnect) {
		if (!canReconnect()) return;
		if (desktopPage) {
			const connection = computerPeer.connect(lastPartner, { reliable: true, metadata: { role: 'dictation-computer', reconnect: true } });
			acceptPhone(connection, true);
		} else {
			connectComputer(lastPartner, true).catch(reconnectionFailed);
		}
		return;
	}
	if (desktopPage || !ownsWindow() || !computerPeer?.open || new URL(location.href).searchParams.has('pd')) return;
	if (pendingInvitation) return;
	const announced = [...availableComputers.values()].sort((a, b) => b.opened - a.opened);
	const candidates = new Set();
	for (const entry of announced) {
		if (matchesTargetMode(entry.claim.peer)) candidates.add(entry.claim.peer);
	}
	if (!activeConnection) {
		if (lastPartner && matchesTargetMode(lastPartner)) candidates.add(lastPartner);
		for (const saved of pairedComputers) {
			if (matchesTargetMode(saved)) candidates.add(saved);
		}
		if (invitedComputer && matchesTargetMode(invitedComputer)) candidates.add(invitedComputer);
	}
	const id = [...candidates].find(peer => !triedComputers.has(peer));
	if (!id) {
		if (candidates.size && !phoneRetryTimer) {
			const retryAt = performance.now() + 3000;
			function updateCountdown() {
				const remaining = retryAt - performance.now();
				if (remaining <= 0) {
					phoneRetryTimer = null;
					triedComputers.clear();
					reconnectLastPartner();
					return;
				}
				const seconds = Math.ceil(remaining / 1000);
				if (!activeConnection && !pendingInvitation) {
					document.getElementById('dictation-instructions').textContent =
						'Attempt ' + phoneAttempt + ' finished. Trying again in ' + seconds +
						(seconds === 1 ? ' second.' : ' seconds.');
				}
				phoneRetryTimer = setTimeout(updateCountdown, remaining - (seconds - 1) * 1000);
			}
			updateCountdown();
		}
		return;
	}
	if (activeConnection?.peer === id) return;
	connectComputer(id, id !== invitedComputer).catch(() => {
		if (!ownsWindow() || pendingInvitation) return;
		triedComputers.add(id);
		reconnectLastPartner();
	});
}

function showPhoneOffline() {
	if (ownsWindow() && !activeConnection && !pendingInvitation) {
		document.getElementById('dictation-instructions').textContent = lastPartner
			? 'Computer disconnected.' : 'Pair a computer, then hold the microphone button to dictate.';
	}
}

function reconnectionFailed() {
	if (manualPairing) return;
	if (!ownsWindow() || activeConnection || incomingPhone || pendingInvitation) return;
	if (desktopPage && !announceBeforeReconnect) {
		if (lastPartner && !phoneRetryTimer) {
			phoneRetryTimer = setTimeout(() => {
				phoneRetryTimer = null;
				reconnectLastPartner();
			}, 5000);
		}
		return;
	}
	if (!desktopPage) {
		showPhoneOffline();
		if (!lastPartner || phoneRetryTimer || document.hidden || !navigator.onLine ||
			new URL(location.href).searchParams.has('pd')) return;
		phoneRetryTimer = setTimeout(() => {
			phoneRetryTimer = null;
			if (!document.hidden && navigator.onLine) reconnectLastPartner();
		}, phoneRetryDelay);
		phoneRetryDelay = Math.min(phoneRetryDelay * 2, 10000);
	}
}

let computerAudioCall = null;
let computerAudioPlayer = null;
function logAudio(message, warning = false) {
	const line = '[Forward audio] ' + message;
	if (warning) console.warn(line);
	else console.info(line);
}

let incomingShareId = null;
function endIncomingShare() {
	incomingShareId = null;
	stopIncomingAudio();
	updateAudioControlsTitle?.(activeConnection?.open ? 'Connected to computer' : 'Waiting for computer…');
}

function stopIncomingAudio() {
	const call = computerAudioCall;
	computerAudioCall = null;
	if (call) logAudio('Phone audio call ended.');
	call?.close();
	if (computerAudioPlayer) {
		computerAudioPlayer.pause();
		computerAudioPlayer.srcObject = null;
		computerAudioPlayer = null;
	}
	document.getElementById('incoming-audio-note').hidden = true;
}

function receiveComputerAudio(call) {
	// The media offer can arrive before the pairing response on the data channel.
	const pairing = pendingInvitation;
	if (pairing && call.metadata?.purpose === 'forward-audio' &&
		call.peer === pairing.connection.peer && call.metadata.connectionId === pairing.connection.connectionId) {
		pairing.audioCall?.close();
		pairing.audioCall = call;
		return;
	}
	logAudio('Phone received a computer audio stream offer.');
	if (!activeConnection?.open || call.peer !== activeConnection.peer ||
		call.metadata?.purpose !== 'forward-audio' || call.metadata.connectionId !== activeConnection.connectionId) {
		logAudio('Media call does not match the active data connection.', true);
		call.close();
		return;
	}
	stopIncomingAudio();
	computerAudioCall = call;
	const note = document.getElementById('incoming-audio-note');
	note.textContent = '🔊 Connecting to computer audio…';
	note.hidden = false;
	const cleanup = () => {
		if (computerAudioCall === call) stopIncomingAudio();
	};
	call.on('close', cleanup);
	call.on('error', error => {
		logAudio(`Phone media call: ${error.message}`, true);
		cleanup();
	});
	call.on('stream', stream => {
		if (computerAudioCall !== call) return;
		const track = stream.getAudioTracks()[0];
		if (!track || track.readyState === 'ended') return cleanup();
		if (computerAudioPlayer) return;
		const player = new Audio();
		computerAudioPlayer = player;
		if (stopAudioControls) syncComputerAudioControls();
		player.srcObject = stream;
		logAudio(`Phone received stream, audio tracks=${stream.getAudioTracks().length}.`);
		setTimeout(async () => {
			if (computerAudioCall !== call) return;
			try {
				const stats = await call.peerConnection.getStats();
				for (const report of stats.values()) {
					if (report.type === 'inbound-rtp' && report.kind === 'audio') {
						logAudio(`Received packets=${report.packetsReceived}, bytes=${report.bytesReceived}, total audio energy=${report.totalAudioEnergy}.`);
					}
				}
			} catch (error) {
				logAudio(`Could not read phone statistics: ${error.message}`, true);
			}
		}, 5000);
		track.addEventListener('ended', cleanup, { once: true });
		player.onplaying = () => {
			if (computerAudioCall !== call) return;
			logAudio(`Phone player started, muted=${player.muted}, volume=${player.volume}.`);
			note.textContent = '🔊 Receiving computer audio. Turn up the volume to listen.';
			if (activeConnection?.open) activeConnection.send({ type: 'forward-audio-playing', shareId: call.metadata.shareId });
			note.hidden = false;
		};
		player.play().catch(error => {
			if (computerAudioCall !== call) return;
			logAudio(`Phone playback: ${error.name}: ${error.message}`, true);
			note.textContent = error.name === 'NotAllowedError'
				? '🔊 Tap the screen to play computer audio.'
				: '🔊 Audio playback could not start. Tap the screen to try again.';
			note.hidden = false;
		});
	});
	call.answer();
	traceIce(call, 'audio-in');
}

logAudio(desktopPage ? 'Desktop audio sender opened.' : 'Phone audio receiver opened.');

if (!desktopPage) {
	if (supportsMedia && !stopAudioControls) startAudioControls('Waiting for computer…');
	document.addEventListener('click', () => {
		const player = computerAudioPlayer;
		if (player?.paused) player.play().catch(error => logAudio(`Playback after tap: ${error.name}: ${error.message}`, true));
	});
	window.addEventListener('pagehide', endIncomingShare);
}

const pendingDeliveries = new Map();
// Only send a reason code across the data channel. Shell output stays on the computer.
const typingMessages = new Map([
	['portal-disabled', 'Click Enable text entry on the computer and allow keyboard and clipboard access.'],
	['portal-unavailable', 'This computer needs access to both the Remote Desktop and Clipboard portals for automatic text entry on Wayland.'],
	['portal-clipboard', 'Copy some plain text on the computer before dictating. The current clipboard can’t be restored safely.'],
	['portal-paste', 'The computer couldn’t confirm the paste. Check the text field and open Debug logs for details.'],
	['missing-xdotool', 'Please install xdotool on your computer to enable automatic text entry.'],
	['missing-powershell', 'This computer can’t find Windows PowerShell. Restore it to enable automatic text entry.'],
	['no-editable-field', 'Click inside a text field in your browser before dictating.'],
	['typing-failed', 'The computer received your text but couldn’t type it. Open Debug logs on the computer for details.']
]);
const enterButton = document.getElementById('speech-input-enter');
enterButton?.addEventListener('click', async () => {
	try {
		await sendDictation('', activeConnection, true, 'enter');
	} catch (error) {
		trigger_error(error);
	}
});

let phoneMic = null;
let phoneMicGranted = false;
let requestPhoneMicPermission = async () => false;
let handleMicRequest;
function stopPhoneMic() {
	const state = phoneMic;
	if (!state) return;
	phoneMic = null;
	clearTimeout(state.timer);
	state.stream?.getTracks().forEach(track => track.stop());
	state.call?.close();
	const allow = document.getElementById('phone-mic-allow');
	if (allow) allow.disabled = false;
	document.getElementById('phone-mic-controls').hidden = true;
}

if (!desktopPage) {
	const controls = document.getElementById('phone-mic-controls');
	const note = document.getElementById('phone-mic-note');
	const allow = document.getElementById('phone-mic-allow');
	const dictation = document.getElementById('speech-input-microphone');

	requestPhoneMicPermission = async () => {
		if (!navigator.mediaDevices?.getUserMedia) {
			phoneMicGranted = false;
			return new Error('Microphone access requires a secure browser connection.');
		}
		try {
			const status = await navigator.permissions?.query({ name: 'microphone' });
			if (status?.state === 'granted') {
				phoneMicGranted = true;
				return true;
			}
		} catch (_) {}
		try {
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
			});
			stream.getTracks().forEach(track => track.stop());
			phoneMicGranted = true;
			return true;
		} catch (error) {
			phoneMicGranted = false;
			return error;
		}
	};

	function releaseStream(state) {
		state.request = null;
		state.stream?.getTracks().forEach(track => track.stop());
		state.stream = null;
		const call = state.call;
		state.call = null;
		call?.close();
	}

	function showPermission(state, detail = '') {
		state.allowed = false;
		state.preparing = false;
		releaseStream(state);
		note.textContent = detail || 'Let your browser use this phone as a microphone for Dictate? Keep this page open.';
		allow.textContent = 'Allow for this connection';
		allow.disabled = false;
		controls.hidden = false;
	}

	function enablePhoneMic(state) {
		state.allowed = true;
		state.preparing = false;
		allow.textContent = 'Stop microphone sharing';
		allow.disabled = false;
		note.textContent = state.wanted ? 'Starting microphone…' : 'Microphone ready. Waiting for dictation.';
		controls.hidden = false;
		void sendPhoneMic(state);
		if (state.connection.open) state.connection.send({ type: 'mobile-mic-permission', id: state.id, allowed: true });
	}

	async function sendPhoneMic(state) {
		if (!state.allowed || !state.wanted || state.request) return;
		const request = state.request = state.wanted;
		try {
			if (dictation.getAttribute('aria-pressed') === 'true') throw new Error('Finish dictating before sharing your microphone.');
			note.textContent = 'Starting microphone…';
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
			});
			if (phoneMic !== state || state.request !== request || !state.connection.open) {
				stream.getTracks().forEach(track => track.stop());
				return;
			}
			phoneMicGranted = true;
			state.stream = stream;
			const call = computerPeer.call(state.connection.peer, stream, {
				metadata: { purpose: 'mobile-mic', connectionId: state.connection.connectionId, request }
			});
			if (!call) throw new Error('Could not start the microphone call.');
			state.call = call;
			const ended = error => {
				if (phoneMic !== state || state.call !== call) return;
				showPermission(state, error?.message || 'Microphone disconnected.');
				if (state.connection.open) state.connection.send({ type: 'mobile-mic-permission', id: state.id, allowed: false, error: error?.message });
			};
			call.on('error', ended);
			call.on('close', () => ended());
			stream.getAudioTracks()[0].addEventListener('ended', () => ended(), { once: true });
			note.textContent = '🔴 Sharing your microphone with the paired computer.';
		} catch (error) {
			if (phoneMic !== state || state.request !== request) return;
			const detail = [error.name, error.code, error.message].filter(Boolean).join(' ');
			showPermission(state, detail);
			trigger_error(detail);
			if (state.connection.open) state.connection.send({ type: 'mobile-mic-permission', id: state.id, allowed: false, error: detail });
		}
	}

	allow?.addEventListener('click', async () => {
		const state = phoneMic;
		if (!state?.connection.open || state.preparing) return;
		if (state.allowed) {
			showPermission(state, 'Microphone sharing stopped.');
			state.connection.send({ type: 'mobile-mic-permission', id: state.id, allowed: false });
			return;
		}
		state.preparing = true;
		allow.disabled = true;
		note.textContent = 'Requesting microphone permission…';
		const result = await requestPhoneMicPermission();
		if (phoneMic !== state || !state.connection.open) return;
		if (result === true) {
			enablePhoneMic(state);
		} else {
			const detail = [result?.name, result?.code, result?.message].filter(Boolean).join(' ');
			showPermission(state, detail);
			if (detail) trigger_error(detail);
			state.connection.send({ type: 'mobile-mic-permission', id: state.id, allowed: false, error: detail || undefined });
		}
	});

	window.addEventListener('pagehide', stopPhoneMic);

	handleMicRequest = (connection, packet) => {
		rememberPeerTarget(connection.peer, 'extension');
		if (!controls || !packet.enabled) { stopPhoneMic(); return; }
		const isNewSession = !phoneMic || phoneMic.connection !== connection || phoneMic.id !== packet.id;
		if (isNewSession) {
			stopPhoneMic();
			phoneMic = { connection, id: packet.id, allowed: false, preparing: false };
		}
		const state = phoneMic;
		clearTimeout(state.timer);
		state.timer = setTimeout(stopPhoneMic, 6000);
		if (state.wanted !== packet.request) {
			releaseStream(state);
			state.wanted = packet.request;
			if (state.allowed) note.textContent = 'Microphone ready. Waiting for dictation.';
		}
		if (isNewSession) {
			if (phoneMicGranted) {
				enablePhoneMic(state);
				return;
			}
			state.preparing = true;
			allow.disabled = true;
			allow.textContent = 'Allow for this connection';
			note.textContent = 'Checking microphone permission…';
			controls.hidden = false;
			void requestPhoneMicPermission().then(result => {
				if (phoneMic !== state || !state.connection.open) return;
				if (result === true) {
					enablePhoneMic(state);
				} else {
					showPermission(state);
					state.connection.send({ type: 'mobile-mic-permission', allowed: false, id: state.id });
				}
			});
			return;
		}
		if (state.allowed) void sendPhoneMic(state);
		if (!state.preparing) connection.send({ type: 'mobile-mic-permission', allowed: state.allowed, id: state.id });
	};
}

function selectConnection(connection) {
	const previous = activeConnection;
	activeConnection = connection;
	updateTurnStatus();
	if (enterButton) enterButton.disabled = !connection?.open;
	if (previous !== connection) {
		if (desktopPage) updateAudioConnection(connection);
		else {
			stopPhoneMic();
			endIncomingShare();
			for (const delivery of pendingDeliveries.values()) delivery.reject(new Error('Delivery not confirmed.'));
		}
	}
	if (connection) {
		if (!desktopPage) {
			if (supportsMedia && !stopAudioControls) startAudioControls('Connected to computer');
			else updateAudioControlsTitle?.('Connected to computer');
		}
		invitedComputer = null;
		phoneAttempt = 0;
		triedComputers.clear();
		clearTimeout(phoneRetryTimer);
		phoneRetryTimer = null;
		phoneRetryDelay = 1000;
		lastPartner = connection.peer;
		localStorage.setItem(partnerKey, lastPartner);
		if (!desktopPage) {
			pairedComputers.add(lastPartner);
			localStorage.setItem('dictate-paired-computers', JSON.stringify([...pairedComputers]));
		}
	}
	if (previous && previous !== connection) {
		previous.cancelResumeProbe?.();
		previous.close();
	}
	if (desktopPage) {
		showPhoneState();
	} else {
		document.getElementById('dictation-instructions').textContent = connection
			? 'Computer connected. Hold the microphone button to dictate.'
			: lastPartner ? 'Computer disconnected.' : 'Pair a computer, then hold the microphone button to dictate.';
	}
	if (!connection && previous) {
		if (!desktopPage && announceBeforeReconnect && !document.hidden && navigator.onLine) {
			clearTimeout(phoneRetryTimer);
			phoneRetryTimer = null;
			triedComputers.clear();
			if (pairedComputers.size > 1) triedComputers.add(previous.peer);
			reconnectLastPartner();
		} else {
			reconnectionFailed();
		}
	}
}

async function sendDictation(text, connection = activeConnection, confirmDelivery = false, action, sessionId) {
	if (!connection?.open || connection !== activeConnection) {
		throw new Error('Text was not sent. Connect a computer and try again.');
	}
	const packet = { type: 'dictation', id: crypto.randomUUID(), text, confirmDelivery };
	if (action) packet.action = action;
	if (sessionId) packet.sessionId = sessionId;
	if (!confirmDelivery) {
		connection.send(packet);
		return true;
	}
	let timer;
	try {
		return await new Promise((resolve, reject) => {
			const timeout = () => reject(new Error('Delivery not confirmed.'));
			pendingDeliveries.set(packet.id, {
				resolve, reject,
				waitForPortal() {
					clearTimeout(timer);
					// The Wayland portal allows 90 seconds for approval, followed by the paste.
					timer = setTimeout(timeout, 120000);
				}
			});
			timer = setTimeout(timeout, 30000);
			connection.send(packet);
		});
	} finally {
		clearTimeout(timer);
		pendingDeliveries.delete(packet.id);
	}
}

function watchConnection(connection) {
	const rtc = connection.peerConnection;
	traceIce(connection, 'dictation');
	let lossTimer;
	function clearLossTimer() {
		clearTimeout(lossTimer);
		lossTimer = undefined;
	}
	function disconnected() {
		clearLossTimer();
		rtc?.removeEventListener('iceconnectionstatechange', onIceChange);
		if (activeConnection === connection) selectConnection(null);
	}
	function onIceChange() {
		if (rtc.iceConnectionState === 'disconnected') {
			if (lossTimer === undefined) lossTimer = setTimeout(() => {
				if (rtc.iceConnectionState === 'disconnected') disconnected();
			}, desktopPage ? 8000 : 3000);
		} else if (rtc.iceConnectionState === 'failed' || rtc.iceConnectionState === 'closed') {
			disconnected();
		} else {
			clearLossTimer();
		}
	}
	rtc?.addEventListener('iceconnectionstatechange', onIceChange);
	connection.on('close', disconnected);
	connection.on('error', error => {
		if (desktopPage) showPeerError(error, connection.metadata?.reconnect === true && !connection.open);
		if (activeConnection === connection) selectConnection(null);
		else connection.close();
	});
}

if (desktopPage) {
	window.addEventListener('pagehide', () => {
		phoneClaim?.close();
		clearTimeout(claimTimer);
		activeConnection?.close();
	});
	window.addEventListener('pageshow', event => {
		if (event.persisted) {
			claimStarted = performance.now();
			announceComputer();
		}
	});
}

function acceptPhone(connection, outgoing = false) {
	if (manualPairing && connection.metadata?.reconnect === true) {
		console.info(`[Pairing] Ignored automatic reconnect peer=${connection.peer} connection=${connection.connectionId} manual pairing only`);
		connection.close();
		return;
	}
	traceDesktopConnection(connection, outgoing ? 'pairing outbound' : 'pairing inbound');
	if (!outgoing && connection.metadata?.role !== 'dictation-phone') {
		console.warn(`[Pairing] Rejected unexpected role peer=${connection.peer}`);
		connection.close();
		return;
	}
	watchConnection(connection);
	const automatic = connection.metadata.reconnect === true;
	console.info(`[Pairing] automatic=${automatic} peer=${connection.peer} saved=${lastPartner} connection=${connection.connectionId}`);
	const allowed = () => !automatic || (lastPartner === connection.peer &&
		(!incomingPhone || incomingPhone === connection || (!outgoing && cancelOutgoingAttempt)));
	if (allowed()) {
		const previous = incomingPhone;
		incomingPhone = connection;
		cancelOutgoingAttempt = outgoing ? cancelAttempt : null;
		previous?.close();
		showPhoneState();
	}
	// PeerJS only emits DataConnection.close after open. The Linux proxy
	// can close during SDP or ICE negotiation, before a channel exists.
	const rtc = window.computerDataRTC ? connection.peerConnection : null;
	function onSignalingChange() {
		if (rtc.signalingState !== 'closed') return;
		finishAttempt(false);
		if (connection.peerConnection === rtc) connection.close();
	}
	rtc?.addEventListener('signalingstatechange', onSignalingChange);
	const timeout = setTimeout(() => {
		const detail = linuxDesktop ? ` signaling=${rtc?.signalingState} channel=${connection.dataChannel?.readyState ?? 'absent'}` : '';
		console.warn(`[Pairing] Timeout after 15s peer=${connection.peer} connection=${connection.connectionId} ICE=${connection.peerConnection?.iceConnectionState} open=${connection.open}${detail}`);
		cancelAttempt();
	}, 15000);
	function cancelAttempt() {
		finishAttempt(false);
		connection.close();
	}
	function finishAttempt(connected) {
		clearTimeout(timeout);
		rtc?.removeEventListener('signalingstatechange', onSignalingChange);
		if (incomingPhone === connection) {
			incomingPhone = null;
			cancelOutgoingAttempt = null;
			showPhoneState();
			if (!connected && automatic) reconnectionFailed();
		}
	}
	connection.on('close', () => finishAttempt(false));
	connection.on('error', () => finishAttempt(false));
	function confirmPhone() {
		if (incomingPhone !== connection || !allowed()) {
			console.warn(`[Pairing] Not accepted peer=${connection.peer} current=${incomingPhone?.connectionId} connection=${connection.connectionId} saved=${lastPartner}`);
			if (lastPartner !== connection.peer) connection.send({ type: 'pairing-required' });
			else connection.close();
			return;
		}
		finishAttempt(true);
		selectConnection(connection);
		connection.send({ type: 'connected', target: 'desktop', liveDictation: true, appendDictation: true, resumeProbe: true });
		restoreWindowsAudio(connection);
		console.info(`[Pairing] Queued connected packet peer=${connection.peer} connection=${connection.connectionId}`);
		if (!automatic) {
			claimStarted = performance.now();
			const oldClaim = phoneClaim;
			phoneClaim = null;
			clearTimeout(claimTimer);
			oldClaim?.close();
			announceComputer();
		}
		sendCapturedAudio();
	}
	if (!outgoing) connection.on('open', confirmPhone);
	connection.on('data', packet => {
		if (connection === activeConnection && packet?.type === 'mobile-mic-permission') {
			if (typeof updateMicPermission === 'function') updateMicPermission(packet);
			return;
		}
		if (connection === activeConnection && packet?.type === 'resume-probe') {
			connection.send({ type: 'resume-alive', id: packet.id });
			return;
		}
		if (outgoing && incomingPhone === connection && packet?.type === 'phone-ready') {
			confirmPhone();
			return;
		}
		if (connection === activeConnection && audioShare?.connection === connection &&
			packet?.type === 'forward-audio-playing' && packet.shareId === audioShare.id) {
			speakerStatus.textContent = 'Audio playback started on the phone.';
			return;
		}
		if (connection === activeConnection && packet?.type === 'dictation' &&
			typeof packet.id === 'string' && (packet.action === 'enter' ||
			(packet.action === 'update' && typeof packet.sessionId === 'string' && packet.sessionId && typeof packet.text === 'string') ||
			(packet.action === 'append' && typeof packet.sessionId === 'string' && packet.sessionId && typeof packet.text === 'string' && packet.text.trim()) ||
			(packet.action === undefined && typeof packet.text === 'string' && packet.text.trim()))) {
			const pressEnter = packet.action === 'enter';
			const sessionId = !pressEnter && typeof packet.sessionId === 'string' ? packet.sessionId : null;
			receiveDictation(connection, packet.id, packet.text, packet.confirmDelivery === true, pressEnter, sessionId, packet.action !== 'update');
		}
	});
}

async function joinInvitation(url) {
	const id = url.searchParams.get('pd');
	if (desktopPage || url.protocol !== 'https:' || !url.pathname.endsWith('/www/index.html') ||
		!/^[-a-zA-Z0-9_]+$/.test(id || '') || id === computerPeer?.id) {
		throw new Error('Invalid Dictate invitation.');
	}
	invitedComputer = id;
	if (!computerPeer?.open) throw new Error('Waiting for the peer connection.');
	await connectComputer(id, false);
}

async function connectComputer(id, automatic, incoming = null) {
	pendingInvitation?.cancel();
	if (!incoming && activeConnection?.peer === id && activeConnection.open) return;
	const connection = incoming || computerPeer.connect(id, { reliable: true, metadata: { role: 'dictation-phone', reconnect: automatic } });
	watchConnection(connection);
	await new Promise((resolve, reject) => {
		const request = { connection, automatic, audioCall: null, fail, cancel: () => fail('Another invitation was opened.') };
		pendingInvitation = request;
		const instructions = document.getElementById('dictation-instructions');
		instructions.textContent = 'Trying to connect to peer ' + id + ' (attempt ' + (++phoneAttempt) + ')…';
		const timer = setTimeout(() => fail('Could not connect. Scan the QR code again.'), 15000);
		function fail(message) {
			if (pendingInvitation !== request) return;
			pendingInvitation = null;
			clearTimeout(timer);
			request.audioCall?.close();
			connection.close();
			if (activeConnection?.open) {
				instructions.textContent = 'Connected to peer ' + activeConnection.peer + '.';
			} else {
				instructions.textContent = 'Could not connect to peer ' + id + '.';
			}
			reject(message instanceof Error ? message : new Error(message));
		}
		connection.on('close', () => fail('Connection closed. Scan the QR code again.'));
		connection.on('error', fail);
		if (incoming) connection.on('open', () => connection.send({ type: 'phone-ready' }));
		connection.on('data', packet => {
			if (connection === activeConnection) {
				if (packet?.type === 'mobile-mic-request') {
					handleMicRequest(connection, packet);
					return;
				}
				if (packet?.type === 'wayland-permission-pending') {
					pendingDeliveries.get(packet.id)?.waitForPortal();
					return;
				}
				if (packet?.type === 'dictation-result') {
					const delivery = pendingDeliveries.get(packet.id);
					const message = packet.result === 'failed' && typingMessages.get(packet.reason);
					if (message) {
						if (delivery) delivery.reject({ message });
						else if (packet.unconfirmed === true) trigger_error(message);
						return;
					}
					if (packet.result === 'received') delivery?.resolve(true);
					else if (packet.result === 'usage-blocked') delivery?.resolve(false);
					else delivery?.reject(new Error('Delivery not confirmed.'));
					return;
				}
				if (packet?.type === 'forward-audio-started' && packet.shareId) {
					incomingShareId = packet.shareId;
					if (supportsMedia && !stopAudioControls) startAudioControls('Computer audio');
					else updateAudioControlsTitle?.('Computer audio');
					return;
				}
				if (packet?.type === 'forward-audio-stopped' && packet.shareId === incomingShareId) {
					endIncomingShare();
					return;
				}
				if (packet?.type === 'usage-notice' && packet.notice) {
					const { regularRemaining: remaining, resetTimestamp, allowed } = packet.notice;
					if (!Number.isSafeInteger(remaining) || !Number.isSafeInteger(resetTimestamp)) return;
					const reset = new Date(resetTimestamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
					if (!allowed) {
						trigger_error(`Your free uses have run out. Usage resets on ${reset}.`);
					} else {
						const message = remaining === 0 ? 'This was your last free use.' : `${remaining} free ${remaining === 1 ? 'use' : 'uses'} left.`;
						trigger_warning(`${message} Usage resets on ${reset}.`);
					}
				}
				return;
			}
			if (pendingInvitation !== request) return;
			if (packet?.type === 'pairing-required') {
				fail('The computer did not accept the connection.');
				return;
			}
			if (packet?.type !== 'connected') return;
			if (packet.target) rememberPeerTarget(connection.peer, packet.target);
			if (automatic && !matchesTargetMode(connection.peer)) {
				fail('Connected peer does not match selected dictation target.');
				return;
			}
			connection.liveDictation = packet.liveDictation === true;
			connection.appendDictation = packet.appendDictation === true;
			connection.resumeProbe = packet.resumeProbe === true;
			pendingInvitation = null;
			clearTimeout(timer);
			selectConnection(connection);
			if (request.audioCall) receiveComputerAudio(request.audioCall);
			logAudio('Computer connected. Phone is ready to receive audio.');
			resolve();
		});
	});
}

const ownerKey = desktopPage ? 'dictate-desktop-window' : 'dictate-mobile-window';
let linuxWebRTCErrorShown = false;
function showLinuxWebRTCError(message) {
	linuxWebRTCErrorShown = true;
	document.getElementById('computer-qr').hidden = true;
	document.getElementById('connect-title').hidden = true;
	document.getElementById('connect-peer-details').hidden = true;
	const diagnostic = document.getElementById("webrtc-diagnostic");
	diagnostic.textContent = message;
	diagnostic.hidden = false;
	trigger_error(message);
}
const windowId = crypto.randomUUID();
const releasedKey = ownerKey + '-released';
let windowSuspended = false;
function ownsWindow() {
	return !windowSuspended && localStorage.getItem(ownerKey) === windowId;
}

const previousOwner = localStorage.getItem(ownerKey);
const handover = previousOwner && previousOwner !== localStorage.getItem(releasedKey)
	? new Promise(resolve => {
		function complete(event) {
			if (event && (event.key !== releasedKey || event.newValue !== previousOwner)) return;
			clearTimeout(timer);
			window.removeEventListener('storage', complete);
			console.info(`[PeerJS] Window handover acknowledged=${Boolean(event)}`);
			resolve();
		}
		const timer = setTimeout(complete, 350);
		window.addEventListener('storage', complete);
	}) : null;
localStorage.setItem(ownerKey, windowId);

loadLocalPeerId().then(async id => {
	let serverLossTimer = null;
	let idRetryTimer;
	let renewOnReturn = document.hidden || !document.hasFocus();
	function resumePhoneConnection() {
		if (!renewOnReturn || document.hidden || !ownsWindow() || !computerPeer || new URL(location.href).searchParams.has('pd')) return;
		if (computerPeer.destroyed) {
			openPeer(0);
			return;
		}
		if (computerPeer.disconnected) {
			computerPeer.reconnect();
			return;
		}
		if (!computerPeer.open) return;
		renewOnReturn = false;
		if (!lastPartner || pendingInvitation) return;
		const connection = activeConnection;
		function retryNow() {
			if (document.hidden || !ownsWindow() || pendingInvitation || activeConnection !== connection) return;
			if (connection) {
				selectConnection(null);
				return;
			}
			clearTimeout(phoneRetryTimer);
			phoneRetryTimer = null;
			triedComputers.clear();
			reconnectLastPartner();
		}
		if (!connection || !connection.open || ['failed', 'closed', 'disconnected'].includes(connection.peerConnection?.iceConnectionState)) {
			retryNow();
		} else if (connection.resumeProbe) {
			const probeId = crypto.randomUUID();
			connection.cancelResumeProbe?.();
			function onReply(packet) {
				if (packet?.type !== 'resume-alive' || packet.id !== probeId) return;
				cleanup();
				if (connection === activeConnection) {
					document.getElementById('dictation-instructions').textContent = 'Computer connected. Hold the microphone button to dictate.';
				}
			}
			function cleanup() {
				clearTimeout(timer);
				connection.off('data', onReply);
				delete connection.cancelResumeProbe;
			}
			const timer = setTimeout(() => { cleanup(); retryNow(); }, 2500);
			connection.cancelResumeProbe = cleanup;
			connection.on('data', onReply);
			document.getElementById('dictation-instructions').textContent = 'Checking the connection to your computer…';
			connection.send({ type: 'resume-probe', id: probeId });
		}
	}
	if (!desktopPage) {
		window.addEventListener('online', () => {
			if (!lastPartner) return;
			renewOnReturn = true;
			resumePhoneConnection();
		});
		window.addEventListener('blur', () => { renewOnReturn = true; });
		window.addEventListener('focus', resumePhoneConnection);
		window.addEventListener('pagehide', () => { renewOnReturn = true; });
		document.addEventListener('visibilitychange', () => {
			if (document.hidden) renewOnReturn = true;
			else resumePhoneConnection();
		});
		document.addEventListener('freeze', () => { renewOnReturn = true; });
		document.addEventListener('resume', () => {
			if (renewOnReturn) resumePhoneConnection();
		});
		window.addEventListener('pageshow', event => {
			if (event.persisted && renewOnReturn) resumePhoneConnection();
		});
	}
	if (desktopPage) showPhoneState();
	function releaseWindow() {
		if (windowSuspended) return;
		windowSuspended = true;
		clearTimeout(phoneRetryTimer);
		clearTimeout(serverLossTimer);
		serverLossTimer = phoneRetryTimer = null;
		clearTimeout(idRetryTimer);
		clearTimeout(claimTimer);
		phoneClaim = null;
		try {
			pendingInvitation?.cancel();
			if (desktopPage) stopForwardingAudio();
			else {
				stopPhoneMic();
				endIncomingShare();
				stopAudioControls?.();
			}
		} finally {
			computerPeer?.destroy();
			localStorage.setItem(releasedKey, windowId);
		}
	}
	window.addEventListener('storage', event => {
		if (event.key !== ownerKey || localStorage.getItem(ownerKey) === windowId) return;
		releaseWindow();
		document.getElementById(desktopPage ? 'phone-state-text' : 'dictation-instructions').textContent =
			'Connection moved to the newer window.';
	});
	window.addEventListener('pagehide', releaseWindow);
	window.addEventListener('pageshow', event => {
		if (!event.persisted || localStorage.getItem(ownerKey) !== windowId) return;
		windowSuspended = false;
		localStorage.removeItem(releasedKey);
		openPeer(0);
	});
	function openPeer(attempt) {
		if (!ownsWindow() || (computerPeer && !computerPeer.destroyed)) return;
		if (desktopPage) console.info(`[PeerJS] Registering local=${id} saved=${lastPartner} attempt=${attempt + 1} online=${navigator.onLine} backend=${window.dictateInputBackend} bridge=${!!window.computerDataRTC}`);
		const peer = new Peer(id, { config: iceConfig });
		computerPeer = peer;
		if (desktopPage) {
			if (manualPairing) console.info('[Pairing] Automatic phone reconnect disabled. Scan the QR code or open the invitation link.');
			traceDesktopSignaling(peer);
			peer.socket?.on('message', message => {
				console.debug(`[Signaling] received=${message.type} from=${message.src || 'server'} connection=${message.payload?.connectionId || '-'}`);
			});
			peer.on('close', () => console.info(`[PeerJS] Closed local=${id}`));
		}
		if (!desktopPage) peer.on('call', receiveComputerAudio);
		else if (typeof receivePhoneMic === 'function') peer.on('call', receivePhoneMic);
		peer.on('connection', connection => {
			if (desktopPage) {
				acceptPhone(connection);
			} else if (announceBeforeReconnect && connection.metadata?.reconnect !== true) {
				acceptComputerClaim(connection);
			} else if (connection.metadata?.role === 'dictation-computer' &&
				(announceBeforeReconnect ? pairedComputers.has(connection.peer) : connection.peer === lastPartner) &&
				!pendingInvitation && !new URL(location.href).searchParams.has('pd')) {
				connectComputer(connection.peer, true, connection).catch(reconnectionFailed);
			} else {
				connection.close();
			}
		});
		let openedOnce = false;
		peer.on('open', async () => {
			if (desktopPage) console.info(`[PeerJS] Registered local=${peer.id} reconnect=${openedOnce} owner=${ownsWindow()}`);
			if (!ownsWindow()) { peer.destroy(); return; }
			if (desktopPage) {
				if (announceBeforeReconnect) announceComputer();
				else reconnectLastPartner();
			}
			clearTimeout(serverLossTimer);
			serverLossTimer = null;
			if (openedOnce) {
				if (!desktopPage) {
					resumePhoneConnection();
					if (lastPartner && !new URL(location.href).searchParams.has('pd')) reconnectLastPartner();
				}
				return;
			}
			openedOnce = true;
			if (desktopPage) {
				updateConnectQr();
				return;
			}
			const url = new URL(location.href);
			renewOnReturn = document.hidden;
			if (!url.searchParams.has('pd')) {
				reconnectLastPartner();
				return;
			}
			document.getElementById('dictation-instructions').textContent = 'Allow microphone access to pair with your computer…';
			await requestPhoneMicPermission();
			if (!ownsWindow()) return;
			try {
				await joinInvitation(url);
			} catch (error) {
				if (!invitedComputer && !pairedComputers.size) {
					showPeerError(error);
					return;
				}
				triedComputers.add(url.searchParams.get('pd'));
			}
			url.searchParams.delete('pd');
			history.replaceState(history.state, '', url);
			if (!activeConnection) reconnectLastPartner();
		});
		peer.on('disconnected', () => {
			if (desktopPage) console.warn(`[PeerJS] Disconnected local=${id} online=${navigator.onLine} destroyed=${peer.destroyed}`);
			if (ownsWindow() && peer === computerPeer && !peer.destroyed) peer.reconnect();
		});
		peer.on('error', error => {
			if (!ownsWindow() || peer !== computerPeer) return;
			if (desktopPage && error.type === 'peer-unavailable') {
				console.warn(`[PeerJS] EXPIRE local=${id} availability=${phoneClaim?.peer || '-'} pairing=${incomingPhone?.peer || '-'} active=${activeConnection?.peer || '-'} saved=${lastPartner} online=${navigator.onLine}`);
			}
			if (error.type === 'browser-incompatible' && desktopPage && window.dictateHostAvailable && !window.dictateSnapName &&
				['X11', 'WAYLAND'].includes(window.dictateInputBackend)) {
				let detail = '';
				let probe;
				try {
					probe = new RTCPeerConnection(iceConfig);
					probe.createDataChannel('diagnostic').close();
				} catch (cause) {
					detail = ` ${cause.name}: ${cause.message}`;
				} finally {
					probe?.close();
				}
				showLinuxWebRTCError(`${error.message} (${error.type}).${detail}`);
				return;
			}
			if (desktopPage) {
				// EXPIRE can arrive after the background availability attempt timed out.
				const offlinePhone = error.type === 'peer-unavailable' && !manualPairing &&
					[phoneClaim?.peer, cancelOutgoingAttempt && incomingPhone?.peer, lastPartner]
						.some(peerId => peerId && error.message.endsWith(' ' + peerId));
				showPeerError(error, offlinePhone);
			}
			if (error.type === 'unavailable-id') {
				peer.destroy();
				if (lastPartner || attempt < 10) {
					const delay = attempt < 10 ? Math.min(250 * 2 ** attempt, 1000) : 5000;
					clearTimeout(idRetryTimer);
					idRetryTimer = setTimeout(() => openPeer(attempt + 1), delay);
				}
				else if (!desktopPage) trigger_error('The device connection is still in use. Close any older copy of Speak Leaf and reopen this window.');
				return;
			}
			if (error.type === 'network' || error.type === 'socket-closed' || error.type === 'socket-error') {
				if (lastPartner) {
					if (serverLossTimer === null) {
						serverLossTimer = setTimeout(function retryServer() {
							serverLossTimer = null;
							if (!ownsWindow() || computerPeer?.open) return;
							serverLossTimer = setTimeout(retryServer, 5000);
							if (!navigator.onLine) return;
							if (computerPeer.destroyed) openPeer(0);
							else if (computerPeer.disconnected) computerPeer.reconnect();
						}, 5000);
					}
					return;
				}
				if (!desktopPage && serverLossTimer === null) {
					serverLossTimer = setTimeout(() => {
						if (!computerPeer.open) trigger_error('Cannot reach the connection server. Check the network connection.');
					}, 30000);
				}
				return;
			}
			if (error.type === 'peer-unavailable') {
				if (cancelOutgoingAttempt && error.message.endsWith(' ' + incomingPhone.peer)) {
					cancelOutgoingAttempt();
					return;
				}
				if (pendingInvitation?.connection.peer && error.message.endsWith(' ' + pendingInvitation.connection.peer)) {
					pendingInvitation.fail('Computer unavailable.');
				}
				return;
			}
			if (!desktopPage) showPeerError(error);
		});
	}
	if (handover) await handover;
	openPeer(0);
}).catch(error => {
	logAudio(`Connection setup failed: ${error.message}`, true);
	trigger_error(error);
});
