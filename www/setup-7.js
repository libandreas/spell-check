'use strict';

const grant = document.getElementById('btn-grant-mic');
const useLocalMic = document.getElementById('btn-use-local-mic');
const usePhoneMic = document.getElementById('btn-use-phone-mic');
const permissionMessages = document.querySelectorAll('#mic-permission-status [data-state]');
const micError = document.getElementById('mic-error');
let granting = false;
let localPermissionState = 'prompt';
let currentMicSource = 'local';

function updateSourceButtons() {
	if (useLocalMic) {
		useLocalMic.hidden = !(localPermissionState === 'granted' && currentMicSource === 'phone');
	}
}

function showPermission(state, closeOnGrant = false) {
	localPermissionState = state;
	micError.textContent = '';
	for (const message of permissionMessages) message.hidden = message.dataset.state !== state;
	grant.hidden = state === 'granted';
	grant.disabled = granting || state === 'granted';
	updateSourceButtons();
	if (state === 'granted' && closeOnGrant) {
		window.close();
	}
}

grant.addEventListener('click', async () => {
	granting = true;
	grant.disabled = true;
	try {
		const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		stream.getTracks().forEach(track => track.stop());
		await chrome.runtime.sendMessage({ type: 'set-mic-source', source: 'local' }).catch(() => {});
		currentMicSource = 'local';
		showPermission('granted', true);
	} catch (error) {
		showPermission(error.name === 'NotAllowedError' ? 'denied' : 'prompt');
		micError.textContent = `${error.name}: ${error.message} `;
	} finally {
		granting = false;
		grant.disabled = grant.hidden;
	}
});

useLocalMic?.addEventListener('click', async () => {
	useLocalMic.disabled = true;
	try {
		const status = await chrome.runtime.sendMessage({ type: 'set-mic-source', source: 'local' });
		applyPhoneStatus(status, false);
		window.close();
	} catch (error) {
		micError.textContent = `${error.message} `;
	} finally {
		useLocalMic.disabled = false;
	}
});

usePhoneMic?.addEventListener('click', async () => {
	usePhoneMic.disabled = true;
	try {
		const status = await chrome.runtime.sendMessage({ type: 'set-mic-source', source: 'phone' });
		applyPhoneStatus(status, false);
		window.close();
	} catch (error) {
		phoneError.textContent = `${error.message} `;
	} finally {
		usePhoneMic.disabled = false;
	}
});

navigator.permissions.query({ name: 'microphone' }).then(permission => {
	showPermission(permission.state, false);
	permission.onchange = () => {
		if (!granting) showPermission(permission.state, permission.state === 'granted');
	};
}).catch(error => {
	micError.textContent = `${error.name}: ${error.message} `;
	grant.disabled = false;
});

// Phone microphone pairing column
const phoneMessages = document.querySelectorAll('#phone-mic-status [data-phone-state]');
const phoneError = document.getElementById('phone-mic-error');
const phoneQr = document.getElementById('phone-qr');
const phoneLinkRow = document.getElementById('phone-link-row');
const phoneUrlInput = document.getElementById('phone-connect-url');
const copyPhoneUrl = document.getElementById('copy-phone-url');
const disconnectPhone = document.getElementById('btn-disconnect-phone');
let renderedPeerId = '';
let wasPhoneReady = false;

function showPhoneState(state) {
	for (const message of phoneMessages) message.hidden = message.dataset.phoneState !== state;
}

function renderPhoneQr(peerId) {
	if (!peerId || peerId === renderedPeerId) return;
	renderedPeerId = peerId;
	const link = new URL('https://libandreas.github.io/spell-check/www/index.html');
	link.searchParams.set('pd', peerId);
	phoneUrlInput.value = link.href;
	phoneLinkRow.hidden = false;
	phoneQr.src = 'https://api.qrserver.com/v1/create-qr-code/?size=300x300&ecc=L&qzone=4&data=' + encodeURIComponent(link.href);
	phoneQr.onload = () => { phoneQr.hidden = false; };
}

function applyPhoneStatus(status, fromEvent = false) {
	if (!status) return;
	if (status.error) {
		phoneError.textContent = status.error + ' ';
	} else {
		phoneError.textContent = '';
	}
	if (status.micSource) currentMicSource = status.micSource;
	updateSourceButtons();
	if (status.peerId) renderPhoneQr(status.peerId);
	disconnectPhone.hidden = !status.connected;
	const ready = Boolean(status.connected && status.allowed);
	if (usePhoneMic) usePhoneMic.hidden = !(ready && currentMicSource !== 'phone');
	if (ready) {
		showPhoneState('ready');
		phoneQr.hidden = true;
		phoneLinkRow.hidden = true;
		if (fromEvent && !wasPhoneReady && currentMicSource === 'phone') {
			wasPhoneReady = true;
			setTimeout(() => window.close(), 900);
			return;
		}
		wasPhoneReady = true;
	} else if (status.connected) {
		wasPhoneReady = false;
		showPhoneState('connected');
		phoneQr.hidden = true;
		phoneLinkRow.hidden = true;
	} else if (status.peerId) {
		wasPhoneReady = false;
		showPhoneState('waiting');
		if (phoneQr.complete && phoneQr.naturalWidth) phoneQr.hidden = false;
		phoneLinkRow.hidden = false;
	} else {
		wasPhoneReady = false;
		showPhoneState('connecting');
	}
}

copyPhoneUrl.addEventListener('click', async () => {
	if (!phoneUrlInput.value) return;
	try {
		await navigator.clipboard.writeText(phoneUrlInput.value);
		copyPhoneUrl.textContent = '✔️';
		setTimeout(() => { copyPhoneUrl.textContent = '📋'; }, 1200);
	} catch (error) {
		phoneError.textContent = `${error.message} `;
	}
});

disconnectPhone.addEventListener('click', async () => {
	disconnectPhone.disabled = true;
	try {
		const status = await chrome.runtime.sendMessage({ type: 'disconnect-phone-mic' });
		applyPhoneStatus(status, false);
	} catch (error) {
		phoneError.textContent = `${error.message} `;
	} finally {
		disconnectPhone.disabled = false;
	}
});

chrome.runtime.onMessage.addListener((message, sender) => {
	if (sender.id !== chrome.runtime.id || message.type !== 'phone-mic-status') return;
	applyPhoneStatus(message, true);
});

chrome.runtime.sendMessage({ type: 'prepare-phone-mic' }).then(
	status => applyPhoneStatus(status, false),
	error => {
		phoneError.textContent = `${error.message} `;
		showPhoneState('waiting');
	}
);
