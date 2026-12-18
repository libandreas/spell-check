'use strict';

// Offscreen worker for the other languages: nspell with local Hunspell files.
// English and Greek use the Leipzig worker.
importScripts('nspell.min.js');

let nspellLanguage;
let nspellLoading;

async function loadNspell(language, trace) {
	const directory = nspellDictionaries[language];
	if (!directory) throw new Error(`Unsupported nspell language: ${language}`);
	const started = performance.now();
	const [affBytes, dicBytes] = await Promise.all(['aff', 'dic'].map(async extension => {
		const fileStarted = performance.now();
		trace(`loading ${directory}/index.${extension}`);
		const response = await fetch(`../dictionaries/${directory}/index.${extension}`);
		if (!response.ok) throw new Error(`Hunspell ${language} ${extension} request failed: ${response.status}`);
		const buffer = await response.arrayBuffer();
		trace(`file=${directory}/index.${extension} | status=${response.status} | bytes=${buffer.byteLength} | elapsedMs=${Math.round(performance.now() - fileStarted)}`);
		return buffer;
	}));
	// SET is ASCII even in legacy dictionaries. Decode both files using its encoding.
	const encoding = new TextDecoder('latin1').decode(affBytes).match(/^SET\s+(\S+)/m)?.[1];
	if (!encoding) throw new Error(`Hunspell ${language} dictionary has no SET encoding.`);
	const decoder = new TextDecoder(encoding, { fatal: true });
	const aff = decoder.decode(affBytes);
	const dic = decoder.decode(dicBytes).replace(/\t[^\r\n]*/g, '');
	if (/^AF\s/m.test(aff)) throw new Error(`Hunspell ${language} uses flag aliases unsupported by nspell.`);
	const checker = new NSpell(aff, dic);
	console.log(`[Ceres][NSpell] ready | language=${language} | dictionary=${directory} | encoding=${encoding} | loadMs=${Math.round(performance.now() - started)}`);
	return checker;
}

self.onmessage = async ({ data }) => {
	const trace = text => self.postMessage({
		type: 'CERES_SPELL_CHECK_LOG', requestId: data.requestId, level: 'timing', text: `nspell | language=${data.language} | ${text}`
	});
	const received = performance.now();
	trace(`initializationStarted=${Boolean(nspellLoading)}`);
	try {
		if (nspellLanguage && nspellLanguage !== data.language) throw new Error('Each nspell worker serves one language.');
		if (!nspellLoading) {
			nspellLanguage = data.language;
			nspellLoading = loadNspell(data.language, trace);
			nspellLoading.catch(() => { nspellLoading = null; });
		}
		const checker = await nspellLoading;
		trace(`model ready | waitMs=${Math.round(performance.now() - received)}`);
		const started = performance.now();
		const replacements = new Map();
		const segments = data.segments.map(text => correctNspellSegment(text, data.language, checker, replacements, data.detectOnly === true, data.uppercase));
		console.log(`[Ceres][NSpell] complete | language=${data.language} | request=${data.requestId} | corrections=${segments.reduce((sum, segment) => sum + segment.corrections.length, 0)} | elapsedMs=${Math.round(performance.now() - started)}`);
		trace(`correction complete | elapsedMs=${Math.round(performance.now() - started)}`);
		self.postMessage({ requestId: data.requestId, success: true, segments });
	} catch (error) {
		console.error(`[Ceres][NSpell] failed | language=${data.language} | request=${data.requestId} | message=${error.message}`);
		self.postMessage({ requestId: data.requestId, success: false, error: error.message });
	}
};

// Import the spelling rules after this worker has registered its message handler.
importScripts('leipzig-machine.js');
