document.addEventListener('DOMContentLoaded', () => {
	const form = document.getElementById('chat-form');
	const input = document.getElementById('user-input');
	let sending = false;

	input.addEventListener('keydown', event => {
		if (event.key !== 'Enter' || event.isComposing) return;
		event.preventDefault();
		form.requestSubmit();
	});

	form.addEventListener('submit', async event => {
		event.preventDefault();
		const text = input.innerText.trim();
		if (sending || !text) return;
		sending = true;
		update_chat_loading(true);
		try {
			if (await sendDictation(text) && input.innerText.trim() === text) {
				input.replaceChildren();
				input.dispatchEvent(new Event('input'));
			}
		} catch (error) {
			trigger_error(error.message);
		} finally {
			sending = false;
			update_chat_loading(false);
		}
	});
});
