'use strict';

// Offscreen documents can use runtime messaging, but not chrome.storage.
async function getStorageData(key) {
	const response = await chrome.runtime.sendMessage({ type: 'SPELL_STORAGE', operation: 'get', key });
	if (!response?.success) throw new Error(response?.error || 'Storage unavailable');
	return response.value;
}

async function setStorageData(key, value) {
	const response = await chrome.runtime.sendMessage({ type: 'SPELL_STORAGE', operation: 'set', key, value });
	if (!response?.success) throw new Error(response?.error || 'Storage unavailable');
}
