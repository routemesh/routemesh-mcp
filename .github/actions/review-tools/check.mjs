import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const toolRoot = resolve(process.argv[2] || (() => { throw new Error('Pass the installed review tool directory'); })());
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(join(toolRoot, 'package.json'));
const { createJiti } = require('jiti');
const jiti = createJiti(import.meta.url, {
  fsCache: false,
  moduleCache: false,
  alias: { 'typebox/value': require.resolve('typebox/value'), typebox: require.resolve('typebox') },
});
const scratch = mkdtempSync(join(tmpdir(), 'review-extension-check-'));
const previous = { REVIEW_SHA: process.env.REVIEW_SHA, SUBMIT_REVIEW_PATH: process.env.SUBMIT_REVIEW_PATH };
try {
  writeFileSync(join(scratch, 'exa.json'), '{}');
  const registered = new Map();
  // Register the actual extensions without starting a model session or making network calls.
  const pi = {
    registerTool(tool) { registered.set(tool.name, tool); },
    registerFlag() {},
    getFlag(name) { return name === 'exa-config-file' ? join(scratch, 'exa.json') : undefined; },
    on() {},
  };
  const submit = await jiti.import(join(repoRoot, '.agents/extensions/submit-review.ts'));
  const exa = await jiti.import(join(toolRoot, 'node_modules/@feniix/pi-exa/extensions/index.ts'));
  submit.default(pi);
  exa.default(pi);
  for (const name of ['submit_review', 'web_search_exa', 'web_fetch_exa']) {
    assert.equal(typeof registered.get(name)?.execute, 'function', `${name} failed to register`);
  }
  process.env.REVIEW_SHA = 'a'.repeat(40);
  process.env.SUBMIT_REVIEW_PATH = join(scratch, 'submitted.json');
  await registered.get('submit_review').execute('check', { summary: 'Extension check', findings: [] });
  const result = JSON.parse(readFileSync(process.env.SUBMIT_REVIEW_PATH, 'utf8'));
  assert.equal(result.sha, process.env.REVIEW_SHA);
  assert.equal(result.summary, 'Extension check');
  console.log('Verified submit_review, web_search_exa and web_fetch_exa registration and result writing.');
} finally {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
}
