document.addEventListener('DOMContentLoaded', () => {
	const composer = document.getElementById('chat-input-container');
	const speechInput = document.getElementById('speech-user-input');
	const editButton = document.getElementById('speech-input-edit');
	const showButton = document.getElementById('speech-input-show');
	function setInputMode(mode) {
		document.documentElement.dataset.inputMode = mode;
		for (const child of composer.children) {
			if (child === speechInput) {
				child.inert = mode !== 'speech';
			} else if (child.id !== 'permission-action-bar' && !child.classList.contains('sidebar-feedback')) {
				child.inert = mode === 'speech';
			}
		}
	}

	const savedMode = localStorage.getItem('skia-input-mode');
	setInputMode(savedMode === 'text' || savedMode === 'speech' ? savedMode : document.documentElement.dataset.inputMode);
	for (const [button, mode] of [[editButton, 'text'], [showButton, 'speech']]) {
		button.addEventListener('click', event => {
			setInputMode(mode);
			if (event.isTrusted) localStorage.setItem('skia-input-mode', mode);
		});
	}
});
