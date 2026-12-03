// The completions a diff review gets, for bugbot and for the imp reviewer. The output limit includes the model's thinking.
// The first limit used to be 6,000 tokens, while one review in ten needs over 9,400 (p99 15,500 of 435, Nov 26 - Dec 2), so those
// were cut off and done again, and some hit the second limit too: 11 heads that week never got a verdict. Replayed on four PRs,
// 6,000 finished 0 of 4. The retry also asks for less thinking, which finished 4 of 4 within 16,000. Turning thinking off is
// fast and wrong: it asked for changes on all four.
const RETRY = '\n\n**Your previous answer ended without the `json` block. Output only that block, nothing before it.**';
export const REVIEW_ATTEMPTS = [
    { maxTokens: 16_000, extra: '', effort: null },
    { maxTokens: 32_000, extra: RETRY, effort: 'low' },
];
