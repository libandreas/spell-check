'use strict';

const grant = document.getElementById('btn-grant-mic');
const statusText = document.getElementById('mic-permission-status');
let granting = false;
let permissionState;

function renderSetupLanguage() {
	document.title = uiMessage('dictateSetup');
	document.querySelector('h2').textContent = document.title;
	document.getElementById('dictate-description').textContent = uiMessage('dictateDescription');
	grant.textContent = uiMessage('dictateGrant') + ' 🎙️';
	if (permissionState) showPermission(permissionState);
}
uiLanguageEvents.addEventListener('change', renderSetupLanguage);
renderSetupLanguage();

function showPermission(state) {
	permissionState = state;
	grant.disabled = granting || state === 'granted';
	if (state === 'granted') {
		grant.hidden = true;
		statusText.textContent = uiMessage('dictateEnabled');
		window.close();
	} else if (state === 'denied') {
		statusText.textContent = uiMessage('dictateBlocked');
	} else {
		statusText.textContent = uiMessage('dictatePrompt');
	}
}

grant.addEventListener('click', async () => {
	granting = true;
	grant.disabled = true;
	try {
		const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		stream.getTracks().forEach(track => track.stop());
		showPermission('granted');
	} catch (error) {
		statusText.textContent = `${error.name}: ${error.message} ${uiMessage('dictateBlocked')}`;
	} finally {
		granting = false;
		grant.disabled = grant.hidden;
	}
});

navigator.permissions.query({ name: 'microphone' }).then(permission => {
	showPermission(permission.state);
	permission.onchange = () => {
		if (!granting) showPermission(permission.state);
	};
}).catch(error => {
	statusText.textContent = `${error.name}: ${error.message}`;
	grant.disabled = false;
});
