import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { COMMANDS } from '../scripts/pr-review.mjs';

// These assertions guard the credential boundary and the independent product
// checks that keep a model's claimed command results from authorizing a push.
test('only the separate publisher can push; the fixer job has no App write credential', () => {
 const workflow = readFileSync(new URL('../.github/workflows/pr-review.yml', import.meta.url), 'utf8');
 const fixer = workflow.split('\n  remediate:')[1].split('\n  verify:')[0];
 const publish = workflow.split('\n  publish:')[1];
 assert.doesNotMatch(fixer, /create-github-app-token|APP_PRIVATE_KEY|outputs\.token|git push/);
 assert.match(publish, /needs: \[plan, remediate, verify\]/);
 assert.match(publish, /REMEDIATION_RESULT: \$\{\{ needs\.verify\.result \}\}/);
 assert.match(publish, /publish-candidate/);
 assert.doesNotMatch(publish, /working-directory: pr|npm ci|go test|Run fixer/);
 assert.match(workflow, /head\.repo\.full_name == github\.repository/);
 assert.match(workflow, /manual-review-only/);
 const verifier = workflow.split('\n  verify:')[1].split('\n  publish:')[0];
 assert.doesNotMatch(verifier, /APP_PRIVATE_KEY|create-github-app-token|Run fixer/);
 assert.match(verifier, /prepare-candidate/);
 const candidateCheckout = verifier.indexOf('      - name: Checkout verified candidate');
 const finalGates = verifier.indexOf('      - name: Re-run gates on the final candidate');
 assert.ok(candidateCheckout > verifier.indexOf('prepare-candidate') && finalGates > candidateCheckout);
 const dependencySetup = verifier.slice(verifier.indexOf('prepare-candidate'), candidateCheckout);
 assert.match(dependencySetup, /setup-|Install|Download/, 'dependency setup must run on the reviewed commit');
 assert.doesNotMatch(verifier.slice(candidateCheckout, finalGates), /npm ci|go mod download|pip install/);

 const gateStep = verifier.split('      - name: Re-run gates on the final candidate')[1];
 for (const command of COMMANDS) assert.ok(gateStep.includes(`          ${command}\n`), `independent gate missing: ${command}`);
 assert.match(gateStep, /git status --porcelain/);
 const prompt = readFileSync(new URL('../.agents/remediation.md', import.meta.url), 'utf8');
 for (const command of COMMANDS) assert.ok(prompt.includes('`' + command + '`'));
});


test('review App credentials exist only in fresh publishers with regenerated contracts', () => {
 const workflow=readFileSync(new URL('../.github/workflows/pr-review.yml',import.meta.url),'utf8');
 for(const role of ['requirements','technical']) {
  const raw=workflow.split('\n  '+role+':')[1].split(/\n  [a-z-]+:/)[0];
  assert.doesNotMatch(raw,/APP_PRIVATE_KEY|create-github-app-token|pr-review\.mjs post/);
  assert.match(raw,new RegExp('name: '+role+'-raw-review'));
  const posting=workflow.split('\n  '+role+'-publish:')[1].split(/\n  [a-z-]+:/)[0];
  assert.match(posting,/validate-review/);
  assert.match(posting,/pr-review\.mjs post/);
  assert.doesNotMatch(posting,/Run fixer|pr-review\.mjs pi|working-directory: pr/);
 }
 const requirements=workflow.split('\n  requirements-publish:')[1].split('\n  technical-publish:')[0];
 assert.match(requirements,/Regenerate the trusted requirements contract/);
 assert.match(workflow,/needs: \[requirements-publish, technical-publish\]/);
});
