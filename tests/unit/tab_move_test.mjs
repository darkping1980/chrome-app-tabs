// Chrome App Tabs - https://github.com/darkping1980/chrome-app-tabs
// Copyright (C) 2026 darkping1980
// SPDX-License-Identifier: GPL-3.0-only
// This program comes with ABSOLUTELY NO WARRANTY. It is free software: you can redistribute it
// and/or modify it under the terms of the GNU General Public License version 3 (see LICENSE).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../extension/background.js', import.meta.url), 'utf8');
const url = 'chrome-extension://test/app.html#terminal';

async function fixture() {
  const event = () => ({
    listeners: [],
    addListener(fn) { this.listeners.push(fn); },
    emit(...args) { for (const fn of this.listeners) fn(...args); },
  });
  const storage = state => ({
    async get(key) { return { [key]: structuredClone(state[key]) }; },
    async set(patch) { Object.assign(state, structuredClone(patch)); },
  });
  const tab = { id: 10, windowId: 1, active: true, url };
  const records = new Map([[10, tab]]);
  const binding = { id: 'terminal', hwnd: 555, pid: 123 };
  const local = { bindings: { terminal: binding } };
  const session = {};
  const calls = [];
  let down = false;
  let rejectDetach = false;
  let removeFailures = 0;
  const port = {
    onMessage: event(), onDisconnect: event(),
    postMessage(message) {
      calls.push(message);
      queueMicrotask(() => this.onMessage.emit({
        reply: message.id, down, ok: !(rejectDetach && message.cmd === 'detach'), error: 'restore failed',
      }));
    },
  };
  const chrome = {
    storage: { local: storage(local), session: storage(session) },
    runtime: { getURL: file => 'chrome-extension://test/' + file, onMessage: event(), connectNative: () => port },
    commands: { onCommand: event() },
    windows: { onCreated: event(), onRemoved: event() },
    tabs: {
      onActivated: event(), onCreated: event(), onUpdated: event(), onRemoved: event(),
      onDetached: event(), onAttached: event(),
      async get(id) {
        if (!records.has(id)) throw new Error('missing tab');
        return { ...records.get(id) };
      },
      async query(filter) {
        return [...records.values()].filter(t => filter.windowId === undefined || t.windowId === filter.windowId);
      },
      async remove(id) {
        if (removeFailures > 0) {
          removeFailures--;
          throw new Error('Tabs cannot be edited right now');
        }
        const removed = records.get(id);
        records.delete(id);
        this.onRemoved.emit(id, { windowId: removed.windowId });
      },
    },
  };
  const timers = [];
  const boot = runInNewContext(source, {
    chrome, URL, console: { warn() {} },
    setTimeout(fn, delay) { if (delay < 8000) timers.push(fn); },
  });
  await boot;
  calls.length = 0;
  function move(windowId, created = false) {
    chrome.tabs.onDetached.emit(tab.id, { oldWindowId: tab.windowId });
    tab.windowId = windowId;
    chrome.tabs.onAttached.emit(tab.id, { newWindowId: windowId });
    if (created) chrome.windows.onCreated.emit({ id: windowId, type: 'normal' });
    chrome.tabs.onActivated.emit({ tabId: tab.id, windowId });
  }
  async function tick() {
    await new Promise(resolve => setImmediate(resolve));
    for (const fn of timers.splice(0)) fn();
    await new Promise(resolve => setImmediate(resolve));
  }
  return {
    tab, records, local, calls, move, tick,
    hold: value => { down = value; },
    failRestore: () => { rejectDetach = true; },
    lockTabOnce: () => { removeFailures = 1; },
  };
}

test('committed tear-out restores the original HWND once and removes its tab and binding', async () => {
  const f = await fixture();
  f.hold(true);
  f.move(2, true);
  await f.tick();
  assert.equal(f.calls.some(c => c.cmd === 'detach' || c.cmd === 'attach'), false);
  f.hold(false);
  await f.tick();
  await f.tick();
  const detach = f.calls.filter(c => c.cmd === 'detach');
  assert.equal(detach.length, 1);
  assert.equal(detach[0].hwnd, 555);
  assert.equal(detach[0].pid, 123);
  assert.equal(detach[0].foreground, true);
  assert.equal(f.records.has(10), false);
  assert.equal(f.local.bindings.terminal, undefined);
  assert.equal(f.calls.some(c => c.cmd === 'attach'), false);
});

test('returning from a temporary window to an existing strip keeps the app attached', async () => {
  const f = await fixture();
  f.hold(true);
  f.move(2, true);
  await f.tick();
  f.move(1);
  f.hold(false);
  await f.tick();
  await f.tick();
  assert.equal(f.calls.some(c => c.cmd === 'detach'), false);
  assert.equal(f.calls.filter(c => c.cmd === 'activate').length, 1);
  assert.equal(f.records.get(10).windowId, 1);
  assert.ok(f.local.bindings.terminal);
});

test('moving to another existing Chrome window keeps its app tab', async () => {
  const f = await fixture();
  f.move(3);
  await f.tick();
  assert.equal(f.calls.some(c => c.cmd === 'detach'), false);
  assert.equal(f.records.get(10).windowId, 3);
  assert.equal(f.calls.filter(c => c.cmd === 'activate').length, 1);
});

test('a host restore failure leaves the tab and binding available', async () => {
  const f = await fixture();
  f.failRestore();
  f.move(2, true);
  await f.tick();
  assert.equal(f.calls.filter(c => c.cmd === 'detach').length, 1);
  assert.ok(f.records.has(10));
  assert.ok(f.local.bindings.terminal);
});

test('Chrome tab edit lock retries cleanup without restoring the window twice', async () => {
  const f = await fixture();
  f.lockTabOnce();
  f.move(2, true);
  await f.tick();
  assert.ok(f.records.has(10));
  await f.tick();
  assert.equal(f.records.has(10), false);
  assert.equal(f.calls.filter(c => c.cmd === 'detach').length, 1);
  assert.equal(f.calls.some(c => c.cmd === 'attach'), false);
});
