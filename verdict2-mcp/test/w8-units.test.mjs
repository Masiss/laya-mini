import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const broker = await readFile(new URL('../verdict2-broker.service', import.meta.url), 'utf8');

test('broker unit uses portable home-relative paths', () => {
  assert.match(broker, /ExecStart=\/usr\/bin\/node %h\/\.local\/share\/verdict2\/verdict2-broker\/broker\.mjs/);
  assert.match(broker, /Environment=V2_SIDECAR=%h\/\.local\/share\/verdict2\/bin\/verdict2/);
  assert.doesNotMatch(broker, /\/home\/masis|\/home\/ubuntu|\/Users\//);
});

test('repository targets referenced by the template exist', () => {
  for (const target of ['verdict2-broker/broker.mjs', 'verdict2-dist/bin/verdict2']) {
    assert.ok(existsSync(resolve(root, target)), `missing ${target}`);
  }
});

test('service template is not a collection or production deployment', () => {
  assert.match(broker, /Template only/);
  assert.doesNotMatch(broker, /collectEnabled|gate4-capture|collection/);
  assert.match(broker, /Restart=on-failure/);
});
