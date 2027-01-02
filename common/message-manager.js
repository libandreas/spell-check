async function requestAppUsage(consume = false) {
	await initStorage();
	return navigator.locks.request(MSG_MANAGER_USAGE_STORAGE_KEY, async () => {
		const licensed = String(await getStorageData('.skia/active.txt') ?? '').trim() === '1';
		if (consume && licensed) return { licensed, allowed: true };
		const record = parseMsgManagerTextRecord(await getStorageData(MSG_MANAGER_USAGE_STORAGE_KEY));
		const now = Date.now();
		let resetAt = Number(record.resetAt ?? now);
		let count = Number(record.count ?? 0);
		if (!Number.isSafeInteger(resetAt) || resetAt < 0 || !Number.isSafeInteger(count) || count < 0) {
			throw new Error('The usage record is invalid.');
		}
		if (!Number.isSafeInteger(MSG_MANAGER_USAGE_LIMIT) || MSG_MANAGER_USAGE_LIMIT <= 0 ||
			!Number.isSafeInteger(MSG_MANAGER_RESET) || MSG_MANAGER_RESET <= 0) {
			throw new Error('The usage configuration is invalid.');
		}
		if (now < resetAt || now - resetAt >= MSG_MANAGER_RESET) {
			count = 0;
			resetAt = now;
		}
		const allowed = licensed || count < MSG_MANAGER_USAGE_LIMIT;
		if (consume && allowed) {
			const revision = Number(record.revision ?? 0);
			if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('The usage revision is invalid.');
			record.count = ++count;
			record.resetAt = resetAt;
			record.revision = revision + 1;
			const value = serializeMsgManagerTextRecord(record);
			await setStorageData(MSG_MANAGER_USAGE_STORAGE_KEY, value);
			if (await getStorageData(MSG_MANAGER_USAGE_STORAGE_KEY) !== value) throw new Error('Could not save usage state.');
		}
		return { licensed, allowed, regularRemaining: Math.max(0, MSG_MANAGER_USAGE_LIMIT - count), resetTimestamp: resetAt + MSG_MANAGER_RESET };
	});
}

const MSG_MANAGER_LICENSE_STORAGE_KEY = '.skia/license.txt';
const MSG_MANAGER_LICENSE_PREFIX = 'P-';
const MSG_MANAGER_LICENSE_MARKER = 'Q7M9D2LX';
const MSG_MANAGER_LICENSE_PAYLOAD_LENGTH = 12;
const MSG_MANAGER_LICENSE_STATUS = {
	notFound: 'Not found',
	connecting: 'Connecting...',
	connectionError: 'Connection error',
	valid: 'License via: Signature',
	gumroadValid: 'Valid license',
	invalid: 'Validation failed'
};
const MSG_MANAGER_LICENSE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnpBCz3jTPeH37GEKCAkc
0XV87oSQZLoGvDjHRrvSjuA2BbDLh5lG9GRlqRpedeWu5Q2cR+Yd1gvL6AvB3VvK
edWmoPJXcYBgM5N5Xkh7X3msIYxI76PKt20r6AFSEWWeB+/HfwR9oKx/VBmNTv1u
YIQ9gnpePXao8zx0Vz4Lqe2HXEE0ksGMbIZTzUraJq3io+yH0mwhfjm6FcK+T2m7
JdVjnqZCggx0QNTPq5G5QufCSkTcngWueSe+tN9OgjANdvFVuDq4xpqduuj3KeOi
lbRF0uSQx8HXmSojbKd1e1Dclk3QQAl5DapISALHSxBuumCTwDV1stNamxVMqW8W
1wIDAQAB
-----END PUBLIC KEY-----`;
function getMessageManagerLanguage() {
	const language = typeof MSG_MANAGER_UI_LANGUAGE !== 'undefined'
		? MSG_MANAGER_UI_LANGUAGE
		: document.documentElement.lang;
	return /^el(?:[-_]|$)/i.test(language) ? 'el' : 'en';
}

function formatMsgManagerUsageResetTime(resetTimestamp) {
	const resetDate = new Date(resetTimestamp);
	if (getMessageManagerLanguage() === 'el') {
		return resetDate.toLocaleString('el-GR', { dateStyle: 'medium', timeStyle: 'short' });
	}
	const resetDateText = resetDate.toLocaleDateString(undefined, {
		day: 'numeric',
		month: 'long'
	});
	const resetTimeText = resetDate.toLocaleTimeString(undefined, {
		hour: '2-digit',
		minute: '2-digit'
	});

	return `${resetDateText} at ${resetTimeText}`;
}
let msgManagerLicensePublicKeyPromise = null;
let msgManagerLicenseRemoteValidationCount = 0;
let msgManagerLicenseReady;


function setLicenseStatus(statusText, errorMessage) {
	const statusElement = document.getElementById('license-key-status');
	if (!statusElement) {
		return;
	}

	const normalizedStatusText = String(statusText || MSG_MANAGER_LICENSE_STATUS.notFound);
	const showsUsage = normalizedStatusText === MSG_MANAGER_LICENSE_STATUS.notFound;
	statusElement.dataset.licenseStatus = normalizedStatusText;
	const greek = getMessageManagerLanguage() === 'el';
	let displayText = showsUsage ? statusElement.dataset.usageText : normalizedStatusText;
	if (greek && !showsUsage) {
		const status = MSG_MANAGER_LICENSE_STATUS;
		if (normalizedStatusText === status.connecting) displayText = 'Σύνδεση…';
		else if (normalizedStatusText === status.connectionError) displayText = 'Σφάλμα σύνδεσης';
		else if (normalizedStatusText === status.invalid) displayText = 'Η επαλήθευση της άδειας απέτυχε';
		else if (normalizedStatusText.startsWith(status.valid)) {
			displayText = 'Έγκυρη άδεια με ψηφιακή υπογραφή' + normalizedStatusText.slice(status.valid.length);
		} else if (normalizedStatusText.startsWith(status.gumroadValid)) {
			displayText = 'Έγκυρη άδεια' + normalizedStatusText.slice(status.gumroadValid.length);
		}
	}
	statusElement.textContent = errorMessage || displayText || (greek ? 'Φόρτωση χρήσεων…' : 'Loading usage...');
	statusElement.classList.toggle('success', normalizedStatusText.startsWith(MSG_MANAGER_LICENSE_STATUS.valid) || normalizedStatusText.startsWith(MSG_MANAGER_LICENSE_STATUS.gumroadValid));
	statusElement.classList.toggle('invalid', normalizedStatusText === MSG_MANAGER_LICENSE_STATUS.invalid || normalizedStatusText === MSG_MANAGER_LICENSE_STATUS.connectionError);

}

function setLicenseRemoteValidationBusy(isBusy) {
	if (isBusy) {
		msgManagerLicenseRemoteValidationCount += 1;
		setLicenseStatus(MSG_MANAGER_LICENSE_STATUS.connecting);
	} else {
		msgManagerLicenseRemoteValidationCount = Math.max(0, msgManagerLicenseRemoteValidationCount - 1);
	}
}

function normalizeLicenseKeyValue(rawValue) {
	return String(rawValue || '').trim().toUpperCase();
}

async function getLicensePublicKey() {
	if (msgManagerLicensePublicKeyPromise) {
		return msgManagerLicensePublicKeyPromise;
	}

	if (!crypto?.subtle) {
		throw new Error('Web Crypto API is unavailable.');
	}

	const pemBody = MSG_MANAGER_LICENSE_PUBLIC_KEY_PEM
		.replace(/-----BEGIN PUBLIC KEY-----/g, '')
		.replace(/-----END PUBLIC KEY-----/g, '')
		.replace(/\s+/g, '');
	const binaryString = atob(pemBody);
	const keyBytes = new Uint8Array(binaryString.length);
	for (let i = 0; i < binaryString.length; i += 1) {
		keyBytes[i] = binaryString.charCodeAt(i);
	}

	msgManagerLicensePublicKeyPromise = crypto.subtle.importKey(
		'spki',
		keyBytes.buffer,
		{
			name: 'RSASSA-PKCS1-v1_5',
			hash: 'SHA-256'
		},
		false,
		['verify']
	);

	return msgManagerLicensePublicKeyPromise;
}

async function validateLicenseKey(licenseKey) {
	const normalizedKey = normalizeLicenseKeyValue(licenseKey);
	if (!normalizedKey) {
		return {
			valid: false,
			status: MSG_MANAGER_LICENSE_STATUS.notFound
		};
	}

	if (!normalizedKey.startsWith(MSG_MANAGER_LICENSE_PREFIX) && typeof APP_GUMROAD_PRODUCT_IDS !== 'undefined') {
		try {
			const gumroadProductIds = Array.isArray(APP_GUMROAD_PRODUCT_IDS)
				? APP_GUMROAD_PRODUCT_IDS
					.map((productId) => String(productId || '').trim())
					.filter(Boolean)
				: [];

			if (!gumroadProductIds.length) {
				return {
					valid: false,
					status: MSG_MANAGER_LICENSE_STATUS.invalid
				};
			}

			setLicenseRemoteValidationBusy(true);
			try {
				let hadConnectionError = false;
				let validationError = '';

				for (const productId of gumroadProductIds) {
					const requestBody = new URLSearchParams();
					requestBody.set('product_id', productId);
					requestBody.set('license_key', normalizedKey);
					requestBody.set('increment_uses_count', 'false');

					const response = await fetch('https://api.gumroad.com/v2/licenses/verify', {
						method: 'POST',
						body: requestBody
					});
					const responseText = await response.text();
					let responseData = null;
					try {
						responseData = JSON.parse(responseText);
					} catch (parseError) {
						hadConnectionError = true;
						validationError = response.ok ? parseError.message : responseText || `${response.status} ${response.statusText}`;
						continue;
					}
					if (!response.ok) {
						hadConnectionError = true;
						validationError = responseData?.message || `${response.status} ${response.statusText}`;
						continue;
					}

					if (responseData?.success === true) {
						const purchaseEmail = String(responseData?.purchase?.email || '').trim();
						return {
							valid: true,
							status: purchaseEmail
								? `${MSG_MANAGER_LICENSE_STATUS.gumroadValid} (${purchaseEmail})`
								: MSG_MANAGER_LICENSE_STATUS.gumroadValid,
							key: normalizedKey
						};
					}

					if (responseData?.success !== false) {
						hadConnectionError = true;
					}
					validationError = responseData?.message || responseText;
				}

				if (!hadConnectionError) {
					return {
						valid: false,
						status: MSG_MANAGER_LICENSE_STATUS.invalid,
						error: validationError
					};
				}

				return {
					valid: false,
					status: MSG_MANAGER_LICENSE_STATUS.connectionError,
					error: validationError
				};
			} finally {
				setLicenseRemoteValidationBusy(false);
			}
		} catch (error) {
			return {
				valid: false,
				status: MSG_MANAGER_LICENSE_STATUS.connectionError,
				error: error?.message || String(error)
			};
		}

		return {
			valid: false,
			status: MSG_MANAGER_LICENSE_STATUS.invalid
		};
	}

	const pattern = new RegExp(`^P-([A-Z0-9]{${MSG_MANAGER_LICENSE_MARKER.length}})-([A-Z0-9]{${MSG_MANAGER_LICENSE_PAYLOAD_LENGTH}})(?:[.]([A-F0-9]+)[.])?([A-F0-9]+)$`);
	const match = normalizedKey.match(pattern);
	if (!match) {
		return {
			valid: false,
			status: MSG_MANAGER_LICENSE_STATUS.invalid
		};
	}

	const marker = match[1];
	const encodedDetails = match[3];
	if (marker !== MSG_MANAGER_LICENSE_MARKER || (encodedDetails && encodedDetails.length % 2 !== 0)) {
		return {
			valid: false,
			status: MSG_MANAGER_LICENSE_STATUS.invalid
		};
	}

	const payload = encodedDetails ? match[2] + '.' + encodedDetails : match[2];
	const signatureHex = match[4];
	if (!signatureHex || signatureHex.length % 2 !== 0 || /[^0-9A-F]/i.test(signatureHex)) {
		return {
			valid: false,
			status: MSG_MANAGER_LICENSE_STATUS.invalid
		};
	}

	const signatureBytes = new Uint8Array(signatureHex.length / 2);
	for (let i = 0; i < signatureHex.length; i += 2) {
		signatureBytes[i / 2] = parseInt(signatureHex.slice(i, i + 2), 16);
	}

	let didVerify = false;
	let details;
	try {
		const publicKey = await getLicensePublicKey();
		const message = `${MSG_MANAGER_LICENSE_PREFIX}${marker}-${payload}`;
		didVerify = await crypto.subtle.verify(
			{
				name: 'RSASSA-PKCS1-v1_5'
			},
			publicKey,
			signatureBytes,
			new TextEncoder().encode(message)
		);
		if (didVerify && encodedDetails) {
			const bytes = Uint8Array.from(encodedDetails.match(/../g), pair => parseInt(pair, 16));
			details = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
			// Το πλήθος υπολογιστών ή χρηστών δηλώνει μόνο τους όρους της άδειας.
			// Ελέγχουμε τη μορφή του αριθμού. Η εφαρμογή δεν πρέπει να μετρά εγκαταστάσεις
			// ή χρήστες ούτε να επιβάλλει το όριο. Μελλοντικά μπορεί να το αναλάβει ανεξάρτητο backend.
			const count = details?.users ?? details?.computers;
			if (typeof details?.customer !== 'string' || !details.customer.trim() ||
				!Number.isSafeInteger(count) || count < 1) {
				return { valid: false, status: MSG_MANAGER_LICENSE_STATUS.invalid };
			}
		}
	} catch (error) {
		console.warn(`[License] Failed to verify license key: ${error?.stack || error?.message || String(error)}`);
		return {
			valid: false,
			status: MSG_MANAGER_LICENSE_STATUS.invalid,
			error: error?.message || String(error)
		};
	}

	if (!didVerify) {
		return {
			valid: false,
			status: MSG_MANAGER_LICENSE_STATUS.invalid
		};
	}

	const customer = details?.customer === 'Ανώνυμος πελάτης' ? 'Anonymous' : details?.customer;
	return {
		valid: true,
		status: details
			? `${MSG_MANAGER_LICENSE_STATUS.valid} (${customer})`
			: MSG_MANAGER_LICENSE_STATUS.valid,
		key: normalizedKey
	};
}

function isLicenseValidationConnectionError(validationResult) {
	return validationResult?.status === MSG_MANAGER_LICENSE_STATUS.connectionError;
}

async function loadLicenseKeyIntoInput() {
	const licenseInput = document.getElementById('license-key-input');
	if (!licenseInput) {
		return;
	}

	try {
		const storedLicenseKey = await getStorageData(MSG_MANAGER_LICENSE_STORAGE_KEY);
		const normalizedKey = normalizeLicenseKeyValue(storedLicenseKey);
		licenseInput.value = normalizedKey;
	} catch (error) {
		console.warn(`[License] Failed to load license key into input: ${error?.stack || error?.message || String(error)}`);
	}
}

async function refreshStoredLicenseStatus() {
	try {
		const storedLicenseKey = await getStorageData(MSG_MANAGER_LICENSE_STORAGE_KEY);
		const normalizedKey = normalizeLicenseKeyValue(storedLicenseKey);
		const validationResult = await validateLicenseKey(normalizedKey);

		setLicenseStatus(validationResult.status, validationResult.error);
		if (!isLicenseValidationConnectionError(validationResult)) {
			await setStorageData('.skia/active.txt', validationResult.valid ? '1' : '0');
			document.dispatchEvent(new CustomEvent('license-status-changed', { detail: { licensed: validationResult.valid } }));
		}

		return validationResult;
	} catch (error) {
		console.warn(`[License] Failed to refresh stored license status: ${error?.stack || error?.message || String(error)}`);
		setLicenseStatus(MSG_MANAGER_LICENSE_STATUS.connectionError, error?.message || String(error));
		return {
			valid: false,
			status: MSG_MANAGER_LICENSE_STATUS.connectionError
		};
	}
}

async function saveLicenseKeyFromInput() {
	const licenseInput = document.getElementById('license-key-input');
	if (!licenseInput) {
		return;
	}

	try {
		const normalizedKey = normalizeLicenseKeyValue(licenseInput.value);
		const validationResult = await validateLicenseKey(normalizedKey);
		const now = String(Date.now());

		licenseInput.value = normalizedKey;
		setLicenseStatus(validationResult.status, validationResult.error);

		if (!normalizedKey) {
			await Promise.all([
				setStorageData(MSG_MANAGER_LICENSE_STORAGE_KEY, ''),
				setStorageData('.skia/active.txt', '0'),
				setStorageData('.skia/license-check.txt', now)
			]);
		} else if (isLicenseValidationConnectionError(validationResult)) {
			await setStorageData(MSG_MANAGER_LICENSE_STORAGE_KEY, normalizedKey);
		} else if (!validationResult.valid) {
			await Promise.all([
				setStorageData(MSG_MANAGER_LICENSE_STORAGE_KEY, normalizedKey),
				setStorageData('.skia/active.txt', '0'),
				setStorageData('.skia/license-check.txt', now)
			]);
		} else {
			await Promise.all([
				setStorageData(MSG_MANAGER_LICENSE_STORAGE_KEY, normalizedKey),
				setStorageData('.skia/active.txt', '1'),
				setStorageData('.skia/license-check.txt', now)
			]);
		}
		if (!isLicenseValidationConnectionError(validationResult)) {
			document.dispatchEvent(new CustomEvent('license-status-changed', { detail: { licensed: validationResult.valid } }));
		}
		return validationResult.valid;
	} catch (error) {
		console.warn(`[License] Failed to save license key: ${error?.stack || error?.message || String(error)}`);
		setLicenseStatus(MSG_MANAGER_LICENSE_STATUS.connectionError, error?.message || String(error));
		return false;
	}
}

async function refreshActiveLicenseIfNeeded(cachedOnly = false) {
	const now = Date.now();
	const licenseRefreshIntervalMs = 24 * 60 * 60 * 1000;

	try {
		const lastCheckValue = cachedOnly ? null : await getStorageData('.skia/license-check.txt');
		const lastCheckTimestamp = parseInt(String(lastCheckValue || '').trim(), 10);
		if (cachedOnly || (Number.isFinite(lastCheckTimestamp) && lastCheckTimestamp > 0 && (now - lastCheckTimestamp) < licenseRefreshIntervalMs)) {
			const [storedKey, active] = await Promise.all([
				getStorageData(MSG_MANAGER_LICENSE_STORAGE_KEY),
				getStorageData('.skia/active.txt')
			]);
			const key = normalizeLicenseKeyValue(storedKey);
			if (!cachedOnly && key.startsWith(MSG_MANAGER_LICENSE_PREFIX) && key.includes('.')) {
				await refreshStoredLicenseStatus();
				return;
			}
			setLicenseStatus(String(active).trim() === '1'
				? (key.startsWith(MSG_MANAGER_LICENSE_PREFIX) ? MSG_MANAGER_LICENSE_STATUS.valid : MSG_MANAGER_LICENSE_STATUS.gumroadValid)
				: (key ? MSG_MANAGER_LICENSE_STATUS.invalid : MSG_MANAGER_LICENSE_STATUS.notFound));
			return;
		}

		const storedLicenseKey = await getStorageData(MSG_MANAGER_LICENSE_STORAGE_KEY);
		const validationResult = await validateLicenseKey(storedLicenseKey);
		if (isLicenseValidationConnectionError(validationResult)) {
			setLicenseStatus(validationResult.status, validationResult.error);
			await setStorageData('.skia/license-check.txt', String(now));
			return;
		}

		await Promise.all([
			setStorageData('.skia/active.txt', validationResult.valid ? '1' : '0'),
			setStorageData('.skia/license-check.txt', String(now))
		]);
		setLicenseStatus(validationResult.status, validationResult.error);
		document.dispatchEvent(new CustomEvent('license-status-changed', { detail: { licensed: validationResult.valid } }));
	} catch (error) {
		console.warn(`[License] Failed to refresh active license: ${error?.stack || error?.message || String(error)}`);
		setLicenseStatus(MSG_MANAGER_LICENSE_STATUS.connectionError, error?.message || String(error));
	}
}

function setupLicenseKeyPersistence() {
	const licenseInput = document.getElementById('license-key-input');
	for (const action of ['copy', 'cut', 'dragstart']) {
		licenseInput?.addEventListener(action, event => event.preventDefault());
	}
	const activate = document.getElementById('activate-license');
	if (licenseInput && activate) {
		activate.addEventListener('click', async () => {
			activate.disabled = licenseInput.readOnly = true;
			try {
				await msgManagerLicenseReady;
				if (!await saveLicenseKeyFromInput()) return;
				const section = activate.closest('details');
				if (section) section.open = false;
				else if (typeof closeSettingsPanelUI === 'function') closeSettingsPanelUI();
				else document.getElementById('close-settings').click();
			} finally {
				licenseInput.readOnly = activate.disabled = false;
			}
		});
		licenseInput.addEventListener('change', async () => {
			if (activate.disabled || normalizeLicenseKeyValue(licenseInput.value)) return;
			activate.disabled = licenseInput.readOnly = true;
			try {
				await msgManagerLicenseReady;
				await saveLicenseKeyFromInput();
			} finally {
				licenseInput.readOnly = activate.disabled = false;
			}
		});
	}

	const settingsButton = document.getElementById('settings-button');
	if (settingsButton) {
		settingsButton.addEventListener('click', () => {
			if (activate?.disabled) return;
			Promise.all([loadLicenseKeyIntoInput(), refreshActiveLicenseIfNeeded()]).catch((error) => {
				console.warn(`[License] Settings button handler failed: ${error?.stack || error?.message || String(error)}`);
			});
		});
	}
}


let firstUsageLicenseCheck;
async function checkUserUsage() {
	try {
		if (typeof APP_FREE_MODE !== 'undefined' && APP_FREE_MODE) return true;
		await msgManagerLicenseReady;
		firstUsageLicenseCheck ??= refreshActiveLicenseIfNeeded();
		await firstUsageLicenseCheck;
		const state = await requestAppUsage(true);
		if (state.licensed) return true;
		if (!state.allowed) {
			const resetTime = formatMsgManagerUsageResetTime(state.resetTimestamp);
			if (openUsageLimitScreen) await openUsageLimitScreen(state);
			else trigger_error(`Your free uses have run out. Usage resets on ${resetTime}. Purchase an unlimited license to skip this.`);
			return false;
		}
		document.dispatchEvent(new CustomEvent('usage-state-changed', { detail: state }));
		const remaining = state.regularRemaining;
		if (remaining <= 3 && !openUsageLimitScreen) {
			const resetTime = formatMsgManagerUsageResetTime(state.resetTimestamp);
			const message = remaining === 0 ? 'This was your last free use.' : `${remaining} free ${remaining === 1 ? 'use' : 'uses'} left.`;
			if (getMessageManagerLanguage() === 'el') {
				const notice = remaining === 0 ? 'Αυτή ήταν η τελευταία σου δωρεάν χρήση.'
					: remaining === 1 ? 'Σου μένει μία δωρεάν χρήση.' : `Σου μένουν ${remaining} δωρεάν χρήσεις.`;
				trigger_warning(`${notice} Ανανέωση στις ${resetTime}. Αγόρασε άδεια απεριόριστης χρήσης για να μη χρειάζεται να περιμένεις.`);
			} else {
				trigger_warning(`${message} Usage resets on ${resetTime}. Purchase an unlimited license to skip this.`);
			}
		}
		return true;
	} catch (error) {
		console.error(`[Usage Check] Failed: ${error?.stack || error?.message || String(error)}`);
		trigger_error(`Could not check usage: ${error.message}`);
		return false;
	}
}

document.addEventListener('DOMContentLoaded', () => {
	msgManagerLicenseReady = refreshActiveLicenseIfNeeded(true).catch((error) => {
		console.warn(`[License] Refresh handler failed: ${error?.stack || error?.message || String(error)}`);
	});
	loadLicenseKeyIntoInput().catch((error) => {
		console.warn(`[License] Initial license input load failed: ${error?.stack || error?.message || String(error)}`);
	});
	setupLicenseKeyPersistence();
}, { once: true });

let openUsageLimitScreen;
if (document.currentScript) document.addEventListener('DOMContentLoaded', () => {
	const screen = document.getElementById('usage-limit-screen');
	const licenseStatus = document.getElementById('license-key-status');
	if (!screen && !licenseStatus) return;
	if (typeof window.acquireVsCodeApi === 'function' || window.vscode) return;
	const resetTimes = screen?.querySelectorAll('[data-usage-reset-time]') ?? [];
	const closeButton = document.getElementById('close-usage-limit-screen');
	let refreshSequence = 0;

	let resetTimer;

	async function refreshUsageScreen() {
		const sequence = ++refreshSequence;
		try {
			await msgManagerLicenseReady;
			const state = await requestAppUsage();
			if (sequence !== refreshSequence) return;
			clearTimeout(resetTimer);
			if (screen && (state.licensed || state.regularRemaining > 0)) screen.hidden = true;
			if (!state.licensed && state.regularRemaining < MSG_MANAGER_USAGE_LIMIT) {
				resetTimer = setTimeout(refreshUsageScreen, Math.max(0, state.resetTimestamp - Date.now()));
			}
			for (const resetTime of resetTimes) {
				resetTime.textContent = formatMsgManagerUsageResetTime(state.resetTimestamp);
			}
			if (!licenseStatus) return;
			const reset = formatMsgManagerUsageResetTime(state.resetTimestamp);
			licenseStatus.dataset.usageText = typeof formatAppUsage === 'function'
				? formatAppUsage(state.regularRemaining, state.regularRemaining < MSG_MANAGER_USAGE_LIMIT ? reset : '')
				: `${state.regularRemaining} ${state.regularRemaining === 1 ? 'action' : 'actions'} left · resets ${reset}`;
			if (!state.licensed && licenseStatus.dataset.licenseStatus === MSG_MANAGER_LICENSE_STATUS.notFound) {
				licenseStatus.textContent = licenseStatus.dataset.usageText;
			}

		} catch (error) {
			if (sequence !== refreshSequence) return;
			console.error(`[Usage Screen] Could not read usage: ${error?.stack || error?.message || String(error)}`);
			trigger_error(error?.message || String(error));
		}
	}

	void refreshUsageScreen();
	document.addEventListener('settings-opened', refreshUsageScreen);
	document.addEventListener('usage-state-changed', refreshUsageScreen);
	document.addEventListener('license-status-changed', refreshUsageScreen);
	if (!screen) return;
	openUsageLimitScreen = state => {
		++refreshSequence;
		clearTimeout(resetTimer);
		resetTimer = setTimeout(refreshUsageScreen, Math.max(0, state.resetTimestamp - Date.now()));
		screen.querySelector('[data-usage-reset-time]').textContent = formatMsgManagerUsageResetTime(state.resetTimestamp);
		screen.hidden = false;
		closeButton.focus();
	};
}, { once: true });
