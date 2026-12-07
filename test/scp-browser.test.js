'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  buildListCommand, buildMoveCommand, parseRemoteEntries,
  listLocalDirectory, listRemoteDirectory, moveLocalEntry, moveRemoteEntry,
  joinRemoteDirectory, parentRemoteDirectory,
} = require('../src/scp-browser');

const host = { host: 'example-ssh', username: 'alice', port: '2222' };
function fakeSpawn(stdout = '', code = 0) {
  return (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { setImmediate(() => child.emit('close', null)); return true; };
    setImmediate(() => {
      if (stdout) child.stdout.write(Buffer.from(stdout));
      child.emit('close', code);
    });
    assert.equal(executable, 'ssh');
    assert.equal(options.shell, false);
    return child;
  };
}

test('remote directory listing uses quoted POSIX path and strict SSH options', () => {
  const command = buildListCommand(host, "/data/it's a space");
  assert.equal(command.executable, 'ssh');
  assert.ok(command.args.includes('StrictHostKeyChecking=yes'));
  assert.deepEqual(command.args.slice(-2), [
    'alice@example-ssh',
    String.raw`LC_ALL=C find -- '/data/it'\''s a space' -mindepth 1 -maxdepth 1 -printf '%y\t%f\t%s\t%T@\t%m\0'`,
  ]);
  assert.throws(() => buildListCommand(host, 'relative/path'), /absolute/);
  assert.throws(() => buildListCommand({host: '-bad'}, '/tmp'), /Host/);
});

test('parses NUL-delimited file and directory entries without splitting whitespace', () => {
  const content = Buffer.from('f\tFile with spaces.txt\t1024\t1700000000.5\t644\0d\tFolder name\t4096\t1700000000.0\t755\0l\tsoft-link\t12\t1700000000.0\t777\0');
  assert.deepEqual(parseRemoteEntries(content, '/home/alice').map(e => [e.name, e.isDirectory, e.isSymbolicLink]), [
    ['Folder name', true, false], ['File with spaces.txt', false, false], ['soft-link', false, true],
  ]);
  const parsed = parseRemoteEntries(content, '/home/alice');
  assert.equal(parsed.find(e => e.name === 'File with spaces.txt').size, 1024);
  assert.equal(parsed.find(e => e.name === 'File with spaces.txt').modifiedAt, 1700000000500);
  assert.throws(() => parseRemoteEntries(Buffer.from('f\tfoo\t123\t1700000000.0\t644'), '/tmp'), /Malformed/);
  assert.throws(() => parseRemoteEntries(Buffer.from('f\tbad\tnot-a-size\t1\t644\0'), '/tmp'), /metadata/);
  assert.throws(() => parseRemoteEntries(Buffer.from('f\t../bad\t123\t1700000000.0\t644\0'), '/tmp'), /Invalid/);
});

test('remote read is a safe no-shell child process', async () => {
  const output = 'd\tbackup\t4096\t1700000000.0\t755\0f\tnew.txt\t20\t1700000000.5\t644\0';
  const result = await listRemoteDirectory(host, '/srv', { spawn: fakeSpawn(output) });
  assert.deepEqual(result.entries.map(e => e.path), ['/srv/backup', '/srv/new.txt']);
});

test('remote move refuses overwrite using remote test and avoids injection', async () => {
  const cmd = buildMoveCommand(host, "/srv/a's", '/srv/new name');
  assert.ok(cmd.args.at(-1).includes('test ! -e'));
  assert.ok(cmd.args.at(-1).includes('mv -- '));
  assert.ok(cmd.args.at(-1).includes("'/srv/a'\\''s'"));
  assert.throws(() => buildMoveCommand(host, '/srv/a', '/srv/a/b'), /outside source/);
  await moveRemoteEntry(host, '/srv/a', '/srv/b', { spawn: fakeSpawn() });
});

test('directory helpers reject malformed remote entry names', () => {
  assert.equal(joinRemoteDirectory('/root', 'a b'), '/root/a b');
  assert.equal(parentRemoteDirectory('/srv/a'), '/srv');
  for (const value of ['../x', 'bad/name', 'bad\nname']) {
    assert.throws(() => joinRemoteDirectory('/srv', value), /Invalid/);
  }
});

test('local browser lists files and moving refuses overwrite', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scp-browser-'));
  try {
    fs.mkdirSync(path.join(dir, 'folder'));
    fs.writeFileSync(path.join(dir, 'source.txt'), 'data');
    fs.writeFileSync(path.join(dir, 'exists.txt'), 'data');
    const listing = await listLocalDirectory(dir);
    assert.deepEqual(listing.entries.map(e => e.name), ['folder', 'exists.txt', 'source.txt']);
    assert.equal(listing.entries.find(e => e.name === 'source.txt').size, 4);
    assert.ok(listing.entries.find(e => e.name === 'source.txt').modifiedAt > 0);
    await assert.rejects(moveLocalEntry(path.join(dir, 'source.txt'), path.join(dir, 'exists.txt')), /already exists/);
    await moveLocalEntry(path.join(dir, 'source.txt'), path.join(dir, 'new name.txt'));
    assert.equal(fs.readFileSync(path.join(dir, 'new name.txt'), 'utf8'), 'data');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('new directory command uses safely quoted remote path', () => {
  const browser = require('../src/scp-browser');
  const command = browser.buildMkdirCommand({ host: 'server', username: 'u' }, "/home/u/it's here");
  assert.equal(command.executable, 'ssh');
  assert.equal(command.args.at(-1).startsWith('mkdir -- '), true);
  assert.ok(command.args.includes('-T'));
  assert.throws(() => browser.buildMkdirCommand({ host: 'server' }, 'relative'), /absolute/);
});

test('new local directory refuses overwrites', async () => {
  const browser = require('../src/scp-browser');
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'scp-folder-'));
  try {
    const destination = path.join(parent, 'new folder');
    await browser.createLocalDirectory(destination);
    assert.ok(fs.statSync(destination).isDirectory());
    await assert.rejects(browser.createLocalDirectory(destination), /EEXIST/);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('local child paths stay within the selected directory', () => {
  const { localChildPath } = require('../src/scp-browser');
  assert.equal(typeof localChildPath, 'function');
  const directory = path.resolve('chosen-directory');
  assert.equal(localChildPath(directory, 'a file.txt'), path.join(directory, 'a file.txt'));
  for (const name of ['', '.', '..', '../outside', '..\\outside', 'a/b', 'a\\b', 'bad\nname', 'bad\0name']) {
    assert.throws(() => localChildPath(directory, name), /invalid|name|path|outside|separator/i, name);
  }
});

test('local child paths reject Windows device names and alternate path spellings', {
  skip: process.platform !== 'win32',
}, () => {
  const { localChildPath } = require('../src/scp-browser');
  assert.equal(typeof localChildPath, 'function');
  const directory = path.resolve('chosen-directory');
  for (const name of ['CON', 'nul.txt', 'AUX', 'COM1.log', 'LPT9', 'file:stream', 'name.', 'name ']) {
    assert.throws(() => localChildPath(directory, name), /invalid|name|path|reserved|Windows/i, name);
  }
});

const posixShell = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'bin', 'bash.exe')
  : '/bin/sh';

test('remote move propagates refusal from the real POSIX command', {
  skip: !fs.existsSync(posixShell) && 'A local POSIX shell is unavailable',
}, async () => {
  const { spawn } = require('node:child_process');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'scp-move-command-'));
  const source = path.join(directory, "source's file.txt");
  const existing = path.join(directory, 'existing file.txt');
  const moved = path.join(directory, 'new name.txt');
  const remotePath = value => process.platform === 'win32'
    ? '/' + value[0].toLowerCase() + value.slice(2).replace(/\\/g, '/') : value;
  const localTransport = {
    spawn(executable, args, options) {
      assert.equal(executable, 'ssh');
      // Execute the exact remote command locally; no SSH connection is opened.
      return spawn(posixShell, ['-c', args.at(-1)], options);
    },
  };
  try {
    fs.writeFileSync(source, 'source bytes');
    fs.writeFileSync(existing, 'destination bytes');
    await assert.rejects(
      moveRemoteEntry(host, remotePath(source), remotePath(existing), localTransport),
      /Destination already exists/,
    );
    assert.equal(fs.readFileSync(source, 'utf8'), 'source bytes');
    assert.equal(fs.readFileSync(existing, 'utf8'), 'destination bytes');
    await moveRemoteEntry(host, remotePath(source), remotePath(moved), localTransport);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(moved, 'utf8'), 'source bytes');
    await assert.rejects(
      moveRemoteEntry(host, remotePath(source), remotePath(path.join(directory, 'missing-target')), localTransport),
      /failed|cannot stat|No such file/i,
    );
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('scp-move-command-'));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


// Exercise the real component lifecycle with fake transports, without starting Angular or SSH.
function transferBrowserHarness(overrides = {}) {
  const ts = require('typescript');
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const filename = path.resolve(__dirname, '../src/scp-browser.component.ts');
  const localRequire = createRequire(filename);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, setInterval, clearInterval, clearTimeout, AbortController,
    window: { confirm: () => true },
    require: name => {
      if (name === '@angular/core') return { Component: () => target => target, HostListener: () => () => {} };
      if (name === '@ng-bootstrap/ng-bootstrap' || name === 'tabby-core' || name === './scp-dialog.component') return {};
      if (name === './scp-session' || name === './scp-core') return { ...localRequire(name), ...overrides };
      return localRequire(name);
    },
  }, { filename });
  const component = new exports.ScpBrowserComponent({ run: fn => fn(), runOutsideAngular: fn => fn() }, {}, {});
  component.refreshLocal = component.refreshRemote = async () => {};
  component.requireSessionTab = () => ({});
  component.host = 'test-host';
  return component;
}

const transferFixture = { name: 'data.bin', path: '/source/data.bin', isDirectory: false, isSymbolicLink: false, size: 10 };

test('successful session upload refreshes the remote directory and displays the uploaded file', async () => {
  const requests = [];
  const uploaded = { ...transferFixture, path: '/target/data.bin' };
  const component = transferBrowserHarness({
    uploadSessionEntry: async () => {},
    listSessionDirectory: async (_tab, directory) => {
      requests.push(directory);
      return { directory, entries: [uploaded] };
    },
  });
  // Use the real refresh method so this covers the transfer-to-listing boundary.
  delete component.refreshRemote;
  component.boundTab = {};
  component.remoteDirectory = '/target';
  try {
    await component.copyEntryOverSession(true, transferFixture, '/source/data.bin', '/target/data.bin');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['/target']);
    assert.equal(component.displayedRemoteEntries[0].path, '/target/data.bin');
    assert.equal(component.status, 'Upload completed');
    assert.equal(component.remoteError, '');
    assert.equal(component.loadingRemote, false);
  } finally { component.ngOnDestroy(); }
});

test('post-upload listing failure remains visible without marking the successful upload as failed', async () => {
  const component = transferBrowserHarness({
    uploadSessionEntry: async () => {},
    listSessionDirectory: async () => { throw new Error('find: Permission denied'); },
  });
  delete component.refreshRemote;
  component.boundTab = {};
  try {
    await component.copyEntryOverSession(true, transferFixture, '/source/data.bin', '/target/data.bin');
    await new Promise(resolve => setImmediate(resolve));
    assert.match(component.remoteError, /Permission denied/);
    assert.equal(component.status, 'Upload completed');
    assert.equal(component.transfers[0].state, 'completed');
    assert.equal(component.loadingRemote, false);
  } finally { component.ngOnDestroy(); }
});

test('successful session download refreshes the local destination directory', async () => {
  const component = transferBrowserHarness({ downloadSessionEntry: async () => {} });
  const requests = [];
  const refreshLocal = Object.getPrototypeOf(component).refreshLocal.bind(component);
  component.localDirectory = __dirname;
  component.refreshLocal = () => {
    const request = refreshLocal();
    requests.push(request);
    return request;
  };
  try {
    await component.copyEntryOverSession(false, transferFixture, '/remote/data.bin', path.join(__dirname, 'data.bin'));
    await Promise.all(requests);
    assert.equal(requests.length, 1);
    assert.ok(component.displayedLocalEntries.some(entry => entry.name === 'scp-browser.test.js'));
    assert.equal(component.status, 'Download completed');
    assert.equal(component.transfers[0].state, 'completed');
    assert.equal(component.localError, '');
    assert.equal(component.loadingLocal, false);
  } finally { component.ngOnDestroy(); }
});

test('transfer history waits for final success and retains late failures', async () => {
  let complete;
  let progress;
  const component = transferBrowserHarness({
    uploadSessionEntry: (_tab, _source, _destination, options) => {
      progress = options.onProgress;
      return new Promise((resolve, reject) => { complete = { resolve, reject }; });
    },
  });
  try {
    let pending = component.copyEntryOverSession(true, transferFixture, '/source/data.bin', '/target/data.bin');
    progress(10, 10);
    const failed = component.transfers[0];
    assert.equal(failed.state, 'active');
    assert.equal(component.transferFigure(failed), 'Finishing…');
    assert.equal(component.transferPercent(failed), 99);
    complete.reject(new Error('Disk full during final acknowledgement'));
    await pending;
    assert.equal(failed.state, 'failed');
    assert.match(component.transferTitle(failed), /Disk full/);
    assert.equal(component.transferTimer, null);

    pending = component.copyEntryOverSession(true, transferFixture, '/source/data.bin', '/target/data.bin');
    progress(10, 10);
    complete.resolve();
    await pending;
    assert.equal(component.transfers[0].state, 'completed');
    assert.equal(component.transferPercent(component.transfers[0]), 100);
    assert.equal(component.transfers.length, 2);
    assert.equal(component.busy, false);
    assert.equal(component.transferTimer, null);
  } finally { component.ngOnDestroy(); }
});

test('transfer history clears only finished rows and waits for cancellation to settle', async () => {
  let rejectTransfer;
  let signal;
  const component = transferBrowserHarness({
    downloadSessionEntry: (_tab, _source, _destination, options) => {
      signal = options.signal;
      options.onProgress(5);
      return new Promise((_resolve, reject) => { rejectTransfer = reject; });
    },
  });
  try {
    const finished = component.beginTransfer('upload', transferFixture, '/source', '/target');
    component.finishTransfer(finished, 'completed');
    const pending = component.copyEntryOverSession(false, transferFixture, '/remote/data.bin', '/local/data.bin');
    const active = component.transfers[0];
    assert.equal(component.transferPercent(active), null, 'Do not infer a total from stale listing size');
    component.removeTransfer(active);
    component.clearFinishedTransfers();
    assert.equal(component.transfers.length, 1);
    assert.equal(component.transfers[0], active);
    assert.equal(signal.aborted, false, 'Clearing history must not cancel an active transfer');
    component.cancel();
    assert.equal(signal.aborted, true);
    assert.equal(active.state, 'active');
    assert.equal(component.transferFigure(active), 'Cancelling…');
    rejectTransfer(new Error('Transfer cancelled'));
    await pending;
    assert.equal(active.state, 'cancelled');
    assert.equal(component.error, '');
    assert.equal(component.transferTimer, null);
    component.clearFinishedTransfers();
    assert.equal(component.transfers.length, 0);
  } finally { component.ngOnDestroy(); }
});

test('manual SCP history handles success, cancellation and synchronous start failures', async () => {
  let resolveTransfer;
  let failStart = false;
  const component = transferBrowserHarness({
    startScpTransfer: () => {
      if (failStart) throw new Error('Invalid SCP configuration');
      return { completed: new Promise(resolve => { resolveTransfer = resolve; }), cancel: () => true };
    },
  });
  try {
    component.copyEntry('upload', transferFixture, '/target');
    assert.equal(component.transferPercent(component.transfers[0]), null);
    resolveTransfer({ ok: true, cancelled: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(component.transfers[0].state, 'completed');

    component.copyEntry('upload', transferFixture, '/target');
    resolveTransfer({ ok: false, cancelled: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(component.transfers[0].state, 'cancelled');
    assert.equal(component.error, '');

    failStart = true;
    component.copyEntry('upload', transferFixture, '/target');
    assert.equal(component.transfers[0].state, 'failed');
    assert.match(component.transfers[0].error, /Invalid SCP/);
    assert.equal(component.busy, false);
    assert.equal(component.transferTimer, null);
  } finally { component.ngOnDestroy(); }
});

test('transfer history is bounded, freezes elapsed time and stops its timer on destruction', () => {
  const component = transferBrowserHarness();
  try {
    for (let i = 0; i < 55; i++) {
      const row = component.beginTransfer('upload', transferFixture, '/source', '/target');
      component.finishTransfer(row, 'completed');
    }
    assert.equal(component.transfers.length, 50);
    const row = component.transfers[0];
    row.finishedAt = row.startedAt + 65000;
    component.transferClock = row.startedAt + 180000;
    assert.equal(component.transferDuration(row), '1:05');
    component.beginTransfer('upload', transferFixture, '/source', '/target');
    assert.notEqual(component.transferTimer, null);
  } finally { component.ngOnDestroy(); }
  assert.equal(component.transferTimer, null);
});
