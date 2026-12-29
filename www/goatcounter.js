(() => {
	"use strict";

	const script = document.currentScript;
	const endpoint = script.dataset.goatcounter;
	const url = `${endpoint}?p=${encodeURIComponent(location.protocol + '//' + location.host + location.pathname)}&rnd=${Math.random().toString(36).slice(2, 7)}`;

	navigator.sendBeacon(url);
})();
