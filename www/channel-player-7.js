'use strict';

const channelPlayer = document.getElementById('channel-audio-player');
let channelPaused = false;
const channelMime = 'audio/webm;codecs=opus';
const supportsMedia = window.MediaRecorder?.isTypeSupported(channelMime) && window.MediaSource?.isTypeSupported(channelMime);
let stopAudioControls = null;
function syncComputerAudioControls() {
	if (!computerAudioPlayer) return;
	computerAudioPlayer.muted = channelPlayer.paused || channelPlayer.muted;
	computerAudioPlayer.volume = channelPlayer.volume;
}
function updateAudioControlsTitle(title) {
	if ('mediaSession' in navigator && navigator.mediaSession.metadata) {
		navigator.mediaSession.metadata = new MediaMetadata({ title, artist: 'Speak Leaf' });
	}
}
channelPlayer.addEventListener('volumechange', syncComputerAudioControls);

function startAudioControls(title = 'Connected to computer') {
	const listeners = new AbortController();
	const options = { signal: listeners.signal };
	channelPaused = false;
	channelPlayer.hidden = false;
	const voiceOutput = new AudioContext();
	const recorderInput = voiceOutput.createMediaStreamDestination();
	const media = new MediaSource();
	const url = URL.createObjectURL(media);
	const silence = voiceOutput.createConstantSource();
	silence.offset.value = 0;
	silence.connect(recorderInput);
	silence.start();
	const quietBeepTimer = setInterval(() => {
		if (channelPlayer.paused || voiceOutput.state !== 'running') return;
		const start = voiceOutput.currentTime;
		const tone = voiceOutput.createOscillator();
		const level = voiceOutput.createGain();
		tone.frequency.value = 660;
		level.gain.setValueAtTime(0, start);
		level.gain.linearRampToValueAtTime(0.00001, start + 0.005);
		level.gain.linearRampToValueAtTime(0, start + 0.04);
		tone.connect(level);
		level.connect(recorderInput);
		tone.onended = () => {
			tone.disconnect();
			level.disconnect();
		};
		tone.start(start);
		tone.stop(start + 0.04);
	}, 25000);
	let recorder;
	let failed = false;
	function restoreDirectAudio(error) {
		if (failed) return;
		failed = true;
		console.warn(`[Channel audio] MediaSource fallback: ${error?.message || error?.type || error}`);
		const resume = !channelPaused;
		channelPlayer.removeEventListener('error', restoreDirectAudio);
		if (recorder && recorder.state !== 'inactive') recorder.stop();
		silence.stop();
		clearInterval(quietBeepTimer);
		silence.disconnect();
		channelPlayer.removeAttribute('src');
		channelPlayer.srcObject = recorderInput.stream;
		URL.revokeObjectURL(url);
		if (resume) channelPlayer.play().catch(() => {});
	}
	channelPlayer.addEventListener('error', restoreDirectAudio, options);
	media.addEventListener('sourceopen', () => {
		try {
			const buffer = media.addSourceBuffer(channelMime);
			buffer.mode = 'segments';
			const pending = [];
			let reading = false;
			async function appendNext() {
				if (failed || reading || buffer.updating || !pending.length) return;
				reading = true;
				try {
					if (buffer.buffered.length) {
						const end = buffer.buffered.end(buffer.buffered.length - 1);
						const retainFrom = (channelPlayer.paused ? end : Math.min(end, channelPlayer.currentTime)) - 10;
						if (retainFrom - buffer.buffered.start(0) > 20) {
							buffer.remove(0, retainFrom);
							return;
						}
					}
					const bytes = await pending.shift().arrayBuffer();
					if (!failed) buffer.appendBuffer(bytes);
				} catch (error) {
					restoreDirectAudio(error);
				} finally {
					reading = false;
				}
			}
			buffer.addEventListener('updateend', appendNext);
			buffer.addEventListener('error', restoreDirectAudio);
			recorder = new MediaRecorder(recorderInput.stream, { mimeType: channelMime });
			let remainder = new Uint8Array();
			let clusterParts = [];
			let clusterStarted;
			// Chrome MediaRecorder writes one Opus track with millisecond WebM timestamps.
			let opusTimeMs = 0;
			let clusterTimeMs = 0;
			let originalClusterMs = 0;
			let nextClockReport = 5000;
			let clusterTimer;
			let splitCluster = false;
			let input = Promise.resolve();
			function flushCluster() {
				clearTimeout(clusterTimer);
				if (!clusterParts.length || failed) return;
				pending.push(new Blob(clusterParts));
				clusterParts = [];
				appendNext();
			}
			function groupWebM(bytes) {
				const chunk = new Uint8Array(remainder.length + bytes.byteLength);
				chunk.set(remainder);
				chunk.set(new Uint8Array(bytes), remainder.length);
				let offset = 0;
				while (offset < chunk.length) {
					const idWidth = Math.clz32(chunk[offset]) - 23;
					if (idWidth > 4) throw new Error('Invalid WebM element ID');
					const sizeOffset = offset + idWidth;
					if (sizeOffset >= chunk.length) break;
					const width = Math.clz32(chunk[sizeOffset]) - 23;
					if (width > 8) throw new Error('Invalid WebM element size');
					const headerEnd = sizeOffset + width;
					if (headerEnd > chunk.length) break;
					let id = 0;
					for (let i = offset; i < sizeOffset; i++) id = id * 256 + chunk[i];
					let size = chunk[sizeOffset] & (255 >> width);
					for (let i = sizeOffset + 1; i < headerEnd; i++) size = size * 256 + chunk[i];
					const cluster = id === 0x1f43b675;
					const container = cluster || id === 0x18538067;
					const end = container ? headerEnd : headerEnd + size;
					if (end > chunk.length) break;
					if (cluster) {
						flushCluster();
						const now = performance.now();
						clusterStarted = now;
						splitCluster = false;
						clusterTimer = setTimeout(() => {
							splitCluster = true;
							flushCluster();
						}, 500);
					}
					if (id === 0xe7) {
						originalClusterMs = 0;
						for (let i = headerEnd; i < end; i++) originalClusterMs = originalClusterMs * 256 + chunk[i];
						clusterTimeMs = Math.min(Math.round(opusTimeMs), 256 ** size - 1);
						let value = clusterTimeMs;
						for (let i = end - 1; i >= headerEnd; i--) {
							chunk[i] = value % 256;
							value = Math.floor(value / 256);
						}
					}
					if (id === 0xa3 && size >= 5) {
						if (chunk[headerEnd] !== 0x81 || (chunk[headerEnd + 3] & 6)) throw new Error('Unsupported Opus block layout');
						const view = new DataView(chunk.buffer);
						const originalMs = originalClusterMs + view.getInt16(headerEnd + 1);
						const relativeMs = Math.round(opusTimeMs) - clusterTimeMs;
						if (relativeMs > 32767) throw new Error('Opus timestamp exceeds WebM block range');
						view.setInt16(headerEnd + 1, relativeMs);
						const toc = chunk[headerEnd + 4];
						const config = toc >> 3;
						const frameMs = config >= 16 ? 2.5 * (2 ** (config & 3)) :
							config >= 12 ? 10 * (2 ** (config & 1)) : [10, 20, 40, 60][config & 3];
						const code = toc & 3;
						const frames = code === 3 ? chunk[headerEnd + 5] & 63 : code === 0 ? 1 : 2;
						if (!frames || frames * frameMs > 120) throw new Error('Invalid Opus packet duration');
						if (opusTimeMs >= nextClockReport) {
							console.log(`[Opus clock] webm=${originalMs}ms | audio=${opusTimeMs}ms | difference=${(originalMs - opusTimeMs).toFixed(1)}ms`);
							nextClockReport = opusTimeMs + 5000;
						}
						opusTimeMs += frames * frameMs;
					}
					clusterParts.push(chunk.subarray(offset, end));
					offset = end;
				}
				remainder = chunk.slice(offset);
				if (splitCluster || clusterStarted === undefined) flushCluster();
			}
			recorder.ondataavailable = ({ data }) => {
				if (failed || !data.size) return;
				if (pending.length >= 80) return restoreDirectAudio('Audio buffer backlog');
				input = input.then(async () => {
					if (!failed) groupWebM(await data.arrayBuffer());
				}).catch(restoreDirectAudio);
			};
			recorder.onerror = event => restoreDirectAudio(event.error);
			recorder.start(100);
		} catch (error) {
			restoreDirectAudio(error);
		}
	}, { once: true, ...options });
	channelPlayer.loop = false;
	channelPlayer.preload = 'auto';
	channelPlayer.src = url;
	channelPlayer.addEventListener('pause', () => {
		channelPaused = true;
		syncComputerAudioControls();
	}, options);
	channelPlayer.addEventListener('play', () => {
		channelPaused = false;
		syncComputerAudioControls();
		if (!channelPlayer.srcObject && channelPlayer.buffered.length) {
			const end = channelPlayer.buffered.end(channelPlayer.buffered.length - 1);
			if (end - channelPlayer.currentTime > 1) channelPlayer.currentTime = end - 0.4;
		}
		if (voiceOutput.state === 'suspended') voiceOutput.resume().catch(error => trigger_warning(error.message));
	}, options);

	function startChannelAudio() {
		channelPaused = false;
		return Promise.all([voiceOutput.resume(), channelPlayer.play()]);
	}

	function unlockChannelAudio() {
		if (!channelPaused && (channelPlayer.paused || voiceOutput.state !== 'running')) {
			startChannelAudio().catch(() => {});
		}
	}
	document.addEventListener('click', event => {
		if (event.target !== channelPlayer) unlockChannelAudio();
	}, options);
	unlockChannelAudio();

	if ('mediaSession' in navigator) {
		const session = navigator.mediaSession;
		session.metadata = new MediaMetadata({ title, artist: 'Speak Leaf' });
		session.setActionHandler('play', () => startChannelAudio().catch(error => trigger_warning(error.message)));
		session.setActionHandler('pause', () => channelPlayer.pause());
		channelPlayer.addEventListener('playing', () => { session.playbackState = 'playing'; }, options);
		channelPlayer.addEventListener('pause', () => { session.playbackState = 'paused'; }, options);
	}
	stopAudioControls = () => {
		stopAudioControls = null;
		failed = true;
		listeners.abort();
		clearInterval(quietBeepTimer);
		if (recorder && recorder.state !== 'inactive') recorder.stop();
		channelPlayer.pause();
		channelPlayer.hidden = true;
		channelPlayer.removeAttribute('src');
		channelPlayer.srcObject = null;
		channelPlayer.load();
		URL.revokeObjectURL(url);
		for (const track of recorderInput.stream.getTracks()) track.stop();
		voiceOutput.close();
		if ('mediaSession' in navigator) {
			navigator.mediaSession.setActionHandler('play', null);
			navigator.mediaSession.setActionHandler('pause', null);
			navigator.mediaSession.metadata = null;
			navigator.mediaSession.playbackState = 'none';
		}
	};
}
