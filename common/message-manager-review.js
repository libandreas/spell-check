async function checkUserReviewPrompt() {
	let shouldShowReviewPrompt;
	try {
		await initStorage();
		shouldShowReviewPrompt = await navigator.locks.request(MSG_MANAGER_USAGE_STORAGE_KEY, async () => {
			const record = parseMsgManagerTextRecord(await getStorageData(MSG_MANAGER_USAGE_STORAGE_KEY));
			const now = Date.now();
			const totalCount = Number(record.totalCount ?? 0) + 1;
			const shownCount = Number(record['reviewPrompt.shownCount'] ?? 0);
			if (!Number.isSafeInteger(totalCount) || totalCount < 1 ||
				!Number.isSafeInteger(shownCount) || shownCount < 0) throw new Error('The review record is invalid.');
			const thresholds = [
				MSG_MANAGER_REVIEW_PROMPT_FIRST_THRESHOLD, MSG_MANAGER_REVIEW_PROMPT_SECOND_THRESHOLD,
				MSG_MANAGER_REVIEW_PROMPT_THIRD_THRESHOLD, MSG_MANAGER_REVIEW_PROMPT_FOURTH_THRESHOLD
			];
			const requested = shownCount < thresholds.length && totalCount >= thresholds[shownCount];
			record.totalCount = totalCount;
			record['reviewPrompt.shownCount'] = shownCount + (requested ? 1 : 0);
			if (requested) record['reviewPrompt.lastRequestedAt'] = now;
			const revision = Number(record.revision ?? 0);
			if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('The review revision is invalid.');
			record.revision = revision + 1;
			const value = serializeMsgManagerTextRecord(record);
			await setStorageData(MSG_MANAGER_USAGE_STORAGE_KEY, value);
			if (await getStorageData(MSG_MANAGER_USAGE_STORAGE_KEY) !== value) throw new Error('Could not save review state.');
			return requested;
		});
	} catch (error) {
		console.warn(`[Review Prompt] Failed to update review state: ${error?.stack || error?.message || String(error)}`);
		return;
	}
	if (!shouldShowReviewPrompt) return;

	const normalizedReviewHref = decodeURIComponent(String(window.location?.href || ''))
		.replace(/\\/g, '/')
		.toLowerCase();
	const isJetBrainsReviewEnvironment = normalizedReviewHref.includes('/jetbrains/') ||
		normalizedReviewHref.includes('jetbrains') ||
		normalizedReviewHref.includes('jetbrain');
	const isVsCodeReviewEnvironment = typeof window.acquireVsCodeApi === 'function' || !!window.vscode;
	const isBrowserReviewEnvironment = ['http:', 'https:', 'file:'].includes(window.location?.protocol) && !window.chrome?.runtime?.id;
	let marketplaceReviewUrl = String(APP_MARKETPLACE_REVIEW_URL || '').trim();
	if (isJetBrainsReviewEnvironment) {
		marketplaceReviewUrl = String(APP_MARKETPLACE_REVIEW_URL_JB || '').trim();
	} else if (isVsCodeReviewEnvironment) {
		marketplaceReviewUrl = String(APP_MARKETPLACE_REVIEW_URL_VSCODE || '').trim();
	} else if (isBrowserReviewEnvironment) {
		marketplaceReviewUrl = String(APP_MARKETPLACE_REVIEW_URL_COMPUTER || '').trim();
	}
	const reviewLinkAttributes = marketplaceReviewUrl.startsWith('command:')
		? ''
		: ' target="_blank" rel="noopener noreferrer"';
	const reviewMessage = typeof MSG_MANAGER_UI_LANGUAGE !== 'undefined' && MSG_MANAGER_UI_LANGUAGE === 'el'
		? `Αν σου φάνηκε χρήσιμη η εφαρμογή, <a href="${marketplaceReviewUrl}"${reviewLinkAttributes}>άφησε μια αξιολόγηση</a>.`
		: `If we've done a good job, please leave us a good rating <a href="${marketplaceReviewUrl}"${reviewLinkAttributes}>here</a>.`;
	trigger_correct_permanent(reviewMessage, true);
}
