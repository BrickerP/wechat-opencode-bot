import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseEnv } from 'node:util';

function fixture(t: TestContext, initial: string, customDir = false) {
  const home = mkdtempSync(join(tmpdir(), 'wechat-models-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, customDir ? 'custom' : '.wechat-opencode-bot');
  mkdirSync(dir);
  const file = join(dir, 'env');
  writeFileSync(file, initial);
  const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/sync-models.mjs', ...args], {
    env: { HOME: home, OWB_DATA_DIR: customDir ? dir : '' }, encoding: 'utf8',
  });
  return { dir, file, run };
}

test('sync previews changes and installs only the role profile once', t => {
  const initial = "# local\nOPENCODE_SERVER_PASSWORD='example-only#private'\nOPENCODE_GENERAL_MODEL='old/writer#high'\n";
  const { dir, file, run } = fixture(t, initial);
  const preview = run();
  assert.equal(preview.status, 0);
  assert.doesNotMatch(preview.stdout + preview.stderr, /example-only/);
  assert.equal(readFileSync(file, 'utf8'), initial);
  assert.deepEqual(readdirSync(dir), ['env']);

  const applied = run('--apply');
  assert.equal(applied.status, 0, applied.stderr);
  const saved = readFileSync(file, 'utf8');
  assert.ok(saved.startsWith(initial.split('OPENCODE_GENERAL_MODEL')[0]));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const env = parseEnv(saved);
  const profile = parseEnv(readFileSync('config/model-routing.env', 'utf8'));
  for (const [key, value] of Object.entries(profile)) assert.equal(env[key], value);
  const { agents } = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  for (const agent of ['wechat-orchestrator', 'wechat-orchestrator-read']) {
    assert.equal(agents[agent].model, '{env:OPENCODE_DEFAULT_MODEL}');
  }
  assert.equal(run('--apply').status, 0);
  assert.equal(readFileSync(file, 'utf8'), saved);
  const backups = join(dir, 'backups');
  assert.equal(readdirSync(backups).length, 1);
  const backup = join(backups, readdirSync(backups)[0]);
  assert.equal(readFileSync(backup, 'utf8'), initial);
  assert.equal(statSync(backup).mode & 0o777, 0o600);
});

test('sync preserves an existing merged overlay in a custom data directory', t => {
  const profile = parseEnv(readFileSync('config/model-routing.env', 'utf8'));
  const overlay = JSON.stringify({ ...JSON.parse(profile.OPENCODE_CONFIG_CONTENT!), other: 'kept' });
  const { file, run } = fixture(t, "OPENCODE_CONFIG_CONTENT='" + overlay + "'\n", true);
  assert.equal(run('--apply').status, 0);
  const env = parseEnv(readFileSync(file, 'utf8'));
  assert.equal(env.OPENCODE_CONFIG_CONTENT, overlay);
  assert.equal(env.OPENCODE_DEFAULT_MODEL, profile.OPENCODE_DEFAULT_MODEL);
});

test('sync refuses to discard custom settings or ambiguous assignments', t => {
  for (const initial of [
    "OPENCODE_CONFIG_CONTENT='{\"custom\":true}'\n",
    'OPENCODE_ROUTER_MODEL=a/router\nOPENCODE_ROUTER_MODEL=b/router\n',
  ]) {
    const { file, run } = fixture(t, initial);
    assert.notEqual(run('--apply').status, 0);
    assert.equal(readFileSync(file, 'utf8'), initial);
  }
});
