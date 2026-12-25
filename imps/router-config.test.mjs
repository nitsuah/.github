// node --test imps/*.test.mjs   (no deps)
// Tests for router-config.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { CLI_API_TIMEOUT_MS, CLI_MAX_RETRIES, CLI_MAX_OUTPUT_TOKENS, CLI_CONTEXT_TOKENS } from './router-config.mjs';
import { FIRST_REPLY_SEC } from './stall.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join as pjoin } from 'node:path';
import { routerWaitDelays, resolveRouter, isAnthropicHost, readSettingsEnv, describeRouter, normalizeModelStrategy } from './lib.mjs';
import { gateShell, resolveClaudeBin, cleanEnv } from './runner.mjs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

test('routerWaitDelays backoff sums to <= window, first delay, cap, empty for zero window', () => {
    // default: 10 min window, 15s first, 2min max
    let delays = routerWaitDelays();
    assert.ok(delays.length > 0);
    assert.equal(delays[0], 15_000);
    assert.ok(delays.every(d => d <= 120_000));
    const sum = delays.reduce((a, b) => a + b, 0);
    assert.ok(sum <= 600_000);
    // custom: 5 min window, 10s first, 30s max
    delays = routerWaitDelays({ windowMs: 300_000, firstMs: 10_000, maxMs: 30_000 });
    assert.equal(delays[0], 10_000);
    assert.ok(delays.every(d => d <= 30_000));
    const sum2 = delays.reduce((a, b) => a + b, 0);
    assert.ok(sum2 <= 300_000);
    // zero window returns empty
    assert.deepEqual(routerWaitDelays({ windowMs: 0 }), []);
    // window smaller than first returns empty
    assert.deepEqual(routerWaitDelays({ windowMs: 1000, firstMs: 10_000 }), []);
});

test('gateShell: Git Bash on Windows (not WSL bash), IMPS_SHELL override, default shell elsewhere', () => {
    const gitBash = pjoin('C:/Program Files', 'Git', 'bin', 'bash.exe');
    assert.equal(gateShell({ ProgramFiles: 'C:/Program Files' }, 'win32', (p) => p === gitBash), gitBash);
    assert.equal(gateShell({ ProgramFiles: 'C:/Program Files' }, 'win32', () => false), true); // no Git Bash: platform default
    assert.equal(gateShell({ IMPS_SHELL: 'D:/sh.exe' }, 'win32', () => false), 'D:/sh.exe');
    assert.equal(gateShell({}, 'linux', () => false), true);
});

test('resolveClaudeBin: env override, npm global exe on Windows, PATH elsewhere, null when missing', () => {
    const exists = (set) => (p) => set.includes(p);
    assert.equal(resolveClaudeBin({ IMPS_CLAUDE_BIN: 'C:/x/claude.exe' }, 'win32', exists(['C:/x/claude.exe'])), 'C:/x/claude.exe');
    const npmExe = pjoin('C:/Users/u/AppData/Roaming', 'npm', 'node_modules/@anthropic-ai/claude-code/bin/claude.exe');
    assert.equal(resolveClaudeBin({ APPDATA: 'C:/Users/u/AppData/Roaming' }, 'win32', exists([npmExe])), npmExe);
    assert.equal(resolveClaudeBin({ APPDATA: 'C:/Users/u/AppData/Roaming' }, 'win32', exists([])), null);
    assert.equal(resolveClaudeBin({}, 'linux', exists([])), 'claude');
});

// ── 9router URL/key resolution ──

test('resolveRouter: env NINEROUTER_* beats settings', () => {
    const r = resolveRouter({
        env: { NINEROUTER_URL: 'http://env:1', NINEROUTER_KEY: 'envkey1234' },
        settings: { ANTHROPIC_BASE_URL: 'http://settings:2/v1', NINEROUTER_KEY: 'setkey' },
    });
    assert.deepEqual([r.baseUrl, r.key, r.urlFrom, r.keyFrom], ['http://env:1/v1', 'envkey1234', 'env', 'env']);
});

test('resolveRouter: new machine with only env NINEROUTER_URL/KEY and empty settings works', () => {
    for (const settings of [{}, null, undefined === 0 ? 0 : {}]) {
        const r = resolveRouter({ env: { NINEROUTER_URL: 'http://h:1/', NINEROUTER_KEY: 'k' }, settings });
        assert.deepEqual([r.baseUrl, r.key], ['http://h:1/v1', 'k']);
    }
});

test('resolveRouter: ambient api.anthropic.com env is ignored; settings localhost URL/key win', () => {
    const r = resolveRouter({
        env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: 'sk-ant-x' },
        settings: { ANTHROPIC_BASE_URL: 'http://localhost:20128/v1', NINEROUTER_KEY: 'routerkey' },
    });
    assert.deepEqual([r.baseUrl, r.key, r.urlFrom, r.keyFrom], ['http://localhost:20128/v1', 'routerkey', 'settings', 'settings']);
    // Even with no settings, the ambient anthropic key is never picked up.
    const bare = resolveRouter({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: 'sk-ant-x' }, settings: {} });
    assert.equal(bare.baseUrl, 'http://localhost:20128/v1');
    assert.equal(bare.key, undefined);
    assert.equal(bare.keyFrom, 'none');
});

test('resolveRouter: env ANTHROPIC_BASE_URL (non-anthropic) + ANTHROPIC_API_KEY work when nothing else is set', () => {
    const r = resolveRouter({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:20128/v1/', ANTHROPIC_API_KEY: 'k' }, settings: {} });
    assert.deepEqual([r.baseUrl, r.key, r.urlFrom, r.keyFrom], ['http://127.0.0.1:20128/v1', 'k', 'env', 'env']);
    // ...but an ambient ANTHROPIC_API_KEY is not used when the URL came from somewhere else.
    const other = resolveRouter({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/v1', ANTHROPIC_API_KEY: 'amb', NINEROUTER_URL: 'http://r:2' }, settings: {} });
    assert.equal(other.key, undefined);
});

test('resolveRouter: url order env NINEROUTER_URL > settings BASE_URL > settings NINEROUTER_URL > env BASE_URL > default', () => {
    const u = (env, settings) => resolveRouter({ env, settings }).baseUrl;
    assert.equal(u({ NINEROUTER_URL: 'http://a', ANTHROPIC_BASE_URL: 'http://d/v1' }, { ANTHROPIC_BASE_URL: 'http://b/v1' }), 'http://a/v1');
    assert.equal(u({ ANTHROPIC_BASE_URL: 'http://d/v1' }, { ANTHROPIC_BASE_URL: 'http://b/v1', NINEROUTER_URL: 'http://c' }), 'http://b/v1');
    assert.equal(u({ ANTHROPIC_BASE_URL: 'http://d/v1' }, { NINEROUTER_URL: 'http://c' }), 'http://c/v1');
    assert.equal(u({ ANTHROPIC_BASE_URL: 'http://d/v1' }, {}), 'http://d/v1');
    assert.equal(u({}, {}), 'http://localhost:20128/v1');
});

test('resolveRouter: NINEROUTER_URL gets /v1 exactly once; BASE_URL only trimmed', () => {
    assert.equal(resolveRouter({ env: { NINEROUTER_URL: 'http://h:1' }, settings: {} }).baseUrl, 'http://h:1/v1');
    assert.equal(resolveRouter({ env: { NINEROUTER_URL: 'http://h:1/v1//' }, settings: {} }).baseUrl, 'http://h:1/v1');
    assert.equal(resolveRouter({ env: {}, settings: { ANTHROPIC_BASE_URL: 'http://h:1/custom/' } }).baseUrl, 'http://h:1/custom');
});

test('resolveRouter: key order env NINEROUTER_KEY > settings NINEROUTER_KEY > settings ANTHROPIC_API_KEY', () => {
    const k = (env, settings) => resolveRouter({ env, settings }).key;
    assert.equal(k({ NINEROUTER_KEY: 'a' }, { NINEROUTER_KEY: 'c' }), 'a');
    assert.equal(k({}, { NINEROUTER_KEY: 'c', ANTHROPIC_API_KEY: 'd' }), 'c');
    assert.equal(k({}, { ANTHROPIC_API_KEY: 'd' }), 'd');
    assert.equal(k({ NINEROUTER_KEY: '  ' }, { NINEROUTER_KEY: 'x' }), 'x');
    assert.equal(resolveRouter({ env: {}, settings: {} }).keyFrom, 'none');
});

test('resolveRouter: hard guard never returns a key for an anthropic.com host', () => {
    for (const url of ['https://api.anthropic.com', 'https://API.Anthropic.com/v1', 'https://anthropic.com', 'not a url']) {
        const r = resolveRouter({ env: { NINEROUTER_URL: url, NINEROUTER_KEY: 'k' }, settings: {} });
        assert.equal(r.key, undefined);
        assert.equal(r.baseUrl, 'http://localhost:20128/v1');
        assert.ok(r.reason);
        const s = resolveRouter({ env: {}, settings: { ANTHROPIC_BASE_URL: url, NINEROUTER_KEY: 'k' } });
        assert.equal(s.key, undefined);
    }
    assert.ok(!isAnthropicHost('http://notanthropic.com'));
    assert.ok(!isAnthropicHost('http://localhost:20128/v1'));
});

test('resolveRouter: missing/garbage settings never throw', () => {
    const dir = mkdtempSync(pjoin(tmpdir(), 'router-'));
    assert.deepEqual(readSettingsEnv(pjoin(dir, 'nope.json')), {});
    writeFileSync(pjoin(dir, 'bad.json'), '{not json');
    assert.deepEqual(readSettingsEnv(pjoin(dir, 'bad.json')), {});
    writeFileSync(pjoin(dir, 'noenv.json'), '{"model":"x"}');
    assert.deepEqual(readSettingsEnv(pjoin(dir, 'noenv.json')), {});
    writeFileSync(pjoin(dir, 'ok.json'), JSON.stringify({ env: { NINEROUTER_KEY: 'k' } }));
    assert.equal(readSettingsEnv(pjoin(dir, 'ok.json')).NINEROUTER_KEY, 'k');
    assert.doesNotThrow(() => resolveRouter({ env: {}, settings: null }));
});

test('describeRouter never contains the key', () => {
    const key = 'sk-super-secret-1234';
    const text = describeRouter(resolveRouter({ env: { NINEROUTER_KEY: key }, settings: {} }));
    assert.ok(!text.includes(key) && !text.includes('1234'));
    assert.match(text, /key set \(env\)/);
    assert.match(describeRouter(resolveRouter({ env: {}, settings: {} })), /MISSING/);
});

test('cleanEnv passes only the allowlist plus the resolved router url/key', () => {
    const src = {
        PATH: '/bin', PATHEXT: '.COM;.EXE', HOME: '/h', GITHUB_TOKEN: 'ghp_leak', GH_TOKEN: 'gh_leak', CLAUDE_CODE_OAUTH_TOKEN: 'oauth_leak',
        ANTHROPIC_AUTH_TOKEN: 'auth_leak', NINEROUTER_URL: 'http://r:9', NINEROUTER_KEY: 'routerkey', SOME_OTHER: 'x',
    };
    const env = cleanEnv(src, { NINEROUTER_KEY: 'from-settings' });
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://r:9/v1');
    assert.equal(env.ANTHROPIC_API_KEY, 'routerkey');
    assert.equal(env.PATH, '/bin');
    assert.equal(env.PATHEXT, '.COM;.EXE', 'PATHEXT is kept so Windows tools can resolve git to git.exe (#664)');
    for (const k of ['GITHUB_TOKEN', 'GH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'NINEROUTER_URL', 'NINEROUTER_KEY', 'SOME_OTHER']) assert.ok(!(k in env), `${k} leaked`);
    assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'API_TIMEOUT_MS', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_MAX_RETRIES', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'HOME', 'PATH', 'PATHEXT']);
});

test('cleanEnv falls back to settings and works with no key at all', () => {
    const env = cleanEnv({ PATH: '/bin' }, { ANTHROPIC_BASE_URL: 'http://s/v1', ANTHROPIC_API_KEY: 'sk' });
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://s/v1');
    assert.equal(env.ANTHROPIC_API_KEY, 'sk');
    const bare = cleanEnv({ PATH: '/bin' }, {});
    assert.equal(bare.ANTHROPIC_BASE_URL, 'http://localhost:20128/v1');
    assert.ok(!('ANTHROPIC_API_KEY' in bare));
});

test('cleanEnv never emits an anthropic.com URL or an ambient anthropic key', () => {
    const amb = { PATH: '/bin', ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: 'sk-ant-x' };
    for (const settings of [{}, { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', NINEROUTER_KEY: 'k' }]) {
        const env = cleanEnv(amb, settings);
        assert.ok(!isAnthropicHost(env.ANTHROPIC_BASE_URL));
        assert.ok(!('ANTHROPIC_API_KEY' in env));
    }
});

test('normalizeModelStrategy safely reads config and preserves non-empty strings', () => {
    for (const config of [undefined, null, [], {}, { modelStrategy: null }, { modelStrategy: [] }, { modelStrategy: {} }, { modelStrategy: '' }, { modelStrategy: false }, { modelStrategy: 0 }]) {
        assert.equal(normalizeModelStrategy(config), 'fallback');
    }
    for (const value of ['fallback', 'custom', ' ', ' custom ']) {
        assert.equal(normalizeModelStrategy({ modelStrategy: value }), value, 'preserve non-empty configured strings unchanged');
    }
});

test('cleanEnv sets the CLI timeout just above 9router\'s ~370 s upstream failure, with retries; IMPS_ overrides win', () => {
    const env = cleanEnv({ PATH: '/bin' }, {});
    assert.equal(env.API_TIMEOUT_MS, String(CLI_API_TIMEOUT_MS));
    assert.equal(env.CLAUDE_CODE_MAX_RETRIES, String(CLI_MAX_RETRIES));
    assert.ok(CLI_API_TIMEOUT_MS > 370_000 && CLI_API_TIMEOUT_MS < 600_000);
    const o = cleanEnv({ PATH: '/bin', IMPS_API_TIMEOUT_MS: '30000', IMPS_CLI_MAX_RETRIES: '1' }, {});
    assert.equal(o.API_TIMEOUT_MS, '30000');
    assert.equal(o.CLAUDE_CODE_MAX_RETRIES, '1');
    assert.ok(!('IMPS_API_TIMEOUT_MS' in o));
});

test('cleanEnv caps reply and context size and opts out of 9router request rewriting; IMPS_ overrides win', () => {
    const env = cleanEnv({ PATH: '/bin' }, {});
    assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, String(CLI_MAX_OUTPUT_TOKENS));
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, String(CLI_CONTEXT_TOKENS));
    assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, 'x-9router-token-saver: off');
    const o = cleanEnv({ PATH: '/bin', IMPS_CLI_MAX_OUTPUT_TOKENS: '4000', IMPS_CLI_CONTEXT_TOKENS: '200000', IMPS_TOKEN_SAVER: '1' }, {});
    assert.equal(o.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '4000');
    assert.equal(o.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '200000');
    assert.ok(!('ANTHROPIC_CUSTOM_HEADERS' in o));
});

test('the first-reply watchdog outlasts the CLI timeout, so the CLI retry gets to run', () => {
    assert.ok(FIRST_REPLY_SEC * 1000 > CLI_API_TIMEOUT_MS);
});
