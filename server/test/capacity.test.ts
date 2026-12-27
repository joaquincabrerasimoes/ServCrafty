import assert from 'node:assert/strict';
import test from 'node:test';
import { quotaShortageAtStart, runningLimitReached, shortage } from '../src/lib/capacity.js';

const none = { memoryMb: 0, cpu: 0 };
const max = { maxRamMb: 8192, maxCpu: 4 };

test('capacity: exactly full fits, more does not, and the message names what running servers use', () => {
  assert.equal(shortage({ memoryMb: 4096, cpu: 2 }, { memoryMb: 4096, cpu: 2 }, max), null);
  assert.equal(shortage({ memoryMb: 4097, cpu: 1 }, { memoryMb: 4096, cpu: 1 }, max), 'RAM 8193 MB > 8192 MB (4096 MB of it used by running servers)');
  assert.equal(shortage({ memoryMb: 512, cpu: 2.5 }, { memoryMb: 512, cpu: 2 }, max), 'CPU 4.5 > 4 cores (2 cores of it used by running servers)');
  assert.equal(shortage({ memoryMb: 9000, cpu: 1 }, none, max), 'RAM 9000 MB > 8192 MB');
});

test('capacity: no limit is never short, and decimal cores do not fail on rounding', () => {
  assert.equal(shortage({ memoryMb: 1e6, cpu: 99 }, { memoryMb: 1e6, cpu: 99 }, { maxRamMb: null, maxCpu: null }), null);
  assert.equal(shortage({ memoryMb: 1, cpu: 0.2 }, { memoryMb: 1, cpu: 0.1 }, { maxRamMb: null, maxCpu: 0.3 }), null);
});

test('start: a server larger than its owner\'s quota runs alone, not next to another one', () => {
  const big = { memoryMb: 16384, cpu: 8 };
  assert.equal(quotaShortageAtStart(big, none, max), null);
  assert.match(quotaShortageAtStart(big, { memoryMb: 1024, cpu: 1 }, max) ?? '', /^RAM/);
  assert.equal(quotaShortageAtStart({ memoryMb: 1024, cpu: 1 }, { memoryMb: 1024, cpu: 1 }, max), null);
});

test('running servers: the limit counts the other running ones, null is no limit and 0 allows none', () => {
  assert.equal(runningLimitReached(0, 1), null);
  assert.equal(runningLimitReached(50, null), null);
  assert.match(runningLimitReached(1, 1) ?? '', /1 server at the same time, and 1 is running/);
  // A limit lowered while more servers run: nothing else starts.
  assert.match(runningLimitReached(3, 2) ?? '', /2 servers at the same time, and 3 are running/);
  assert.match(runningLimitReached(0, 0) ?? '', /may not run/);
});
