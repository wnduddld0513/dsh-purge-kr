// Verify the patched bundle by extracting its pure tables/functions and running them.
// This checks the patch, not just the file text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-opendesign-go', 'lib', 'index.js');
const src = fs.readFileSync(FILE, 'utf8');

function slice(startRe, endMarker) {
  const m = src.match(startRe);
  if (!m) throw new Error('missing anchor: ' + startRe);
  const from = m.index;
  const to = src.indexOf(endMarker, from);
  if (to < 0) throw new Error('missing end marker: ' + endMarker);
  return src.slice(from, to + endMarker.length);
}

const parts = [
  slice(/var MODEL_DEFAULTS = \{/, '\n};'),
  slice(/var GENERIC_DEFAULTS = Object\.freeze\(\{/, '\n});'),
  slice(/var MIN_CONTEXT_WINDOW = /, 'var MAX_MAX_TOKENS = 1e6;'),
  slice(/var REASONING_EFFORTS = \[/, '\n];'),
  slice(/var DEFAULT_REASONING_EFFORT = /, '"medium";'),
  slice(/function clamp\(value, fallback, min, max\) \{/, '\n}'),
  slice(/function paramsOf\(model, overrides\) \{/, '\n}'),
  slice(/function reasoningFor\(params, t\) \{/, '\n}'),
];

const code = `
${parts.join('\n')}
const ReasoningEffortId = (x) => x;
const t = { effort: new Proxy({}, { get: (_, k) => String(k) }) };
const rows = [
  'deepseek-v4.1-flash-1214',
  'deepseek-v4.1-flash-eco-1214',
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-eco',
  'minimax-m3.1-flash',
  'some-unknown-model',
];
const out = {};
for (const id of rows) {
  const p = paramsOf(id, undefined);
  out[id] = { maxTokens: p.maxTokens, defaultEffort: reasoningFor(p, t).defaultEffort, efforts: p.reasoningEfforts };
}
// an explicit per-model override must not lose the pinned default
const withOverride = paramsOf('deepseek-v4.1-flash-1214', { 'deepseek-v4.1-flash-1214': { maxTokens: 64000 } });
out['__override__'] = { maxTokens: withOverride.maxTokens, defaultEffort: reasoningFor(withOverride, t).defaultEffort };
return out;
`;

const fn = new Function(code);
const out = fn();

let bad = 0;
const expect = {
  'deepseek-v4.1-flash-1214': { maxTokens: 384000, defaultEffort: 'none' },
  'deepseek-v4.1-flash-eco-1214': { maxTokens: 384000, defaultEffort: 'none' },
  'deepseek-v4.1-flash': { maxTokens: 384000, defaultEffort: 'medium' },
  'deepseek-v4.1-flash-eco': { maxTokens: 384000, defaultEffort: 'medium' },
  'minimax-m3.1-flash': { maxTokens: 524288, defaultEffort: 'medium' },
  'some-unknown-model': { maxTokens: 128000, defaultEffort: 'medium' },
};
for (const [id, want] of Object.entries(expect)) {
  const got = out[id];
  const ok = got.maxTokens === want.maxTokens && got.defaultEffort === want.defaultEffort;
  if (!ok) bad++;
  console.log('%s %s  maxTokens=%s defaultEffort=%s', ok ? 'PASS' : 'FAIL', id.padEnd(30), got.maxTokens, got.defaultEffort);
}
const ov = out['__override__'];
const ovOk = ov.maxTokens === 64000 && ov.defaultEffort === 'none';
if (!ovOk) bad++;
console.log('%s %s  maxTokens=%s defaultEffort=%s', ovOk ? 'PASS' : 'FAIL', 'override-path'.padEnd(30), ov.maxTokens, ov.defaultEffort);
console.log('\n%s', bad === 0 ? 'ALL CHECKS PASSED' : `${bad} CHECK(S) FAILED`);
process.exit(bad === 0 ? 0 : 1);
