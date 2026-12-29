'use strict';

const grant = document.getElementById('btn-grant-mic');
const permissionMessages = document.querySelectorAll('#mic-permission-status [data-state]');
const micError = document.getElementById('mic-error');
let granting = false;

function showPermission(state) {
	micError.textContent = '';
	for (const message of permissionMessages) message.hidden = message.dataset.state !== state;
	grant.disabled = granting || state === 'granted';
	if (state === 'granted') {
		grant.hidden = true;
		window.close();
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
		showPermission(error.name === 'NotAllowedError' ? 'denied' : 'prompt');
		micError.textContent = `${error.name}: ${error.message}`;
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
	micError.textContent = `${error.name}: ${error.message}`;
	grant.disabled = false;
});
