const MSG_MANAGER_USAGE_STORAGE_KEY = '.skia/check-usage.txt';

async function requestOffscreenStorage(operation, area, key, value) {
	const response = await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STORAGE', operation, area, key, value });
	if (!response?.success) throw new Error(response?.error || 'Offscreen storage request failed.');
	return response.value;
}

function parseMsgManagerTextRecord(rawValue) {
	const record = {};
	for (const line of String(rawValue ?? '').split(/\r?\n/)) {
		const separator = line.indexOf('=');
		if (separator < 1) continue;
		const key = line.slice(0, separator).trim();
		if (key) record[key] = line.slice(separator + 1).trim();
	}
	return record;
}

function serializeMsgManagerTextRecord(record) {
	return Object.entries(record).map(([key, value]) => `${key}=${value}`).join('\n');
}

/**
 * Storage Adapter - Unified storage interface:
 * 
 * FLOW:
 * - .skia/ TXT and CRED: active settings bridge, otherwise Chrome sync or browser storage
 * - Completed Hugging Face and Cloudflare OAuth sessions: Chrome sync in the extension
 * - Other .skia/ data: browser storage, even with an open project
 * - .prompts/ data: browser storage shared by the sidebar and tab scripts
 * - .tmp/ attachments and other paths: project filesystem when available, otherwise browser storage
 */

// Storage availability flags
let chromeStorageAvailable = false;
let chromeStorageSyncAvailable = false;
let localStorageAvailable = false;
let storageInitPromise;


function getStorageRoute(key) {
	if (getApplicationStorageSetting(key) &&
		typeof globalThis.applicationSettingsBridge?.postMessage === 'function') {
		return 'settings';
	}
	if (shouldUseFileStorage(key) && globalThis.persistentDirectoryHandle) return 'filesystem';
	return isChromeExtension() ? 'chrome' : 'local';
}

function getApplicationStorageSetting(key) {
	const normalizedKey = String(key || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
	if (!isSkiaWorkspaceFile(normalizedKey) || !/\.(txt|cred)$/i.test(normalizedKey)) return null;
	return 'skia.' + normalizedKey.slice(6);
}

const localOAuthKeys = ['huggingface-oauth', '.skia/cloudflare-oauth.json'];

function getChromeStorageAreaName(key) {
	if (String(key).startsWith('.skia/tasks/')) return 'local';
	// Keep the OpenAI OAuth session and its connection credential on this device.
	if (key === '.skia/openai-oauth.cred' || key === '.skia/ai-connection-openai-oauth.cred') return 'local';
	if (localOAuthKeys.includes(key)) return 'local';
	const setting = getApplicationStorageSetting(key);
	if (setting === 'skia.ui-zoom.txt' || setting === 'skia.speech-synthesis.txt') return 'local';
	return setting ? 'sync' : 'local';
}

const pendingStorageSettings = new Map();
let storageSettingsSequence = 0;
let storageSettingsQueue = Promise.resolve();

if (typeof window !== 'undefined') {
	window.addEventListener('message', (event) => {
		const message = event.data;
		if (message?.type !== 'application-settings-response') return;
		const request = pendingStorageSettings.get(message.requestId);
		if (!request) return;
		pendingStorageSettings.delete(message.requestId);
		clearTimeout(request.timeout);
		if (message.error) request.reject(new Error(message.error));
		else request.resolve(message.value ?? null);
	});
}

function requestStorageSetting(operation, key, value) {
	const setting = getApplicationStorageSetting(key);
	if (!setting) return Promise.reject(new Error(`Unsupported application setting: ${key}`));
	const result = storageSettingsQueue.then(() => new Promise((resolve, reject) => {
		const requestId = `application-settings-${Date.now()}-${++storageSettingsSequence}`;
		const timeout = setTimeout(() => {
			pendingStorageSettings.delete(requestId);
			reject(new Error(`Application settings request timed out. operation=${operation} | key=${key}`));
		}, 30000);
		pendingStorageSettings.set(requestId, { resolve, reject, timeout });
		try {
			globalThis.applicationSettingsBridge.postMessage({ type: 'application-settings-request', requestId, operation, setting, value });
		} catch (error) {
			pendingStorageSettings.delete(requestId);
			clearTimeout(timeout);
			reject(error);
		}
	}));
	storageSettingsQueue = result.catch(() => {});
	return result;
}

function shouldSerializeAsJson(key) {
	return typeof key === 'string' && key.toLowerCase().endsWith('.json');
}

async function listStorageEntries(directoryPath = '.', { recursive = false, excludeDirectory, signal } = {}) {
	await initStorage();
	const virtualPrompts = /^\.prompts(?:\/|$)/i.test(String(directoryPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''));
	if (!virtualPrompts) await globalThis.vscodeFileSystemReady;
	if (!virtualPrompts && globalThis.vscodeFileSystemReady) {
		// console.log(`[VSCode Filesystem] list | activeDirectory=${globalThis.persistentDirectoryHandle?._path || 'none'} | path=${directoryPath}`);
		if (!globalThis.persistentDirectoryHandle) throw new Error(`VS Code project filesystem is unavailable while listing: ${directoryPath}`);
	}
	signal?.throwIfAborted();
	const path = String(directoryPath || '.').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
	const parts = path === '.' ? [] : path.split('/');
	const prefix = parts.length ? parts.join('/') + '/' : '';
	const entries = new Map();
	if (!virtualPrompts && globalThis.persistentDirectoryHandle) {
		let directory = globalThis.persistentDirectoryHandle;
		for (const part of parts) directory = await directory.getDirectoryHandle(part);
		const collect = async (handle, parentPath) => {
			for await (const [name, entry] of handle.entries()) {
				signal?.throwIfAborted();
				if (!parentPath && name === '.prompts') continue;
				const entryPath = parentPath + name;
				if (entry.kind === 'directory' && excludeDirectory?.(name, entryPath)) continue;
				entries.set(entryPath, { path: entryPath, kind: entry.kind });
				if (recursive && entry.kind === 'directory') await collect(entry, entryPath + '/');
			}
		};
		await collect(directory, prefix);
		if (!prefix && !excludeDirectory?.('.prompts', '.prompts')) {
			const promptEntries = await listStorageEntries('.prompts', { recursive, signal });
			if (promptEntries.length) {
				entries.set('.prompts', { path: '.prompts', kind: 'directory' });
				if (recursive) {
					for (const entry of promptEntries) entries.set(entry.path, entry);
				}
			}
		}
	} else {
		let keys;
		if (isChromeExtension()) {
			if (!isExtensionContextValid()) throw new Error('Chrome storage is unavailable.');
			keys = globalThis.isOffscreenDocument ? await requestOffscreenStorage('keys', 'local') : await chrome.storage.local.getKeys();
		} else {
			const storage = getSafeLocalStorage();
			if (!storage) throw new Error('Local storage is unavailable.');
			keys = Object.keys(storage);
		}
		const internalKeys = new Set(['folderAccessList', 'ideAppliedSuggestionMessageIds', 'ideRejectedSuggestionMessageIds', 'placementTargetRangeTipShown']);
		for (const key of keys) {
			signal?.throwIfAborted();
			if (/^\.skia(\/|$)/i.test(key) || internalKeys.has(key) || key.includes('.vscodeApiState.') || key.startsWith('remote-ui:')) continue;
			if (!key.startsWith(prefix)) continue;
			const segments = key.slice(prefix.length).split('/');
			if (segments.some(part => !part || part === '.')) continue;
			const count = recursive ? segments.length : 1;
			for (let index = 0; index < count; index++) {
				const entryPath = prefix + segments.slice(0, index + 1).join('/');
				const kind = index < segments.length - 1 ? 'directory' : 'file';
				if (kind === 'directory' && excludeDirectory?.(segments[index], entryPath)) break;
				entries.set(entryPath, { path: entryPath, kind });
			}
		}
	}
	return [...entries.values()].sort((first, second) => first.path.localeCompare(second.path));
}

function shouldUseFileStorage(key) {
	if (localOAuthKeys.includes(key) && isChromeExtension()) return false;
	return typeof key === 'string' && !/^\.(?:skia|prompts)\//i.test(key.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''));
}



function isSkiaWorkspaceFile(key) {
	return typeof key === 'string' && key.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase().startsWith('.skia/');
}

function storageValuesAreEqual(firstValue, secondValue) {
	if (firstValue === secondValue) {
		return true;
	}

	if (
		firstValue === null ||
		secondValue === null ||
		typeof firstValue !== 'object' ||
		typeof secondValue !== 'object'
	) {
		return false;
	}

	return JSON.stringify(firstValue) === JSON.stringify(secondValue);
}

function isImageStorageKey(key) {
	const lowerKey = String(key || '').toLowerCase();
	return lowerKey.endsWith('.jpg') || lowerKey.endsWith('.jpeg') ||
		lowerKey.endsWith('.webp') || lowerKey.endsWith('.png') ||
		lowerKey.endsWith('.gif') || lowerKey.endsWith('.bmp') ||
		lowerKey.endsWith('.svg');
}

/**
 * Safely access localStorage.
 * Returns null in restricted/sandboxed contexts where localStorage is blocked.
 */
function getSafeLocalStorage() {
	try {
		if (typeof window === 'undefined') {
			return null;
		}

		const storage = window.localStorage;
		if (!storage) {
			return null;
		}

		return storage;
	} catch (e) {
		return null;
	}
}

/**
 * Validate that localStorage is writable/readable.
 */
function canUseLocalStorage() {
	const storage = getSafeLocalStorage();
	if (!storage) {
		return false;
	}

	try {
		storage.setItem('_test', '1');
		storage.removeItem('_test');
		return true;
	} catch (e) {
		return false;
	}
}

/**
 * Check if we're in a Chrome extension environment
 */
function isChromeExtension() {
	return typeof globalThis.acquireVsCodeApi !== 'function'
		&& !globalThis.isJetBrainsWebview
		&& !!(globalThis.chrome?.runtime?.id && (globalThis.chrome?.storage?.local || globalThis.isOffscreenDocument));
}

/**
 * Check if the extension context is still valid
 * Returns false if the extension was reloaded/updated and context is stale
 */
function isExtensionContextValid() {
	try {
		// chrome.runtime.id becomes undefined when the extension context is invalidated
		return typeof chrome !== 'undefined' &&
			chrome.runtime &&
			typeof chrome.runtime.id !== 'undefined';
	} catch (e) {
		return false;
	}
}

/**
 * Initialize and detect all available storage mechanisms
 */
function initStorage() {
	if (!storageInitPromise) {
		const started = performance.now();
		storageInitPromise = initializeStorage().catch(error => {
			storageInitPromise = undefined;
			console.error(`[Startup] storage failed after ${(performance.now() - started).toFixed(1)}ms: ${error.message}`);
			throw error;
		});
	}
	return storageInitPromise;
}

async function initializeStorage() {
	const started = performance.now();
	let previous = started;
	const mark = stage => {
		if (globalThis.chrome?.runtime?.id && location.protocol !== 'chrome-extension:') return;
		const now = performance.now();
		console.log(`[Startup] storage ${stage} stepMs=${(now - previous).toFixed(1)} totalMs=${(now - started).toFixed(1)} timeMs=${now.toFixed(1)}`);
		previous = now;
	};
	await globalThis.applicationSettingsReady;
	mark('settings ready');
	if (globalThis.isOffscreenDocument) {
		await requestOffscreenStorage('initialize');
		chromeStorageAvailable = true;
		chromeStorageSyncAvailable = true;
		return;
	}

	// 1. Check Chrome Storage (priority for extension environment)
	if (isChromeExtension()) {
		// Assume available if API exists, as test read might fail in some contexts but write works
		chromeStorageAvailable = true;
		chromeStorageSyncAvailable = !!(chrome.storage && chrome.storage.sync);
		await navigator.locks.request('ceres-settings-sync-migration', async () => {
			mark('settings lock acquired');
			const migrationKey = 'ceres-settings-sync-migrated';
			const speechKey = '.skia/speech-synthesis.txt';
			const speechMigrated = 'speech-synthesis-local-migrated';
			const local = await chrome.storage.local.get([migrationKey, speechMigrated, speechKey]);
			if (!local[speechMigrated]) {
				try {
					const synced = await chrome.storage.sync.get(speechKey);
					if (Object.hasOwn(synced, speechKey)) {
						if (!Object.hasOwn(local, speechKey)) {
							await chrome.storage.local.set({ [speechKey]: synced[speechKey] });
						}
						await chrome.storage.sync.remove(speechKey);
					}
					await chrome.storage.local.set({ [speechMigrated]: true });
				} catch (error) {
					console.error(`[Speech] Local migration failed: ${error.message}`);
				}
			}
			if (local[migrationKey]) return;
			const keys = (await chrome.storage.local.getKeys()).filter(key => getChromeStorageAreaName(key) === 'sync');
			if (keys.length) {
				const localSettings = await chrome.storage.local.get(keys);
				const syncedSettings = await chrome.storage.sync.get(keys);
				const settingsToMove = {};
				for (const key of keys) {
					if (!Object.hasOwn(syncedSettings, key)) settingsToMove[key] = localSettings[key];
				}
				if (Object.keys(settingsToMove).length) await chrome.storage.sync.set(settingsToMove);
				await chrome.storage.local.remove(keys);
			}
			await chrome.storage.local.set({ [migrationKey]: true });
		});
		mark('settings migration complete');
	}

	// 2. Check localStorage (for non-extension environment)
	localStorageAvailable = canUseLocalStorage();

	mark('ready');
}

/**
 * Get data from storage
 * Uses the destination selected by getStorageRoute.
 */
// 2026-09-15: Attachment viewers can request { as: 'blob' }; existing callers keep their behavior.
async function getStorageData(key, options = {}) {
	const value = await readStorageData(key, options);
	return value;
}

async function readStorageData(key, options = {}) {
	await initStorage();
	if (shouldUseFileStorage(key)) await globalThis.vscodeFileSystemReady;

	const prepareStoredValue = async (value) => {
		let parsedValue = value;
		if (typeof value === 'string' && (shouldSerializeAsJson(key) || value.trimStart().startsWith('{'))) {
			try {
				parsedValue = JSON.parse(value);
			} catch (e) {
				return value;
			}
		}
		if ((parsedValue?.__storageType === 'file' || parsedValue?.__storageType === 'blob') &&
			typeof parsedValue.base64 === 'string' && typeof parsedValue.mimeType === 'string') {
			const bytes = Uint8Array.from(atob(parsedValue.base64), character => character.charCodeAt(0));
			if (parsedValue.__storageType === 'file') {
				const file = new File([bytes], parsedValue.name, {
					type: parsedValue.mimeType, lastModified: parsedValue.lastModified
				});
				return options.as === 'text' ? await file.text() : file;
			}
			const blob = new Blob([bytes], { type: parsedValue.mimeType });
			return options.as === 'text' ? await blob.text() : blob;
		}
		if (options.as === 'text' || options.as === 'blob') {
			if (value instanceof Blob) return options.as === 'text' ? await value.text() : value;
			return value === null || typeof value === 'string' ? value : JSON.stringify(value);
		}
		if (shouldSerializeAsJson(key)) return parsedValue;
		return value;
	};

	const storageRoute = getStorageRoute(key);
	if (globalThis.vscodeFileSystemReady && shouldUseFileStorage(key)) {
		// if (options.strict) console.log(`[VSCode Filesystem] read | activeDirectory=${globalThis.persistentDirectoryHandle?._path || 'none'} | path=${key} | storage=${storageRoute}`);
		if (!globalThis.persistentDirectoryHandle) throw new Error(`VS Code project filesystem is unavailable while reading: ${key}`);
	}
	const expectedTarget = options.expectedStorageTarget;
	if (expectedTarget && (storageRoute !== expectedTarget.route ||
		(storageRoute === 'filesystem' && globalThis.persistentDirectoryHandle !== expectedTarget.handle) ||
		(storageRoute === 'settings' && globalThis.applicationSettingsBridge !== expectedTarget.bridge))) {
		throw new Error('The storage destination changed. Reopen the original workspace.');
	}
	if (storageRoute === 'settings') {
		return prepareStoredValue(await requestStorageSetting('get', key));
	}
	if (storageRoute === 'filesystem') {
		if (isImageStorageKey(key) && !options.as) return await readRealImageFromFS(key);
		return prepareStoredValue(await readRealFS(key, options));
	}
	if (storageRoute === 'chrome') {
		if (!isExtensionContextValid()) throw new Error('Chrome storage is unavailable.');
		return prepareStoredValue(await getFromChromeStorageArea(getChromeStorageAreaName(key), key));
	}
	const storage = getSafeLocalStorage();
	if (!storage) throw new Error('Local storage is unavailable.');
	return prepareStoredValue(storage.getItem(key));
}

/**
 * Set data to storage
 * - Write to one primary backend per key/environment
 */
async function setStorageData(key, value, options = {}) {
	await initStorage();
	if (shouldUseFileStorage(key)) await globalThis.vscodeFileSystemReady;
	const storageRoute = getStorageRoute(key);
	const expectedTarget = options.expectedStorageTarget;
	if (expectedTarget && (storageRoute !== expectedTarget.route ||
		(storageRoute === 'filesystem' && globalThis.persistentDirectoryHandle !== expectedTarget.handle) ||
		(storageRoute === 'settings' && globalThis.applicationSettingsBridge !== expectedTarget.bridge))) {
		throw new Error('The storage destination changed. Create a new Apply preview.');
	}
	if (storageRoute === 'settings') {
		await requestStorageSetting('set', key, String(value));
		return;
	}
	if (storageRoute === 'filesystem') {
		const fileValue = shouldSerializeAsJson(key) && typeof value !== 'string' && !(value instanceof Blob)
			? JSON.stringify(value, null, 2) : value;
		const saved = isImageStorageKey(key) && typeof value === 'string' && value.startsWith('data:image/')
			? await writeRealImageToFS(key, value)
			: await writeRealFS(key, fileValue);
		if (!saved) throw new Error(`File could not be saved: ${key}`);
		return;
	}

	if (typeof key !== 'string' || !key.trim() || /[<>:"|?*\x00-\x1F]/.test(key)) {
		throw new Error(`Invalid storage file path: ${String(key)}`);
	}

	let storedValue = value;
	if (value instanceof Blob) {
		const dataUrl = await new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(reader.result);
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(value);
		});
		storedValue = {
			__storageType: value instanceof File ? 'file' : 'blob',
			mimeType: value.type,
			base64: dataUrl.slice(dataUrl.indexOf(',') + 1)
		};
		if (value instanceof File) {
			storedValue.name = value.name;
			storedValue.lastModified = value.lastModified;
		}
	} else if (shouldSerializeAsJson(key) && typeof value !== 'string') {
		storedValue = JSON.stringify(value);
	}
	if (storageRoute === 'chrome') {
		if (!isExtensionContextValid()) throw new Error('Chrome storage is unavailable.');
		const existingValue = await getFromChromeStorageArea(getChromeStorageAreaName(key), key);
		if (storageValuesAreEqual(existingValue, storedValue)) return;
	}
	const storage = storageRoute === 'chrome' ? null : getSafeLocalStorage();
	if (storageRoute !== 'chrome' && !storage) throw new Error('Local storage is unavailable.');
	const serializedValue = typeof storedValue === 'object' && storedValue !== null
		? JSON.stringify(storedValue) : storedValue;
	try {
		if (storageRoute === 'chrome') await setToChromeStorageArea(getChromeStorageAreaName(key), key, storedValue);
		else storage.setItem(key, serializedValue);
	} catch (error) {
		const quotaExceeded = error.name === 'QuotaExceededError' ||
			(storageRoute === 'chrome' && /QUOTA_BYTES|quota.*exceed/i.test(error.message));
		if (options.preserveFiles || !quotaExceeded || !shouldUseFileStorage(key) ||
			globalThis.persistentDirectoryHandle || typeof clearBrowserStorageFiles !== 'function') throw error;
		await clearBrowserStorageFiles();
		try {
			if (storageRoute === 'chrome') await setToChromeStorageArea(getChromeStorageAreaName(key), key, storedValue);
			else storage.setItem(key, serializedValue);
		} catch (retryError) {
			if (retryError.name === 'QuotaExceededError' ||
				(storageRoute === 'chrome' && /QUOTA_BYTES|quota.*exceed/i.test(retryError.message))) {
				throw new Error('User space was cleared, but this file still exceeds the available browser storage. Try a smaller file.');
			}
			throw retryError;
		}
	}
}

/**
 * Read text/HTML file from Filesystem Access API
 * @param {string} file - The file path (e.g., "chat_container_content_123.html")
 * @param {{as?: string}} options - Use 'blob' to return the file without text conversion.
 * @returns {Promise<string|File|null>} - File content, the original file, or null.
 */
async function readRealFS(file, options = {}) {
	if (!window.persistentDirectoryHandle) {
		if (options.strict || options.throwIfMissing) throw new Error(`Filesystem access is unavailable for "${file}".`);
		console.warn(`[Storage Adapter] Filesystem Access API not available for "${file}"`);
		return null;
	}

	try {
		// Normalize path (remove leading slash)
		let fsPath = file;
		if (fsPath.startsWith('/')) {
			fsPath = fsPath.substring(1);
		}

		// Normalize slashes and split into parts
		fsPath = fsPath.replace(/\\/g, '/');
		const parts = fsPath.split('/');
		const fileName = parts.pop();

		// Navigate to directory
		let dirHandle = window.persistentDirectoryHandle;
		for (const part of parts) {
			if (!part) continue;
			dirHandle = await dirHandle.getDirectoryHandle(part, { create: false });
		}

		// Get file
		const fileHandle = await dirHandle.getFileHandle(fileName, { create: false });
		const fileData = await fileHandle.getFile();

		// Read as text
		// 2026-09-15: Preserve attachment bytes instead of converting them to text or Base64.
		if (options.as === 'blob') return fileData;
		const content = await fileData.text();
		return content;

	} catch (error) {
		// Required tool inputs must preserve the original filesystem error.
		if (globalThis.vscodeFileSystemReady && options.strict) {
			console.error(`[VSCode Filesystem] read failed | activeDirectory=${window.persistentDirectoryHandle?._path || 'none'} | path=${file} | error=${error.message || String(error)}`);
		}
		if (options.throwIfMissing) throw error;
		if (options.strict && error.name !== 'NotFoundError' && !/does not exist|could not be found|ENOENT|NoSuchFileException|no such file or directory/i.test(error.message)) throw error;
		if (!error.message.includes('does not exist')) {
			console.error(`[Storage Adapter] Failed to read file from filesystem: ${error?.stack || error?.message || String(error)}`);
		}
		return null;
	}
}

/**
 * Write text/HTML file to Filesystem Access API
 * @param {string} file - The file path (e.g., "chat_container_content_123.html")
 * @param {string} content - File content as string
 * @returns {Promise<boolean>} - True if written successfully, false otherwise
 */
async function writeRealFS(file, content) {
	if (!window.persistentDirectoryHandle) {
		console.warn(`[Storage Adapter] Filesystem Access API not available for "${file}"`);
		return false;
	}

	try {
		// Normalize path (remove leading slash)
		let fsPath = file;
		if (fsPath.startsWith('/')) {
			fsPath = fsPath.substring(1);
		}

		// Normalize slashes and split into parts
		fsPath = fsPath.replace(/\\/g, '/');
		const parts = fsPath.split('/');
		const fileName = parts.pop();

		// Navigate/create directory structure
		let dirHandle = window.persistentDirectoryHandle;
		for (const part of parts) {
			if (!part) continue;
			try {
				dirHandle = await dirHandle.getDirectoryHandle(part, { create: true });
			} catch (e) {
				console.error(`[Storage Adapter] Failed to create directory path: ${e?.stack || e?.message || String(e)}`);
				throw e;
			}
		}

		// Write file (overwrite if exists for HTML/text content)
		const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
		const writable = await fileHandle.createWritable();
		await writable.write(content);
		await writable.close();

		return true;

	} catch (error) {
		console.error(`[Storage Adapter] Failed to write text file: ${error?.stack || error?.message || String(error)}`);
		throw error;
	}
}

/**
 * Write image to Filesystem Access API from full base64 data URL
 * @param {string} file - The file path to image (e.g., "images/photo.webp")
 * @param {string} dataUrl - Full data URL (data:image/webp;base64,...)
 * @returns {Promise<boolean>} - True if written successfully, false otherwise
 */
async function writeRealImageToFS(file, dataUrl) {
	if (!window.persistentDirectoryHandle) {
		console.warn(`[Storage Adapter] Filesystem Access API not available for "${file}"`);
		return false;
	}

	try {
		// Normalize path (remove leading slash)
		let fsPath = file;
		if (fsPath.startsWith('/')) {
			fsPath = fsPath.substring(1);
		}

		// Normalize slashes and split into parts
		fsPath = fsPath.replace(/\\/g, '/');
		const parts = fsPath.split('/');
		const fileName = parts.pop();

		// Navigate/create directory structure
		let dirHandle = window.persistentDirectoryHandle;
		for (const part of parts) {
			if (!part) continue;
			try {
				dirHandle = await dirHandle.getDirectoryHandle(part, { create: true });
			} catch (e) {
				console.error(`[Storage Adapter] Failed to create image directory path: ${e?.stack || e?.message || String(e)}`);
				throw e;
			}
		}

		// Check if file already exists
		let fileExists = false;
		try {
			await dirHandle.getFileHandle(fileName, { create: false });
			fileExists = true;
		} catch (e) {
			if (e.name !== 'NotFoundError' && !/does not exist|could not be found|ENOENT|NoSuchFileException|no such file or directory/i.test(e.message)) throw e;
		}

		// Only write if file doesn't exist (to prevent overwriting)
		if (fileExists) {
			return true;
		}

		// Extract base64 data from data URL
		const base64Data = dataUrl.split(',')[1];
		if (!base64Data) {
			throw new Error(`Invalid data URL format for "${file}"`);
		}

		// Convert base64 to blob
		const binaryString = atob(base64Data);
		const bytes = new Uint8Array(binaryString.length);
		for (let i = 0; i < binaryString.length; i++) {
			bytes[i] = binaryString.charCodeAt(i);
		}

		// Extract mime type from data URL
		const mimeMatch = dataUrl.match(/^data:([^;]+);/);
		const mimeType = mimeMatch ? mimeMatch[1] : 'image/webp';
		const imageBlob = new Blob([bytes], { type: mimeType });

		// Write file
		const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
		const writable = await fileHandle.createWritable();
		await writable.write(imageBlob);
		await writable.close();
		return true;

	} catch (error) {
		console.error(`[Storage Adapter] Failed to write image file: ${error?.stack || error?.message || String(error)}`);
		throw error;
	}
}

/**
 * Read image from Filesystem Access API and return as full base64 data URL
 * @param {string} file - The file path to image (e.g., "images/photo.webp")
 * @returns {Promise<string|null>} - Full data URL (data:image/webp;base64,...) or null
 */
async function readRealImageFromFS(file) {
	if (!window.persistentDirectoryHandle) {
		console.warn(`[Storage Adapter] Filesystem Access API not available for "${file}"`);
		return null;
	}

	try {
		// Normalize path (remove leading slash)
		let fsPath = file;
		if (fsPath.startsWith('/')) {
			fsPath = fsPath.substring(1);
		}

		// Normalize slashes and split into parts
		fsPath = fsPath.replace(/\\/g, '/');
		const parts = fsPath.split('/');
		const fileName = parts.pop();

		// Navigate to directory
		let dirHandle = window.persistentDirectoryHandle;
		for (const part of parts) {
			if (!part) continue;
			dirHandle = await dirHandle.getDirectoryHandle(part, { create: false });
		}

		// Get file
		const fileHandle = await dirHandle.getFileHandle(fileName, { create: false });
		const fileObj = await fileHandle.getFile();

		// Detect mime type
		let mimeType = fileObj.type || 'image/webp';
		if (!mimeType.startsWith('image/')) {
			// Fallback based on extension
			if (fileName.endsWith('.webp')) mimeType = 'image/webp';
			else if (fileName.endsWith('.jpg') || fileName.endsWith('.jpeg')) mimeType = 'image/jpeg';
			else if (fileName.endsWith('.png')) mimeType = 'image/png';
			else if (fileName.endsWith('.gif')) mimeType = 'image/gif';
			else mimeType = 'image/webp';
		}

		// Convert to base64
		return new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => {
				// reader.result is already a full data URL (data:image/...;base64,...)
				resolve(reader.result);
			};
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(fileObj);
		});

	} catch (error) {
		// File not found is normal, just return null silently
		if (!error.message.includes('does not exist')) {
			console.error(`[Storage Adapter] Failed to read file as data URL: ${error?.stack || error?.message || String(error)}`);
		}
		return null;
	}
}

/**
 * Remove file from Filesystem Access API
 * @param {string} file - The file path (e.g., "images/photo.webp")
 * @returns {Promise<boolean>} - True if removed successfully, false otherwise
 */
async function removeFromFS(file) {
	if (!window.persistentDirectoryHandle) {
		console.warn(`[Storage Adapter] Filesystem Access API not available for "${file}"`);
		return false;
	}

	try {
		// Normalize path (remove leading slash)
		let fsPath = file;
		if (fsPath.startsWith('/')) {
			fsPath = fsPath.substring(1);
		}

		// Normalize slashes and split into parts
		fsPath = fsPath.replace(/\\/g, '/');
		const parts = fsPath.split('/');
		const fileName = parts.pop();

		// Navigate to directory
		let dirHandle = window.persistentDirectoryHandle;
		for (const part of parts) {
			if (!part) continue;
			dirHandle = await dirHandle.getDirectoryHandle(part, { create: false });
		}

		// Remove file
		await dirHandle.removeEntry(fileName);
		return true;

	} catch (error) {
		const errorMessage = String(error?.message || error || '');
		const entryIsMissing = error?.name === 'NotFoundError'
			|| /could not be found|does not exist|ENOENT|no such file or directory/i.test(errorMessage);
		if (!entryIsMissing) {
			throw error;
		}
		return false;
	}
}

/**
 * Remove data from storage
 * Uses the same destination as reads and writes.
 */
async function removeStorageData(key, options = {}) {
	await initStorage();
	if (shouldUseFileStorage(key)) await globalThis.vscodeFileSystemReady;
	const storageRoute = getStorageRoute(key);
	const expectedTarget = options.expectedStorageTarget;
	if (expectedTarget && (storageRoute !== expectedTarget.route ||
		(storageRoute === 'filesystem' && globalThis.persistentDirectoryHandle !== expectedTarget.handle) ||
		(storageRoute === 'settings' && globalThis.applicationSettingsBridge !== expectedTarget.bridge))) {
		throw new Error('The storage destination changed. Reopen the original workspace.');
	}
	if (storageRoute === 'settings') {
		await requestStorageSetting('delete', key);
		return;
	}
	if (storageRoute === 'filesystem') {
		const removed = await removeFromFS(key);
		if (!removed && options.throwIfMissing) throw new Error(`File could not be deleted: ${key}`);
		return;
	}
	if (storageRoute === 'chrome') {
		if (!isExtensionContextValid()) throw new Error('Chrome storage is unavailable.');
		await removeFromChromeStorageArea(getChromeStorageAreaName(key), key);
		return;
	}
	const storage = getSafeLocalStorage();
	if (!storage) throw new Error('Local storage is unavailable.');
	storage.removeItem(key);
}

async function listInternalStorageKeys() {
	await initStorage();
	let keys;
	if (isChromeExtension()) {
		if (!isExtensionContextValid()) throw new Error('Chrome storage is unavailable.');
		const [localKeys, syncKeys] = await Promise.all(globalThis.isOffscreenDocument
			? [requestOffscreenStorage('keys', 'local'), requestOffscreenStorage('keys', 'sync')]
			: [chrome.storage.local.getKeys(), chrome.storage.sync.getKeys()]);
		keys = [...new Set([...localKeys, ...syncKeys])];
	} else {
		const storage = getSafeLocalStorage();
		if (!storage) throw new Error('Local storage is unavailable.');
		keys = Object.keys(storage);
	}
	return keys.filter(key => /^\.(skia|tmp)\//.test(key));
}

// ==================== Helper Functions ====================

function getChromeStorageArea(areaName) {
	if (!isChromeExtension()) {
		return null;
	}

	if (areaName === 'sync') {
		return chrome.storage.sync || null;
	}

	return chrome.storage.local || null;
}

function getFromChromeStorageArea(areaName, key) {
	if (globalThis.isOffscreenDocument) return requestOffscreenStorage('get', areaName, key);
	return new Promise((resolve, reject) => {
		const storageArea = getChromeStorageArea(areaName);
		if (!storageArea) {
			reject(new Error(`Chrome storage.${areaName} is unavailable.`));
			return;
		}

		storageArea.get([key], (result) => {
			if (chrome.runtime.lastError) {
				reject(new Error(chrome.runtime.lastError.message || 'Chrome storage read failed.'));
			} else {
				resolve(result[key] !== undefined ? result[key] : null);
			}
		});
	});
}

function setToChromeStorageArea(areaName, key, value) {
	if (globalThis.isOffscreenDocument) return requestOffscreenStorage('set', areaName, key, value);
	return new Promise((resolve, reject) => {
		const storageArea = getChromeStorageArea(areaName);
		if (!storageArea) {
			reject(new Error(`Chrome storage.${areaName} is unavailable.`));
			return;
		}

		storageArea.set({ [key]: value }, () => {
			if (chrome.runtime.lastError) {
				reject(new Error(chrome.runtime.lastError.message || 'Chrome storage write failed.'));
			} else {
				resolve();
			}
		});
	});
}

function removeFromChromeStorageArea(areaName, key) {
	if (globalThis.isOffscreenDocument) return requestOffscreenStorage('remove', areaName, key);
	return new Promise((resolve, reject) => {
		const storageArea = getChromeStorageArea(areaName);
		if (!storageArea) {
			reject(new Error(`Chrome storage.${areaName} is unavailable.`));
			return;
		}

		storageArea.remove([key], () => {
			if (chrome.runtime.lastError) {
				reject(new Error(chrome.runtime.lastError.message || 'Chrome storage remove failed.'));
				return;
			}
			resolve();
		});
	});
}

/**
 * Get current storage availability info
 */
function getStorageInfo() {
	return {
		localStorage: localStorageAvailable,
		chromeStorage: chromeStorageAvailable,
		chromeStorageSync: chromeStorageSyncAvailable,
		isChromeExtension: isChromeExtension()
	};
}

