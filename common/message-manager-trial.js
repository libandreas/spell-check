const MSG_MANAGER_LICENSE_STORAGE_KEY = '.skia/license.txt';
const MSG_MANAGER_LICENSE_PREFIX = 'P-';
const MSG_MANAGER_LICENSE_MARKER = 'Q7M9D2LX';
const MSG_MANAGER_LICENSE_PAYLOAD_LENGTH = 12;
const MSG_MANAGER_LICENSE_STATUS = {
	notFound: 'Not found',
	connecting: 'Connecting...',
	connectionError: 'Connection error',
	valid: 'License via: Signature',
	gumroadValid: 'License via: Gumroad',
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

let msgManagerLicensePublicKeyPromise = null;
let msgManagerLicenseRemoteValidationCount = 0;
let msgManagerLicenseReady;

function getMessageManagerLanguage() {
	const language = typeof MSG_MANAGER_UI_LANGUAGE !== 'undefined'
		? MSG_MANAGER_UI_LANGUAGE
		: document.documentElement.lang;
	return /^el(?:[-_]|$)/i.test(language) ? 'el' : 'en';
}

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
			displayText = 'Έγκυρη άδεια μέσω Gumroad' + normalizedStatusText.slice(status.gumroadValid.length);
		}
	}
	const fallbackText = statusElement.dataset.usageLoaded === '1'
		? (greek ? 'Δεν βρέθηκε άδεια.' : 'No license found.')
		: (greek ? 'Έλεγχος άδειας χρήσης…' : 'Loading usage...');
	statusElement.textContent = errorMessage || displayText || fallbackText;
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

		licenseInput.value = normalizedKey;
		setLicenseStatus(validationResult.status, validationResult.error);

		const now = String(Date.now());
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

async function refreshActiveLicenseIfNeeded() {
	const now = Date.now();
	const licenseRefreshIntervalMs = 24 * 60 * 60 * 1000;

	try {
		const lastCheckValue = await getStorageData('.skia/license-check.txt');
		const lastCheckTimestamp = parseInt(String(lastCheckValue || '').trim(), 10);
		if (Number.isFinite(lastCheckTimestamp) && lastCheckTimestamp > 0 && (now - lastCheckTimestamp) < licenseRefreshIntervalMs) {
			const [storedKey, active] = await Promise.all([
				getStorageData(MSG_MANAGER_LICENSE_STORAGE_KEY),
				getStorageData('.skia/active.txt')
			]);
			const key = normalizeLicenseKeyValue(storedKey);
			if (key.startsWith(MSG_MANAGER_LICENSE_PREFIX) && key.includes('.')) {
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

const trialStorageKey = '.skia/check-usage.txt';
const trialDayMs = 86400000;
let trialStatusTimer;

function updateTrialStatus(startedAt) {
	const status = document.getElementById('license-key-status');
	if (!status) return;
	clearTimeout(trialStatusTimer);
	const greek = getMessageManagerLanguage() === 'el';
	let text = greek ? 'Η δοκιμαστική περίοδος δεν έχει ξεκινήσει ακόμη.' : 'The trial has not started yet.';
	if (startedAt !== undefined) {
		const start = Number(startedAt);
		if (!Number.isSafeInteger(start) || start < 0) throw new Error('The trial record is invalid.');
		const remaining = start + MSG_MANAGER_TRIAL_DAYS * trialDayMs - Date.now();
		const days = Math.min(MSG_MANAGER_TRIAL_DAYS, Math.ceil(remaining / trialDayMs));
		if (greek) {
			if (days <= 0) text = 'Η δωρεάν δοκιμαστική περίοδος έληξε.';
			else if (days === 1) text = 'Απομένει μία ημέρα δωρεάν δοκιμής.';
			else text = `Απομένουν ${days} ημέρες δωρεάν δοκιμής.`;
		} else {
			text = days > 0 ? `${days} ${days === 1 ? 'day' : 'days'} left in the free trial.` : 'The free trial period has ended.';
		}
		if (days > 0) {
			const nextDay = Math.min(trialDayMs, remaining - (days - 1) * trialDayMs);
			trialStatusTimer = setTimeout(() => updateTrialStatus(start), nextDay);
		}
	}
	status.dataset.usageText = text;
	status.dataset.usageLoaded = '1';
	if (!status.dataset.licenseStatus || status.dataset.licenseStatus === MSG_MANAGER_LICENSE_STATUS.notFound) {
		status.textContent = text;
	}
}

async function checkUserTrial(onTrialNotice) {

	function serializeMsgManagerTextRecord(record) {
		return Object.entries(record).map(([key, value]) => `${key}=${value}`).join('\n');
	}

	try {
		const storageKey = trialStorageKey;
		const APP_TRIAL_DURATION_MS = MSG_MANAGER_TRIAL_DAYS * 24 * 60 * 60 * 1000;
		await initStorage();
		const trial = await navigator.locks.request(storageKey, async () => {
			if (String(await getStorageData('.skia/active.txt') ?? '').trim() === '1') return null;
			const record = parseMsgManagerTextRecord(await getStorageData(storageKey));
			const previousValue = serializeMsgManagerTextRecord(record);
			const now = Date.now();
			if (!Number.isSafeInteger(APP_TRIAL_DURATION_MS) || APP_TRIAL_DURATION_MS <= 0) {
				throw new Error('The trial duration is invalid.');
			}
			let startedAt = Number(record.trialStartedAt ?? now);
			const warningDay = Number(record['trial.warningDay'] ?? 0);
			if (!Number.isSafeInteger(startedAt) || startedAt < 0 ||
				!Number.isSafeInteger(warningDay) || warningDay < 0) throw new Error('The trial record is invalid.');
			if (now < startedAt) startedAt = now;
			const endsAt = startedAt + APP_TRIAL_DURATION_MS;
			const day = Math.floor((now - startedAt) / 86400000) + 1;
			const durationDays = Math.ceil(APP_TRIAL_DURATION_MS / 86400000);
			const showWarning = now < endsAt && day >= durationDays - 2 && day <= durationDays && warningDay !== day;
			record.trialStartedAt = startedAt;
			record['trial.warningDay'] = showWarning ? day : warningDay;
			if (serializeMsgManagerTextRecord(record) !== previousValue) {
				const revision = Number(record.revision ?? 0);
				if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('The trial revision is invalid.');
				record.revision = revision + 1;
				const nextValue = serializeMsgManagerTextRecord(record);
				await setStorageData(storageKey, nextValue);
				if (await getStorageData(storageKey) !== nextValue) throw new Error('Could not save trial state.');
			}
			updateTrialStatus(startedAt);
			return { expired: now >= endsAt, daysLeft: durationDays - day + 1, showWarning };
		});
		if (!trial) return true;
		if (!trial.expired && !trial.showWarning) return true;
		const greek = getMessageManagerLanguage() === 'el';
		const licensePrompt = greek
			? `Για να συνεχίσεις να χρησιμοποιείς το ${MSG_MANAGER_TRIAL_APP_NAME}, αγόρασε άδεια χρήσης ή πληκτρολόγησε το κλειδί σου`
			: `Purchase a license or enter your existing license key to continue using ${MSG_MANAGER_TRIAL_APP_NAME}`;
		if (trial.expired) {
			const heading = document.getElementById('trial-license-title');
			const title = greek ? 'Η δωρεάν δοκιμαστική περίοδος έληξε.' : 'The free trial period has ended.';
			const screen = document.getElementById('trial-license-screen');
			if (screen) {
				heading.textContent = title;
				screen.hidden = false;
				document.getElementById('close-trial-license').focus();
			} else {
				trigger_warning(title + ' ' + licensePrompt + '.');
			}
			onTrialNotice?.(trial);
			return false;
		}
		if (greek) {
			const remaining = trial.daysLeft === 1 ? 'Απομένει μία ημέρα' : `Απομένουν ${trial.daysLeft} ημέρες`;
			trigger_warning(`${remaining} δωρεάν δοκιμής. ${licensePrompt}.`);
		} else {
			const unit = trial.daysLeft === 1 ? 'day' : 'days';
			trigger_warning(`${trial.daysLeft} ${unit} left in the free trial. ${licensePrompt} after the trial ends.`);
		}
		onTrialNotice?.(trial);
		return true;
	} catch (error) {
		console.error(`[Trial Check] Failed: ${error?.stack || error?.message || String(error)}`);
		const prefix = getMessageManagerLanguage() === 'el'
			? 'Αποτυχία ελέγχου της δοκιμαστικής περιόδου' : 'Could not check trial';
		trigger_error(`${prefix}: ${error.message}`);
		return false;
	}
}

document.addEventListener('DOMContentLoaded', () => {
	msgManagerLicenseReady = refreshActiveLicenseIfNeeded().catch((error) => {
		console.warn(`[License] Refresh handler failed: ${error?.stack || error?.message || String(error)}`);
	});
	loadLicenseKeyIntoInput().catch((error) => {
		console.warn(`[License] Initial license input load failed: ${error?.stack || error?.message || String(error)}`);
	});
	setupLicenseKeyPersistence();
	const refreshTrialStatus = () => navigator.locks.request(trialStorageKey, async () => {
		const record = parseMsgManagerTextRecord(await getStorageData(trialStorageKey));
		updateTrialStatus(record.trialStartedAt);
	}).catch(error => {
		console.warn(`[Trial] Could not read trial status: ${error.message}`);
		const status = document.getElementById('license-key-status');
		if (status) {
			status.dataset.usageLoaded = '1';
			if (!status.dataset.licenseStatus || status.dataset.licenseStatus === MSG_MANAGER_LICENSE_STATUS.notFound) {
				setLicenseStatus(MSG_MANAGER_LICENSE_STATUS.notFound);
			}
		}
	});
	refreshTrialStatus();
	if (typeof uiLanguageEvents !== 'undefined' && document.getElementById('license-key-status')) {
		uiLanguageEvents.addEventListener('change', () => {
			const status = document.getElementById('license-key-status');
			if (status.dataset.licenseStatus) setLicenseStatus(status.dataset.licenseStatus);
			void refreshTrialStatus();
		});
	}
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) refreshTrialStatus();
	});
}, { once: true });
