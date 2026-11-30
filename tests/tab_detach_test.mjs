// Chrome App Tabs - https://github.com/darkping1980/chrome-app-tabs
// Copyright (C) 2026 darkping1980
// SPDX-License-Identifier: GPL-3.0-only
// This program comes with ABSOLUTELY NO WARRANTY. It is free software: you can redistribute it
// and/or modify it under the terms of the GNU General Public License version 3 (see LICENSE).
// Windows UI regression test. Build and register the DEV host before running.
// Run: node tests/tab_detach_test.mjs <new scratch directory>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { launchChrome, pj, prepareTestExtension, probe, sleep, waitFor } from './lib.mjs';

const work = fs.mkdtempSync(path.resolve(process.argv[2]) + '-');
const apiOnly = process.argv.includes('--api');
const apiAdd = apiOnly || process.argv.includes('--mouse-detach');
const ext = prepareTestExtension(work);
const marker = 'APPTABS_POWERSHELL_' + process.pid;
const command = `$Host.UI.RawUI.WindowTitle = '${marker}'; $state = 'kept'; $job = Start-Job { Start-Sleep 180 };
Write-Output 'Session state marker: kept';
while (!(Test-Path -LiteralPath 'checkpoint')) { Start-Sleep -Milliseconds 200 }
"$PID|$state|$((Get-Location).Path)|$($job.State)" | Set-Content -LiteralPath 'session.txt'`;
const encoded = Buffer.from(command, 'utf16le').toString('base64');
const terminalPid = Number(execFileSync('powershell.exe', ['-NoProfile', '-Command',
  `(Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-NoExit','-EncodedCommand','${encoded}' -PassThru).Id`,
], { cwd: work, encoding: 'utf8' }).trim());
const screen = execFileSync('powershell.exe', ['-NoProfile', '-Command',
  'Add-Type -AssemblyName System.Windows.Forms; $s = [Windows.Forms.Screen]::AllScreens | Where-Object { !$_.Primary } | Select-Object -First 1; if (!$s) { $s = [Windows.Forms.Screen]::PrimaryScreen }; "$($s.Bounds.X),$($s.Bounds.Y)"',
], { encoding: 'utf8' }).trim().split(',').map(Number);
const { proc, cdp } = launchChrome(path.join(work, 'profile'), screen[0] + 80, screen[1] + 65, 850, 650);
const findApp = () => pj('find', '*', marker)[0];
let app;
async function wait(check, label) {
  const { value } = await waitFor(check, 12000, 150);
  assert.ok(value, label);
  return value;
}
try {
  await wait(() => pj('find', 'Chrome_WidgetWin_1', 'WEB PAGE', proc.pid)[0], 'isolated Chrome visible');
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: ext });
  const sw = await wait(async () => (await cdp.send('Target.getTargets')).targetInfos.find(t => t.type === 'service_worker' && t.url.includes(id)), 'service worker ready');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
  const evaluate = expression => cdp.eval(sessionId, expression);
  assert.ok((await evaluate("call('ping')")).ok);
  console.log('PASS isolated Chrome and native host connected');
  app = await wait(findApp, 'PowerShell console visible');
  const chrome = pj('find', 'Chrome_WidgetWin_1', 'WEB PAGE', proc.pid)[0];
  probe('setpos', chrome.hwnd, screen[0] + 80, screen[1] + 65, 850, 650);
  const [x, y] = pj('info', chrome.hwnd).rect;
  const appCount = () => evaluate('appTabs().then(t => t.length)');
  const windowCount = () => evaluate("chrome.windows.getAll({windowTypes:['normal']}).then(w => w.length)");
  const dragApp = async (targetX, targetY) => {
    probe('show', app.hwnd, 9);
    probe('setpos', app.hwnd, x + 330, y + 300, 520, 290);
    await wait(() => probe('focus', app.hwnd) === 'true', 'PowerShell window is in the foreground');
    const [left, top] = pj('info', app.hwnd).rect;
    await wait(() => pj('at', left + 220, top + 16).hwnd === app.hwnd, 'PowerShell caption is visible at the drag start');
    assert.equal(probe('drag', left + 220, top + 16, targetX, targetY, 24, app.hwnd), 'dragged');
    await sleep(650);
    assert.notDeepEqual(pj('info', app.hwnd).rect.slice(0, 2), [left, top], 'the native window moved');
  };
  if (!apiAdd) {
    await dragApp(x + 210, y + 250);
    assert.equal(await appCount(), 0, 'body drop must not attach');
    console.log('PASS body drop rejected');
  }
  for (let round = 1; round <= 2; round++) {
    const originalRect = pj('info', app.hwnd).rect;
    if (apiAdd) {
      const win = { hwnd: app.hwnd, pid: app.pid, title: marker, name: marker, process: 'powershell' };
      await evaluate(`chrome.windows.getLastFocused({windowTypes:['normal']}).then(w => handle({type:'add', win:${JSON.stringify(win)}, windowId:w.id}))`);
    } else {
      await dragApp(x + 440, y + 24);
    }
    await wait(async () => (await appCount()) === 1 && (await evaluate("call('stats')")).attached === 1, 'title bar attaches to tab strip');
    await sleep(450);
    if (apiOnly) {
      await evaluate('appTabs().then(([t]) => chrome.windows.create({tabId:t.id}))');
    } else {
      await evaluate('appTabs().then(([t]) => chrome.windows.update(t.windowId, {focused:true}))');
      await wait(() => pj('at', x + 300, y + 24).hwnd === chrome.hwnd, 'Chrome tab strip is visible at the drag start');
      assert.equal(probe('drag', x + 300, y + 24, x + 630, y + 240, 30, chrome.hwnd, 400), 'dragged');
    }
    try {
      await wait(async () => (await appCount()) === 0 && (await windowCount()) === 1, 'tear-out restores program and removes temporary Chrome window');
    } catch (error) {
      console.error('After drag:', await appCount(), 'app tabs,', await windowCount(), 'Chrome windows');
      throw error;
    }
    await sleep(450);
    assert.equal(await appCount(), 0, 'no automatic reattach after tear-out');
    assert.equal(findApp()?.hwnd, app.hwnd);
    assert.equal(findApp()?.pid, app.pid);
    assert.equal((await evaluate("call('stats')")).attached, 0);
    if (apiAdd) assert.deepEqual(pj('info', app.hwnd).rect, originalRect);
    if (!apiOnly) assert.equal(pj('fg').hwnd, app.hwnd, 'restored app receives focus');
    console.log(`PASS round ${round}: attach, tear-out, same HWND/PID, no automatic reattach`);
  }
  const result = path.join(work, 'session.txt');
  fs.writeFileSync(path.join(work, 'checkpoint'), '');
  await wait(() => fs.existsSync(result), 'restored PowerShell command ran');
  const [pid, state, cwd, job] = fs.readFileSync(result, 'utf8').trim().split('|');
  assert.match(pid, /^\d+$/);
  assert.equal(Number(pid), terminalPid);
  assert.equal(state, 'kept');
  assert.equal(cwd, work);
  assert.equal(job, 'Running');
  console.log('PASS PowerShell variable, working directory and running job survived both cycles');
} finally {
  if (app) probe('close', app.hwnd);
  if (proc.pid) {
    const timeout = setTimeout(() => proc.kill(), 2000);
    try { await cdp.send('Browser.close'); } catch {}
    clearTimeout(timeout);
  }
  if (terminalPid) {
    try { process.kill(terminalPid); } catch {}
  }
  process.exitCode ||= 0;
  // CDP helper retains per-request timeout timers.
  setTimeout(() => process.exit(process.exitCode), 200);
}
