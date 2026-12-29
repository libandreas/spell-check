/////////////////////// GENERIC /////////////////////////

// Also listen for popstate events (back/forward buttons)
window.addEventListener("popstate", function () {
	if (getOpenPanels().some(isPanelOpen)) return;

	// Reload the page to get the correct content for the new URL
	window.location.reload();
});

