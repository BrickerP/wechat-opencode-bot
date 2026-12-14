// Install only the routing profile. The two launchd jobs read env on restart.
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--apply')) {
  throw new Error('Usage: node scripts/sync-models.mjs [--apply]');
}

const dir = process.env.OWB_DATA_DIR || join(homedir(), '.wechat-opencode-bot');
const file = join(dir, 'env');
const profile = parseEnv(readFileSync(new URL('../config/model-routing.env', import.meta.url), 'utf8'));
const keys = ['DEFAULT', 'ROUTER', 'EXPLORE', 'GENERAL', 'FALLBACK'].map(role => 'OPENCODE_' + role + '_MODEL');
const config = 'OPENCODE_CONFIG_CONTENT';
for (const key of keys) {
  if (!/^[\w.-]+\/[^\s#'][^#'\r\n]*(#[\w.-]+)?$/u.test(profile[key] ?? '')) {
    throw new Error('Expected provider/model[#variant] for ' + key);
  }
}
if (!profile[config] || /['\r\n]/.test(profile[config])) throw new Error('Invalid ' + config);
function bindsBothAgents(value) {
  try {
    const agents = JSON.parse(value)?.agents;
    return ['wechat-orchestrator', 'wechat-orchestrator-read'].every(
      id => agents?.[id]?.model === '{env:OPENCODE_DEFAULT_MODEL}',
    );
  } catch {
    return false;
  }
}
if (!bindsBothAgents(profile[config])) throw new Error('Bind both orchestrators to OPENCODE_DEFAULT_MODEL');
keys.push(config);

// Preserve unrelated lines verbatim. Never print private values or silently replace a custom overlay.
const stat = lstatSync(file, { throwIfNoEntry: false });
if (stat && !stat.isFile()) throw new Error('Expected a regular env file');
const before = stat ? readFileSync(file, 'utf8') : '';
const env = parseEnv(before);
if (env[config] && bindsBothAgents(env[config])) profile[config] = env[config];
const lines = before.split('\n');
const changed = [];
for (const key of keys) {
  const assignment = new RegExp('^\\s*(?:export\\s+)?' + key + '\\s*=');
  const matches = lines.filter(line => assignment.test(line));
  if (matches.length > 1 || (matches.length && parseEnv(matches[0])[key] !== env[key])) {
    throw new Error('Use one single-line assignment for ' + key);
  }
  if (env[key] === profile[key]) continue;
  if (key === config && env[key]) {
    throw new Error('Custom OPENCODE_CONFIG_CONTENT found. Merge the two agent models manually. See docs/PROVIDERS.md.');
  }
  const line = key + "='" + profile[key] + "'";
  if (matches.length) lines[lines.indexOf(matches[0])] = line;
  else if (lines.at(-1) === '') lines.splice(-1, 0, line);
  else lines.push(line);
  changed.push(key);
}

if (!changed.length) {
  console.log('Model routing is up to date.');
} else {
  console.log('Changed keys: ' + changed.join(', '));
  if (!args.length) {
    console.log('Dry run. Use --apply to update the private env.');
  } else {
    const next = lines.join('\n');
    const parsed = parseEnv(next);
    if (keys.some(key => parsed[key] !== profile[key]) ||
        Object.keys(env).some(key => !keys.includes(key) && parsed[key] !== env[key])) {
      throw new Error('Unsafe env edit. Review multiline values and duplicate assignments.');
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (stat) {
      const backups = join(dir, 'backups');
      mkdirSync(backups, { recursive: true, mode: 0o700 });
      const backup = join(backups, 'env.pre-models-' + Date.now());
      writeFileSync(backup, before, { flag: 'wx', mode: 0o600 });
      console.log('Backup: ' + backup);
    }
    if (stat ? readFileSync(file, 'utf8') !== before : lstatSync(file, { throwIfNoEntry: false })) {
      throw new Error('The env file changed while syncing. Run again.');
    }
    const temp = file + '.models-' + process.pid;
    writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
    console.log('Updated ' + file + '. Restart the server and daemon when idle (docs/DEPLOY.md).');
  }
}
