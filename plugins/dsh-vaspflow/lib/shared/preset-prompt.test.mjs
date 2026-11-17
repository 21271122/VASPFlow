/**
 * The shipped VASP preset must only reference prompt variables DSH registers.
 *
 * DSH 0.2.2-rc.1 interpolates `{{name}}` in a section or context and throws at
 * assembly time when the name is unknown — the whole turn fails with
 * `unknown prompt variable "{{cwd}}"`. The agent loop registers exactly two
 * variables (`provider`, `model`), and the official presets use only `{{model}}`,
 * so a stray reference makes the preset unusable rather than degrading it.
 *
 * This test reads the real preset file, so a template edit cannot reintroduce it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PRESET = fileURLToPath(new URL('../../preset/vasp/agent.patch.yml', import.meta.url));

/** The variables `dsh-agent-loop` registers for `{{…}}` interpolation. */
const REGISTERED = new Set(['provider', 'model']);
/** DSH's own rule for a variable name. */
const VARIABLE_NAME = /^[a-z][a-z0-9_]*$/;

/** Every `{{name}}` reference in a text, in order. */
function references(text) {
  return [...text.matchAll(/\{\{([^{}]*)\}\}/g)].map((match) => match[1]);
}

test('the VASP preset only uses prompt variables DSH registers', () => {
  const text = readFileSync(PRESET, 'utf8');
  const names = references(text);
  assert.ok(names.length > 0, 'the persona still interpolates the model name');
  for (const name of names) {
    assert.match(name, VARIABLE_NAME, `"{{${name}}}" is not a valid variable name`);
    assert.ok(
      REGISTERED.has(name),
      `"{{${name}}}" would fail the whole turn: DSH 0.2.2-rc.1 registers only ${[...REGISTERED].join(', ')}`,
    );
  }
  assert.ok(names.includes('model'), 'the persona still names the model');
  assert.equal(names.includes('cwd'), false, 'cwd is not a prompt variable; read it from the tools instead');
});

test('no unmatched braces remain that DSH would reject as malformed', () => {
  const text = readFileSync(PRESET, 'utf8');
  // DSH rejects a `{{` that is never closed; a lone `{` is ordinary prose.
  let index = text.indexOf('{{');
  while (index >= 0) {
    const close = text.indexOf('}}', index + 2);
    assert.ok(close > index, `an opening "{{" at offset ${index} is never closed`);
    index = text.indexOf('{{', close + 2);
  }
});
