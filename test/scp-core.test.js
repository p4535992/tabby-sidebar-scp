'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  buildScpCommand, checkLocalPaths, parsePort, quoteRemotePath,
  startScpTransfer, ScpValidationError,
} = require('../src/scp-core');

const input = (overrides = {}) => ({
  direction: 'upload',
  host: 'server-in-ssh-config',
  username: 'deploy',
  port: 2222,
  localPath: '/tmp/a file.txt',
  remotePath: '/home/deploy/a file.txt',
  ...overrides,
});

function fakeFileSystem() {
  return { statSync: () => ({ isFile: () => true, isDirectory: () => false }) };
}

test('forces legacy SCP and creates argv, not a shell command', () => {
  const command = buildScpCommand(input());
  assert.equal(command.executable, 'scp');
  assert.deepEqual(command.args.slice(0, 8), [
    '-O', '-B', '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15',
  ]);
  assert.deepEqual(command.args.slice(-2), [
    path.resolve('/tmp/a file.txt'),
    "deploy@server-in-ssh-config:'/home/deploy/a file.txt'",
  ]);
  assert.ok(command.args.includes('-P'));
  assert.ok(!command.args.includes('-T'), 'strict remote filename checking must remain enabled');
});

test('quotes apostrophes and shell metacharacters in remote paths', () => {
  const evil = "/home/u/it's $(touch /tmp/boom); *.txt";
  const quoted = quoteRemotePath(evil);
  assert.equal(quoted, "'/home/u/it'\\''s $(touch /tmp/boom); *.txt'");
  const command = buildScpCommand(input({ remotePath: evil }));
  assert.equal(command.args.at(-1), `deploy@server-in-ssh-config:${quoted}`);
});

test('download places remote operand first', () => {
  const command = buildScpCommand(input({ direction: 'download', recursive: true, allowUnverifiedRemoteNames: true }));
  assert.deepEqual(command.args.slice(-2), [
    "deploy@server-in-ssh-config:'/home/deploy/a file.txt'",
    path.resolve('/tmp/a file.txt'),
  ]);
  assert.ok(command.args.includes('-r'));
  assert.ok(command.args.includes('-T'));
});

test('simple remote downloads retain strict filename validation', () => {
  const command = buildScpCommand(input({ direction: 'download', remotePath: '/home/deploy/file.txt' }));
  assert.equal(command.args.at(-2), 'deploy@server-in-ssh-config:/home/deploy/file.txt');
  assert.ok(!command.args.includes('-T'));
});

test('complex remote downloads require explicit opt-in', () => {
  assert.throws(() => buildScpCommand(input({ direction: 'download', remotePath: '/home/deploy/a file.txt' })), /explicit opt-in/);
});

test('rejects injection in endpoints and invalid fields', () => {
  for (const host of ['-oProxyCommand=evil', 'a;touch /tmp/pwn', 'host name', 'user@host', 'host:22']) {
    assert.throws(() => buildScpCommand(input({ host })), ScpValidationError);
  }
  assert.throws(() => buildScpCommand(input({ username: 'root;id' })), ScpValidationError);
  assert.throws(() => buildScpCommand(input({ remotePath: 'relative/path' })), ScpValidationError);
  assert.throws(() => buildScpCommand(input({ remotePath: '/tmp/foo\nbar' })), ScpValidationError);
  assert.throws(() => buildScpCommand(input({ direction: 'delete' })), ScpValidationError);
});

test('supports bracketed IPv6 addresses, identity and optional flags', () => {
  const command = buildScpCommand(input({
    host: '[2001:db8::20]', identityFile: '~/.ssh/special key',
    compress: true, preserveTimes: true,
  }));
  assert.equal(command.args.at(-1), "deploy@[2001:db8::20]:'/home/deploy/a file.txt'");
  assert.ok(command.args.includes(path.join(os.homedir(), '.ssh/special key')));
  assert.ok(command.args.includes('-C'));
  assert.ok(command.args.includes('-p'));
});

test('validates port range and allows blank port to defer to ssh config', () => {
  assert.equal(parsePort('2222'), 2222);
  for (const port of ['-1', '0', '65536', '1;id', '1.5', 'abc']) {
    assert.throws(() => parsePort(port), ScpValidationError);
  }
  assert.equal(parsePort(''), null);
  assert.ok(!buildScpCommand(input({port: ''})).args.includes('-P'));
});

test('checks local sources and missing download destination parent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-scp-test-'));
  try {
    const sourceDir = path.join(tmp, 'directory');
    const sourceFile = path.join(tmp, 'file.txt');
    fs.mkdirSync(sourceDir);
    fs.writeFileSync(sourceFile, 'x');
    const uploadFile = input({localPath: sourceFile});
    checkLocalPaths(uploadFile, buildScpCommand(uploadFile));
    const uploadDir = input({localPath: sourceDir});
    assert.throws(() => checkLocalPaths(uploadDir, buildScpCommand(uploadDir)), /recursive/);
    const download = input({direction: 'download', remotePath: '/tmp/file.txt', localPath: path.join(tmp,'download.txt')});
    checkLocalPaths(download, buildScpCommand(download));
    const badDownload = input({direction: 'download', remotePath: '/tmp/file.txt', localPath: path.join(tmp,'missing','file.txt')});
    assert.throws(() => checkLocalPaths(badDownload, buildScpCommand(badDownload)), /parent/);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('start spawns without a shell, reports output and completion', async () => {
  let received;
  const output = [];
  const fakeSpawn = (executable, args, options) => {
    received = {executable, args, options};
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => {
      child.stderr.write('copying...');
      child.emit('close', 0, null);
    });
    return child;
  };
  const task = startScpTransfer(input(), (chunk, stream) => output.push([stream, chunk]), {
    spawn: fakeSpawn, fs: fakeFileSystem(),
  });
  const result = await task.completed;
  assert.equal(received.executable, 'scp');
  assert.equal(received.options.shell, false);
  assert.equal(result.ok, true);
  assert.deepEqual(output, [['stderr', 'copying...']]);
  assert.equal(task.cancel(), false);
});

test('can cancel an in-flight transfer', async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      setImmediate(() => child.emit('close', null, 'SIGTERM'));
      return true;
    };
    return child;
  };
  const task = startScpTransfer(input(), () => {}, {spawn: fakeSpawn, fs: fakeFileSystem()});
  assert.equal(task.cancel(), true);
  const result = await task.completed;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
});


test('session upload sends EOF after the final ACK and completes', async () => {
  const { uploadSessionEntry } = require('../src/scp-session');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-scp-session-'));
  const source = path.join(tmp, 'payload.bin');
  const payload = Buffer.from([1, 0, 2, 255]);
  const events = new EventEmitter();
  const received = [];
  const unexpected = [];
  let phase = 'header';
  let remaining = 0;
  let eofCalls = 0;
  let timer;
  const observable = event => ({
    subscribe(next) {
      events.on(event, next);
      return { unsubscribe: () => events.off(event, next) };
    },
  });
  const ack = () => events.emit('data', Buffer.from([0]));
  const channel = {
    data$: observable('data'),
    extendedData$: observable('stderr'),
    eof$: observable('eof'),
    closed$: observable('closed'),
    async requestExec(command) {
      assert.equal(command, "scp -t '/remote path'");
      ack();
    },
    async write(data) {
      const chunk = Buffer.from(data);
      if (phase === 'header') {
        const record = /^C[0-7]{4} (\d+) payload\.bin\n$/.exec(chunk.toString('utf8'));
        assert.ok(record, 'expected a valid SCP file header');
        remaining = Number(record[1]);
        assert.equal(remaining, payload.length);
        phase = remaining ? 'payload' : 'trailer';
        ack();
      } else if (phase === 'payload') {
        assert.ok(chunk.length <= remaining, 'payload exceeds declared size');
        received.push(chunk);
        remaining -= chunk.length;
        if (remaining === 0) phase = 'trailer';
      } else if (phase === 'trailer') {
        assert.deepEqual(chunk, Buffer.from([0]));
        phase = 'await-eof';
        ack();
      } else {
        // More input is not EOF: the sink keeps waiting for another record.
        unexpected.push(chunk);
      }
    },
    async eof() {
      eofCalls += 1;
      assert.equal(phase, 'await-eof', 'EOF must follow the file ACK');
      assert.equal(unexpected.length, 0, 'unexpected bytes after the file trailer');
      events.emit('eof');
      events.emit('closed');
    },
    async close() {},
  };
  const tab = {
    sshSession: {
      ssh: {
        async openSessionChannel() { return channel; },
        async activateChannel(opened) { return opened; },
      },
    },
  };
  try {
    fs.writeFileSync(source, payload);
    await Promise.race([
      uploadSessionEntry(tab, source, '/remote path/payload.bin'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Upload did not complete: expected SSH EOF')), 1500);
      }),
    ]);
    assert.equal(eofCalls, 1);
    assert.deepEqual(Buffer.concat(received), payload);
  } finally {
    clearTimeout(timer);
    events.emit('closed');
    assert.equal(path.dirname(path.resolve(tmp)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(tmp).startsWith('tabby-scp-session-'));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const { uploadSessionEntry, downloadSessionEntry } = require('../src/scp-session');

function sessionPeer(handlers = {}) {
  const events = new EventEmitter();
  const observable = event => ({
    subscribe(next) {
      events.on(event, next);
      return { unsubscribe: () => events.off(event, next) };
    },
  });
  const peer = {
    commands: [], writes: [], closeCalls: 0,
    send(data) { events.emit('data', Buffer.from(data)); },
    stderr(data) { events.emit('stderr', [1, Buffer.from(data)]); },
    finish() { events.emit('eof'); events.emit('closed'); },
    get subscriptionCount() { return events.eventNames().reduce((count, event) => count + events.listenerCount(event), 0); },
  };
  const channel = {
    data$: observable('data'), extendedData$: observable('stderr'),
    eof$: observable('eof'), closed$: observable('closed'),
    async requestExec(command) {
      peer.commands.push(command);
      if (handlers.exec) await handlers.exec(peer);
    },
    async write(data) {
      peer.writes.push(Buffer.from(data));
      if (handlers.write) await handlers.write(peer, Buffer.from(data));
    },
    async eof() {
      if (handlers.eof) await handlers.eof(peer);
      else peer.finish();
    },
    async close() {
      // Deliberately do not emit closed: cancellation cannot rely on the peer.
      peer.closeCalls += 1;
    },
  };
  peer.tab = { sshSession: { ssh: {
    async openSessionChannel() { return channel; },
    async activateChannel(opened) { return opened; },
  } } };
  return peer;
}

function sessionDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-scp-regression-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('tabby-scp-regression-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

async function boundedSession(operation, peer) {
  let timer;
  try {
    await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Session operation timed out')), 1500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    peer.finish();
    // Settle the original operation before removing its temporary files.
    await operation.catch(() => {});
  }
}

function downloadPeer(frames) {
  let index = 0;
  return sessionPeer({
    write(peer, data) {
      assert.deepEqual(data, Buffer.from([0]));
      assert.ok(index < frames.length, 'unexpected extra acknowledgement');
      const frame = frames[index++];
      if (frame === null) peer.finish();
      else {
        peer.send(typeof frame === 'string' ? frame : frame.data);
        if (typeof frame !== 'string' && frame.end) peer.finish();
      }
    },
  });
}

for (const immediateClose of [false, true]) {
  test('session listing retains early output with ' + (immediateClose ? 'immediate' : 'delayed') + ' close', async () => {
    const { listSessionDirectory } = require('../src/scp-session');
    const peer = sessionPeer({
      exec(remote) {
        remote.send('d\tetc\t4096\t1700000000\t755\0f\tuploaded.txt\t4\t1700000000\t644\0');
        if (immediateClose) remote.finish();
        else setImmediate(() => remote.finish());
      },
    });
    await boundedSession(listSessionDirectory(peer.tab, '/').then(listing => {
      assert.deepEqual(listing.entries.map(entry => entry.path), ['/etc', '/uploaded.txt']);
    }), peer);
    assert.equal(peer.subscriptionCount, 0);
    assert.equal(peer.closeCalls, 1);
  });
}

test('session listing completes when an empty directory closes during exec', async () => {
  const { listSessionDirectory } = require('../src/scp-session');
  const peer = sessionPeer({ exec(remote) { remote.finish(); } });
  await boundedSession(listSessionDirectory(peer.tab, '/empty').then(listing => {
    assert.deepEqual(listing.entries, []);
  }), peer);
  assert.equal(peer.subscriptionCount, 0);
});

test('session listing reports stderr received during exec instead of an empty directory', async () => {
  const { listSessionDirectory } = require('../src/scp-session');
  const peer = sessionPeer({
    exec(remote) {
      remote.stderr('find: /restricted: Permission denied');
      remote.finish();
    },
  });
  await assert.rejects(boundedSession(listSessionDirectory(peer.tab, '/restricted'), peer), /Permission denied/);
  assert.equal(peer.subscriptionCount, 0);
});

test('session listing enforces its output limit on data received during exec', async () => {
  const { listSessionDirectory } = require('../src/scp-session');
  const peer = sessionPeer({
    exec(remote) {
      remote.send(Buffer.alloc(2 * 1024 * 1024 + 1));
      remote.finish();
    },
  });
  await assert.rejects(boundedSession(listSessionDirectory(peer.tab, '/large'), peer), /too large/);
  assert.equal(peer.subscriptionCount, 0);
  assert.equal(peer.closeCalls, 1);
});

test('session exec rejection removes subscriptions and closes only its channel', async () => {
  const { listSessionDirectory } = require('../src/scp-session');
  const peer = sessionPeer({ exec() { throw new Error('Exec rejected'); } });
  await assert.rejects(boundedSession(listSessionDirectory(peer.tab, '/'), peer), /Exec rejected/);
  assert.equal(peer.subscriptionCount, 0);
  assert.equal(peer.closeCalls, 1);
});

for (const [operation, args] of [
  ['createSessionDirectory', ['/new-folder']],
  ['moveSessionEntry', ['/source', '/destination']],
]) {
  for (const denied of [false, true]) {
    test(operation + ' retains immediate ' + (denied ? 'errors' : 'completion'), async () => {
      const peer = sessionPeer({
        exec(remote) {
          if (denied) remote.stderr('Permission denied');
          remote.finish();
        },
      });
      const pending = boundedSession(require('../src/scp-session')[operation](peer.tab, ...args), peer);
      if (denied) await assert.rejects(pending, /Permission denied/);
      else await pending;
      assert.equal(peer.subscriptionCount, 0);
      assert.equal(peer.closeCalls, 1);
    });
  }
}

test('session download completes on EOF after the final file acknowledgement', async t => {
  const directory = sessionDirectory(t);
  const target = path.join(directory, 'download.txt');
  const peer = downloadPeer(['C0644 7 source.txt\n', 'payload\0', null]);
  await boundedSession(downloadSessionEntry(peer.tab, '/source.txt', target), peer);
  assert.equal(fs.readFileSync(target, 'utf8'), 'payload');
});

test('session download fails promptly when the server closes during exec', async t => {
  const directory = sessionDirectory(t);
  const target = path.join(directory, 'missing.txt');
  const peer = sessionPeer({
    exec(remote) {
      remote.stderr('scp: /missing.txt: No such file or directory');
      remote.finish();
    },
  });
  await assert.rejects(
    boundedSession(downloadSessionEntry(peer.tab, '/missing.txt', target), peer),
    /SSH channel closed before the operation completed/,
  );
  assert.equal(fs.existsSync(target), false);
  assert.equal(peer.subscriptionCount, 0);
  assert.equal(peer.closeCalls, 1);
});

test('session recursive download completes after the directory end and EOF', async t => {
  const directory = sessionDirectory(t);
  const target = path.join(directory, 'download');
  const peer = downloadPeer([
    'D0755 0 source\n', 'C0644 7 nested.txt\n', 'payload\0', 'E\n', null,
  ]);
  await boundedSession(
    downloadSessionEntry(peer.tab, '/source', target, { recursive: true }), peer,
  );
  assert.equal(fs.readFileSync(path.join(target, 'nested.txt'), 'utf8'), 'payload');
});

for (const [description, frames, options] of [
  ['before any entry', [null], {}],
  ['inside a header', [{ data: 'C0644 7 source', end: true }], {}],
  ['inside a payload', ['C0644 7 source.txt\n', { data: 'pay', end: true }], {}],
  ['before the file trailer', ['C0644 7 source.txt\n', { data: 'payload', end: true }], {}],
  ['inside a directory without its end record', ['D0755 0 source\n', null], { recursive: true }],
]) {
  test('session download rejects EOF ' + description, async t => {
    const directory = sessionDirectory(t);
    const peer = downloadPeer(frames);
    await assert.rejects(
      boundedSession(downloadSessionEntry(peer.tab, '/source', path.join(directory, 'target'), options), peer),
      /closed|EOF|incomplete|end|entry/i,
    );
  });
}

test('session download refuses a second top-level file without overwriting the first', async t => {
  const directory = sessionDirectory(t);
  const target = path.join(directory, 'download.txt');
  const peer = downloadPeer([
    'C0644 5 first.txt\n', 'first\0', 'C0644 6 second.txt\n', 'second\0', null,
  ]);
  await assert.rejects(
    boundedSession(downloadSessionEntry(peer.tab, '/first.txt', target), peer),
    /unexpected|extra|multiple|entry|file/i,
  );
  assert.equal(fs.readFileSync(target, 'utf8'), 'first');
});

test('session recursive download refuses backslash traversal records', async t => {
  const directory = sessionDirectory(t);
  const target = path.join(directory, 'download');
  const peer = downloadPeer([
    'D0755 0 source\n', 'C0644 7 ..\\outside.txt\n', 'payload\0', 'E\n', null,
  ]);
  await assert.rejects(
    boundedSession(downloadSessionEntry(peer.tab, '/source', target, { recursive: true }), peer),
    /invalid|name|path|outside|separator/i,
  );
  assert.equal(fs.existsSync(path.join(directory, 'outside.txt')), false);
  assert.equal(fs.existsSync(path.join(target, '..\\outside.txt')), false);
});

test('session recursive download refuses existing directory symlinks', async t => {
  const directory = sessionDirectory(t);
  const target = path.join(directory, 'download');
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(target);
  fs.mkdirSync(outside);
  try {
    fs.symlinkSync(outside, path.join(target, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) {
      t.skip('Directory symlinks are unavailable: ' + error.code);
      return;
    }
    throw error;
  }
  const peer = downloadPeer([
    'D0755 0 source\n', 'D0755 0 linked\n', 'C0644 7 outside.txt\n',
    'payload\0', 'E\n', 'E\n', null,
  ]);
  await assert.rejects(
    boundedSession(downloadSessionEntry(peer.tab, '/source', target, { recursive: true }), peer),
    /symbolic|symlink|link|outside/i,
  );
  assert.equal(fs.existsSync(path.join(outside, 'outside.txt')), false);
});

test('session directory upload enables recursive mode on the SCP sink', async t => {
  const directory = sessionDirectory(t);
  const source = path.join(directory, 'source');
  fs.mkdirSync(source);
  const peer = sessionPeer({
    exec(remote) { setImmediate(() => remote.send([0])); },
    write(remote) { remote.send([0]); },
  });
  await boundedSession(uploadSessionEntry(peer.tab, source, '/target/source', { recursive: true }), peer);
  assert.match(peer.commands[0], /^scp -t -r /);
  assert.match(peer.writes[0].toString(), /^D[0-7]{4} 0 source\n$/);
  assert.equal(peer.writes.at(-1).toString(), 'E\n');
});

test('session directory upload requires explicit recursive mode', async t => {
  const directory = sessionDirectory(t);
  const source = path.join(directory, 'source');
  fs.mkdirSync(source);
  const peer = sessionPeer({
    exec(remote) { setImmediate(() => remote.send([0])); },
    write(remote) { remote.send([0]); },
  });
  await assert.rejects(
    boundedSession(uploadSessionEntry(peer.tab, source, '/target/source'), peer),
    /recursive/i,
  );
});

test('session cancellation interrupts an upload waiting for its initial acknowledgement', async t => {
  const directory = sessionDirectory(t);
  const source = path.join(directory, 'source.txt');
  fs.writeFileSync(source, '');
  const controller = new AbortController();
  const peer = sessionPeer({
    exec() { setImmediate(() => controller.abort()); },
  });
  await assert.rejects(
    boundedSession(uploadSessionEntry(peer.tab, source, '/target/source.txt', { signal: controller.signal }), peer),
    /cancel|abort/i,
  );
  assert.ok(peer.closeCalls > 0, 'cancellation must close the channel');
});

test('session cancellation interrupts waiting for the peer to close after upload', async t => {
  const directory = sessionDirectory(t);
  const source = path.join(directory, 'source.txt');
  fs.writeFileSync(source, '');
  const controller = new AbortController();
  const peer = sessionPeer({
    exec(remote) { setImmediate(() => remote.send([0])); },
    write(remote) { remote.send([0]); },
    eof() { setImmediate(() => controller.abort()); },
  });
  await assert.rejects(
    boundedSession(uploadSessionEntry(peer.tab, source, '/target/source.txt', { signal: controller.signal }), peer),
    /cancel|abort/i,
  );
  assert.ok(peer.closeCalls > 0, 'cancellation must close the channel without a peer response');
});

test('session cancellation interrupts a download waiting for payload bytes', async t => {
  const directory = sessionDirectory(t);
  const controller = new AbortController();
  const peer = sessionPeer({
    write(remote) {
      if (remote.writes.length === 1) remote.send('C0644 7 source.txt\n');
      else setImmediate(() => controller.abort());
    },
  });
  await assert.rejects(
    boundedSession(downloadSessionEntry(peer.tab, '/source.txt', path.join(directory, 'target.txt'), {
      signal: controller.signal,
    }), peer),
    /cancel|abort/i,
  );
  assert.ok(peer.closeCalls > 0, 'cancellation must close the channel');
});

test('session cancellation closes a channel that finishes opening after abort', async () => {
  const { openExecChannel } = require('../src/scp-session');
  const peer = sessionPeer();
  const client = peer.tab.sshSession.ssh;
  const channel = await client.openSessionChannel();
  let finishOpening;
  client.openSessionChannel = () => new Promise(resolve => { finishOpening = resolve; });
  const controller = new AbortController();
  const operation = openExecChannel(peer.tab, 'scp -f /source', controller.signal);
  controller.abort();
  const late = new Promise(resolve => setImmediate(() => { finishOpening(channel); resolve(); }));
  await assert.rejects(boundedSession(operation, peer), /cancel|abort/i);
  await late;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peer.commands.length, 0, 'aborted setup must not execute a remote command');
  assert.equal(peer.closeCalls, 1, 'a late channel must be closed');
});

test('session cancellation interrupts a pending exec request', async () => {
  const { openExecChannel } = require('../src/scp-session');
  const controller = new AbortController();
  let finishExec;
  let timer;
  const peer = sessionPeer({
    exec() {
      setImmediate(() => controller.abort());
      return new Promise(resolve => { finishExec = resolve; });
    },
  });
  const operation = openExecChannel(peer.tab, 'scp -f /source', controller.signal);
  try {
    await assert.rejects(Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Exec request did not stop')), 1500);
      }),
    ]), /cancel|abort/i);
    assert.equal(peer.closeCalls, 1);
    assert.equal(peer.subscriptionCount, 0);
  } finally {
    clearTimeout(timer);
    finishExec?.();
    await operation.catch(() => {});
    peer.finish();
  }
});

test('session upload rejects SCP code 1 in the final acknowledgement without a warning callback', async t => {
  const directory = sessionDirectory(t);
  const source = path.join(directory, 'source.txt');
  const payload = Buffer.from('payload');
  fs.writeFileSync(source, payload);
  const peer = sessionPeer({
    exec(remote) { setImmediate(() => remote.send([0])); },
    write(remote, data) {
      if (remote.writes.length === 1) {
        assert.match(data.toString(), /^C[0-7]{4} 7 source.txt\n$/);
        remote.send([0]);
      } else if (remote.writes.length === 2) {
        assert.deepEqual(data, payload);
      } else {
        assert.equal(remote.writes.length, 3);
        assert.deepEqual(data, Buffer.from([0]));
        remote.send('\x01scp: source.txt: No space left on device\n');
      }
    },
  });
  await assert.rejects(
    boundedSession(uploadSessionEntry(peer.tab, source, '/target/source.txt'), peer),
    /No space left on device/,
  );
});

test('session recursive download rejects SCP code 1 for an unreadable child without a warning callback', async t => {
  const directory = sessionDirectory(t);
  const target = path.join(directory, 'download');
  const peer = downloadPeer([
    'D0755 0 source\n',
    '\x01scp: source/child.txt: Permission denied\nE\n',
    null,
  ]);
  await assert.rejects(
    boundedSession(downloadSessionEntry(peer.tab, '/source', target, { recursive: true }), peer),
    /Permission denied/,
  );
  assert.equal(fs.existsSync(path.join(target, 'child.txt')), false);
});
