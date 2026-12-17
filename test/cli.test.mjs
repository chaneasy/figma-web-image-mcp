import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { PLUGIN_NAME, PLUGIN_VERSION } from '../server/config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const readJson = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const pkg = readJson('package.json');
const entry = path.join(root, 'server/index.mjs');
function run(args, input = '') {
  return spawnSync(process.execPath, [entry, ...args], {cwd:os.tmpdir(),input,encoding:'utf8',timeout:10000});
}

test('the Git marketplace launches the bundled server directly with Node', () => {
  assert.equal(pkg.private, true);
  assert.equal(pkg.publishConfig, undefined);
  const market = readJson('.agents/plugins/marketplace.json');
  const plugin = readJson('.codex-plugin/plugin.json');
  assert.equal(market.name, PLUGIN_NAME);
  const listing = market.plugins.find(item => item.name === plugin.name);
  assert.deepEqual(listing.source, {source: 'local', path: './'});
  const server = readJson(plugin.mcpServers).mcpServers['figma-web-image'];
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['${PLUGIN_ROOT}/server/index.mjs']);
});

test('server version agrees with project metadata and CLI flags exit cleanly', () => {
  assert.equal(pkg.name, PLUGIN_NAME);
  assert.equal(pkg.version, PLUGIN_VERSION);
  assert(fs.readFileSync(entry,'utf8').startsWith('#!/usr/bin/env node\n'));
  if (process.platform !== 'win32') fs.accessSync(entry,fs.constants.X_OK);
  assert.equal(run(['--version']).stdout.trim(), PLUGIN_VERSION);
  assert.match(run(['--help']).stdout,/node server\/index\.mjs .*--doctor/);
  const bad = run(['--unknown']);
  assert.equal(bad.status,2);
  assert.equal(bad.stdout,'');
});

test('stdio CLI is quiet and works from an unrelated client working directory', () => {
  const input = ['initialize','tools/list','ping'].map((method,id)=>JSON.stringify({jsonrpc:'2.0',id,method})).join('\n')+'\n';
  for (const args of [[],['--stdio']]) {
    const result = run(args,input);
    assert.equal(result.status,0,result.stderr);
    const lines = result.stdout.trim().split('\n').map(line=>JSON.parse(line));
    assert.equal(lines.length,3);
    assert.equal(lines[0].result.serverInfo.name, pkg.name);
    assert.equal(lines[0].result.serverInfo.version, pkg.version);
    assert(lines[1].result.tools.some(t=>t.name==='figma_generate_image'));
    assert.deepEqual(lines[2].result,{});
  }
});
