if (['https:', 'http:'].includes(location.protocol) && 'serviceWorker' in navigator) {
	const workerUrl = new URL('service-worker-pwa.js', document.currentScript.src);
	window.addEventListener('load', async () => {
		try {
			await navigator.serviceWorker.register(workerUrl, {
				scope: location.pathname,
				updateViaCache: 'none'
			});
		} catch (error) {
			console.warn(`[PWA] Registration failed: ${error.message}`);
		}
	});
}
