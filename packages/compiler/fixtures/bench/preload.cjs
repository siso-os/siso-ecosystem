// Loaded before a bench program that is under test. It is given the packages in the folder COMPILER_STAND_INS and no others by those names,
// and with COMPILER_CLOCK its clock goes on by one millisecond each time it is read, or by what a stand-in says it spends.
'use strict';

const { existsSync } = require('node:fs');
const Module = require('node:module');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');

const folder = process.env['COMPILER_STAND_INS'] ?? '';
const resolve = Module._resolveFilename;
Module._resolveFilename = function resolveStandIn(name, ...rest) {
  const own = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/');
  return Reflect.apply(resolve, this, [/^[@\w]/.test(name) && existsSync(join(folder, own)) ? join(folder, name) : name, ...rest]);
};

if (process.env['COMPILER_CLOCK'] !== undefined) {
  let [now, busy] = [0, 0];
  performance.now = () => (now += 1);
  process.cpuUsage = (since) => ({ user: busy * 1000 - (since?.user ?? 0), system: 0 });
  globalThis.spend = (ms) => {
    now += ms;
    busy += ms;
  };
}
