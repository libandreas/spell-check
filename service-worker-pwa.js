const entry = new URL(self.registration.scope);
const cacheName = 'pwa:' + encodeURIComponent(entry.pathname) + ':files';

// Keep the offline decision for this document if the browser suspends the worker.
function clientKey(id) {
	const url = new URL(entry);
	url.searchParams.set('_offlineClient', id);
	return url.href;
}

function remember(event, key, response) {
	const copy = response.clone();
	const url = new URL(key);
	const version = url.searchParams.get('v');
	if (version === null || !/^\d+$/.test(version)) {
		event.waitUntil(caches.open(cacheName).then(cache => cache.put(key, copy)).catch(error => {
			console.warn(`[PWA cache] ${key}: ${error.message}`);
		}));
		return;
	}
	url.searchParams.delete('v');
	const identity = url.href;
	event.waitUntil(caches.open(cacheName).then(async cache => {
		const candidates = await cache.keys(key, { ignoreSearch: true, ignoreVary: true });
		const obsolete = [];
		for (const candidate of candidates) {
			if (candidate.url === key) continue;
			const other = new URL(candidate.url);
			const otherVersion = other.searchParams.get('v');
			other.searchParams.delete('v');
			if (other.href !== identity) continue;
			if (otherVersion !== null && !/^\d+$/.test(otherVersion)) continue;
			if (otherVersion !== null && Number(otherVersion) > Number(version)) return;
			obsolete.push(candidate);
		}
		await cache.put(key, copy);
		for (const candidate of obsolete) await cache.delete(candidate, { ignoreVary: true });
	}).catch(error => {
		console.warn(`[PWA cache] ${key}: ${error.message}`);
	}));
}

async function isHostingChallenge(response) {
	if (!response.headers.get('content-type')?.includes('text/html')) return false;
	const html = await response.clone().text();
	return html.includes('src="/aes.js"') && html.includes('document.cookie="__test=');
}

async function loadDocument(event) {
	let response;
	let failure;
	try {
		response = await fetch(event.request, { cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(30000) });
		if (response.status < 400) {
			if (response.redirected) return Response.redirect(response.url);
			if (response.status === 200 && !await isHostingChallenge(response)) remember(event, entry.href, response);
			return response;
		}
	} catch (error) {
		failure = error;
	}
	const cache = await caches.open(cacheName);
	const saved = await cache.match(entry.href, { ignoreVary: true });
	if (!saved || await isHostingChallenge(saved)) {
		if (failure) throw failure;
		if (response.redirected) return Response.redirect(response.url);
		return response;
	}
	const id = event.resultingClientId;
	if (id) {
		await cache.put(clientKey(id), new Response('offline'));
	}
	return saved;
}

async function isOffline(id) {
	if (!id) return false;
	return Boolean(await caches.match(clientKey(id), { cacheName }));
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', event => {
	const request = event.request;
	const url = new URL(request.url);
	if (url.origin !== entry.origin || request.method !== 'GET') return;
	if (request.mode === 'navigate') {
		if (url.pathname === entry.pathname) {
			const previous = event.replacesClientId;
			if (previous) {
				event.waitUntil(caches.open(cacheName).then(cache => cache.delete(clientKey(previous))));
			}
			event.respondWith(loadDocument(event));
		}
		return;
	}
	const filename = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
	const dot = filename.lastIndexOf('.');
	if (dot <= 0 || dot === filename.length - 1 || filename.toLowerCase().endsWith('.php')) return;
	if (request.headers.has('range')) return;
	event.respondWith((async () => {
		if (await isOffline(event.clientId)) {
			return await caches.match(request, { cacheName, ignoreVary: true }) || Response.error();
		}
		const response = await fetch(request);
		if (response.status === 200 && response.type === 'basic') {
			remember(event, request.url, response);
		}
		return response;
	})());
});

self.addEventListener('message', event => {
	if (event.data?.type !== 'PWA_SCRIPT_CHECK' || !event.source?.id) return;
	event.waitUntil(isOffline(event.source.id).then(offline => event.source.postMessage({
		type: 'PWA_SCRIPT_REPORT',
		report: offline ? 'Offline document | saved files' : 'Online document | browser handles downloads'
	})));
});
