import assert from 'node:assert'
import child_process from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { Writable } from 'node:stream'
import { describe, it, beforeEach } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'

describe('internal helper functions', () => {
  let plugin, connection
  beforeEach(() => {
    plugin = makePlugin('attachment', { register: false })
    // ensure tmp module is available for createTmp
    plugin.load_tmp_module()

    plugin.cfg = { timeout: 100, archive: { exts: { zip: true }, max_depth: 5 } }

    connection = makeConnection({ withTxn: true })
    connection.logdebug = () => {}
    connection.loginfo = () => {}
  })

  it('createTmp creates a temp file that is not kept open', async () => {
    if (!plugin) throw new Error('plugin missing')
    const t = await plugin.createTmp()
    assert.equal(t.fd, undefined)
    assert.ok(fs.existsSync(t.name))
    await new Promise((resolve) => t.remove(resolve))
  })

  it('timedOutSpawn resolves output and detects timeouts', async () => {
    const ctx = { timeouted: false, encrypted: false }
    // starting node on a busy CI runner can take more than the default 100ms
    plugin.cfg.timeout = 10_000
    const out = await plugin.timedOutSpawn(
      plugin,
      connection,
      process.execPath,
      ['-e', 'console.log("hello")'],
      { cwd: process.cwd(), env: process.env },
      null,
      ctx,
    )
    assert.ok(String(out).includes('hello'))

    // trigger timeout using sleep and very short timeout
    plugin.cfg.timeout = 1
    const ctx2 = { timeouted: false, encrypted: false }
    try {
      await plugin.timedOutSpawn(
        plugin,
        connection,
        process.execPath,
        ['-e', 'setTimeout(() => {}, 1000)'],
        { cwd: process.cwd(), env: process.env },
        null,
        ctx2,
      )
      throw new Error('expected timeout')
    } catch (e) {
      assert.ok(String(e).toLowerCase().includes('timed out') || ctx2.timeouted)
    }
  })

  it(
    'timedOutSpawn resolves after the piped file is fully written',
    { skip: process.platform === 'win32' && 'needs /bin/sh' },
    async () => {
      const name = path.join(os.tmpdir(), `att-pipe-${process.pid}-${Date.now()}`)
      const size = 30_000
      plugin.cfg.timeout = 10_000
      try {
        for (let i = 0; i < 10; i++) {
          const spawned = plugin.timedOutSpawn(
            plugin,
            connection,
            '/bin/sh',
            ['-c', `head -c ${size} /dev/zero`],
            {},
            fs.createWriteStream(name),
            {},
          )
          // let the child exit while the event loop is busy, so its exit and stdout race
          const until = Date.now() + 100
          while (Date.now() < until);
          await spawned
          assert.equal(fs.statSync(name).size, size)
        }
      } finally {
        fs.rmSync(name, { force: true })
      }
    },
  )

  const print = (code, ctx, ws) => {
    plugin.cfg.timeout = 10_000
    return plugin.timedOutSpawn(plugin, connection, process.execPath, ['-e', code], {}, ws, ctx)
  }
  const forever = `const b = Buffer.alloc(65536, 'a'); const w = () => { while (process.stdout.write(b)); process.stdout.once('drain', w) }; w()`
  const sink = (write) => new Writable({ write })

  it('timedOutSpawn stops a command whose output exceeds max_total_bytes', async () => {
    plugin.cfg.archive.max_total_bytes = 1_000_000
    const ctx = {}
    let written = 0
    const ws = sink((chunk, _enc, cb) => {
      written += chunk.length
      cb()
    })
    await assert.rejects(print(forever, ctx, ws))
    assert.ok(ctx.bytesExceeded)
    assert.ok(!ctx.timeouted)
    assert.ok(written < 3_000_000, `${written} bytes were written`)
  })

  it('timedOutSpawn stops a command whose output cannot be written', async () => {
    const ctx = {}
    const ws = sink((_chunk, _enc, cb) => cb(new Error('ENOSPC')))
    await assert.rejects(print(forever, ctx, ws))
    assert.equal(ctx.error.message, 'ENOSPC')
    assert.ok(!ctx.timeouted)
  })

  it('timedOutSpawn notes a write that fails after the command has ended', async () => {
    const ctx = {}
    const ws = sink((_chunk, _enc, cb) => setTimeout(cb, 500, new Error('ENOSPC')))
    await print('console.log("hi")', ctx, ws)
    assert.equal(ctx.error.message, 'ENOSPC')
  })

  it(
    'a crash of bsdtar is a failure, and keeps the names it listed',
    { skip: process.platform === 'win32' && 'has no signals' },
    async () => {
      const ctx = {}
      const crash = 'require("fs").writeSync(1, "evil.exe\\n"); process.kill(process.pid, "SIGKILL")'
      await assert.rejects(print(crash, ctx, null), { output: 'evil.exe\n' })
      assert.match(ctx.error.message, /SIGKILL/)
    },
  )

  it('timedOutSpawn waits for the piped file when the command fails', async () => {
    let written = false
    const ws = sink((_chunk, _enc, cb) => setTimeout(() => cb(null, (written = true)), 200))
    await assert.rejects(print('console.log("hi"); process.exitCode = 1', {}, ws), /error code: 1/)
    assert.ok(written)
  })

  it('timedOutSpawn has only the time that is left', async () => {
    const ctx = { deadline: Date.now() + 200 }
    const started = Date.now()
    await assert.rejects(print('setTimeout(() => {}, 9000)', ctx, null), /timed out/)
    assert.ok(ctx.timeouted)
    assert.ok(Date.now() - started < 5000)
  })

  for (const message of [
    'a.zip: Incorrect passphrase',
    'RAR encryption support unavailable.',
    'Encryption is not supported',
    'The archive header is encrypted, but currently not supported',
    'a.rar: Reading encrypted data is not currently supported',
    'Encrypted central directory is unsupported',
  ]) {
    it(`timedOutSpawn recognizes "${message}"`, async () => {
      const ctx = {}
      await print(`console.error(${JSON.stringify(message)})`, ctx, null)
      assert.equal(ctx.encrypted, true)
    })
  }

  it('timedOutSpawn does not take a file name for encryption', async () => {
    const ctx = {}
    await print('console.error("encrypted.zip: Truncated ZIP file")', ctx, null)
    assert.equal(ctx.encrypted, undefined)
  })

  it('timedOutSpawn stops an endless listing', async () => {
    plugin.cfg.archive.max_total_entries = 10
    const ctx = {}
    await assert.rejects(print(forever, ctx, null))
    assert.ok(ctx.entriesExceeded)
    assert.ok(!ctx.timeouted)
  })

  it('unarchive_recursive waits for other extractions when a tmp file cannot be created', async () => {
    plugin.cfg.timeout = 10_000
    plugin.listArchive = async () => ['a.zip', 'b.zip']
    let extracted = false
    plugin.unpackArchive = async (_p, _c, _in, file) => {
      if (file === 'a.zip') throw new Error('ENOSPC')
      await new Promise((resolve) => setTimeout(resolve, 50))
      extracted = true
    }
    let deleted_after
    plugin.deleteTempFiles = () => (deleted_after = extracted)
    await assert.rejects(
      plugin.unarchive_recursive(connection, '/dev/null', 'c.zip'),
      /archive extraction failed: ENOSPC/,
    )
    assert.ok(deleted_after)
  })

  describe('max_processes', () => {
    const wait = () => new Promise((resolve) => setTimeout(resolve, 5))
    let running, most, unpacked
    const busy = async () => {
      most = Math.max(most, ++running)
      await wait()
      running--
    }

    beforeEach(() => {
      running = most = unpacked = 0
      plugin.cfg.timeout = 10_000
      plugin.cfg.archive.max_processes = 3
      plugin.listArchive = async (_p, _c, in_file) => {
        await busy()
        return in_file === 'nested' ? ['a.txt'] : Array.from({ length: 10 }, (_, i) => `${i}.zip`)
      }
      plugin.unpackArchive = async () => {
        unpacked++
        await busy()
        return { name: 'nested' }
      }
    })

    it('limits all archives of a message together', async () => {
      const results = await Promise.all(
        ['a.zip', 'b.zip'].map((name) => plugin.unarchive_recursive(connection, name, name)),
      )
      assert.deepEqual(
        results.map((files) => files.length),
        [20, 20],
      )
      assert.equal(most, 3)
      assert.equal(connection.transaction.notes.attachment_totals.running, 0)
    })

    it('starts nothing that was waiting when the time ran out', async () => {
      plugin.cfg.timeout = 60
      const unpackArchive = plugin.unpackArchive
      plugin.unpackArchive = async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 100))
        return unpackArchive(...args)
      }
      await assert.rejects(plugin.unarchive_recursive(connection, 'a.zip', 'a.zip'), /timeouted/)
      assert.equal(unpacked, 3)
      assert.equal(connection.transaction.notes.attachment_totals.running, 0)
    })

    it('frees the place of a task that failed', async () => {
      plugin.unpackArchive = async () => {
        throw new Error('ENOSPC')
      }
      await assert.rejects(plugin.unarchive_recursive(connection, 'a.zip', 'a.zip'), /ENOSPC/)
      assert.equal(connection.transaction.notes.attachment_totals.running, 0)
    })
  })

  it('unarchive_recursive reports a failed write', async () => {
    plugin.listFiles = async (_p, _c, _f, _prefix, _depth, ctx) => {
      ctx.error = new Error('ENOSPC')
      return ['a.txt']
    }
    await assert.rejects(plugin.unarchive_recursive(connection, '/dev/null', 'a.zip'), {
      message: 'archive extraction failed: ENOSPC',
      files: ['a.txt'],
    })
  })

  it('unarchive_recursive shares the totals among the archives of a message', async () => {
    plugin.cfg.archive.max_total_entries = 3
    plugin.listArchive = async () => ['a', 'b']
    await plugin.unarchive_recursive(connection, '/dev/null', 'a.zip')
    await assert.rejects(
      plugin.unarchive_recursive(connection, '/dev/null', 'b.zip'),
      /archive total entries exceeded/,
    )
    const next_message = makeConnection({ withTxn: true })
    next_message.logdebug = next_message.loginfo = () => {}
    await plugin.unarchive_recursive(next_message, '/dev/null', 'c.zip')
  })

  it('timedOutSpawn rejects when the command cannot be spawned', async () => {
    await assert.rejects(
      plugin.timedOutSpawn(plugin, connection, '/nonexistent/bsdtar', ['-tf', 'x'], {}, null, {}),
      /failed: .*ENOENT/,
    )
  })

  it('unarchive_recursive fails when bsdtar cannot be started', async () => {
    plugin.cfg.timeout = 10_000
    plugin.bsdtar_path = '/nonexistent/bsdtar'
    await assert.rejects(
      plugin.unarchive_recursive(connection, '/dev/null', 'a.zip'),
      /archive extraction failed: .*ENOENT/,
    )
  })

  it('timedOutSpawn rejects when there is no file descriptor for stdout', async (t) => {
    t.mock.method(child_process, 'spawn', () => {
      const child = new EventEmitter()
      child.kill = () => {}
      process.nextTick(() => child.emit('error', new Error('spawn EMFILE')))
      return child
    })
    syncBuiltinESMExports()
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    })
    for (const ws of [null, sink((_chunk, _enc, cb) => cb())]) {
      const ctx = {}
      await assert.rejects(print('', ctx, ws), /EMFILE/)
      assert.equal(ctx.error.message, 'spawn EMFILE')
      assert.equal(ws?.destroyed ?? true, true)
    }
  })

  it('unarchive_recursive clears its timer', async () => {
    plugin.cfg.timeout = 60_000
    plugin.listFiles = async () => ['a.txt']
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
    const before = timers()
    assert.deepEqual(await plugin.unarchive_recursive(connection, '/dev/null', 'a.zip'), ['a.txt'])
    assert.equal(timers(), before)
  })

  it('unarchive_recursive deletes tmp files when listFiles throws', async () => {
    plugin.listFiles = async () => {
      throw new Error('EMFILE')
    }
    let deleted = false
    plugin.deleteTempFiles = () => (deleted = true)
    await assert.rejects(plugin.unarchive_recursive(connection, '/dev/null', 'a.zip'), /EMFILE/)
    assert.ok(deleted)
  })

  it('deleteTempFiles removes temp files', async () => {
    const tmpfile = await plugin.createTmp()
    await new Promise((resolve) => {
      connection.logdebug = (_p, msg) => String(msg).startsWith('deleted tempfile') && resolve()
      plugin.deleteTempFiles(plugin, connection, { tmpfiles: [tmpfile] })
    })
    assert.equal(fs.existsSync(tmpfile.name), false)
  })

  it('listFiles honors max depth and sets depthExceeded', async () => {
    plugin.cfg.archive.max_depth = 0
    const ctx = { tmpfiles: [], timeouted: false, encrypted: false, depthExceeded: false }
    const res = await plugin.listFiles(plugin, connection, '/dev/null', 'prefix', 0, ctx)
    assert.deepEqual(res, [])
    assert.ok(ctx.depthExceeded)
  })

  it('processFile returns filename for non-archive', async () => {
    const ctx = { tmpfiles: [], timeouted: false, encrypted: false, depthExceeded: false }
    const out = await plugin.processFile(plugin, connection, '/dev/null', '', 'file.txt', 0, ctx)
    assert.deepEqual(out, ['file.txt'])
  })

  // Audit C3: nesting depth should increment exactly once per nested
  // archive (not twice via the listFiles→processFile cycle).
  it('listFiles → processFile preserves caller depth (no double-increment)', async () => {
    plugin.cfg.archive.max_depth = 5
    const ctx = {
      tmpfiles: [],
      timeouted: false,
      encrypted: false,
      depthExceeded: false,
    }
    // Stub the archive-shelling helpers so we don't need real bsdtar:
    // a single fake entry, then processFile reports the depth it saw.
    const depthsSeen = []
    plugin.listArchive = async () => ['inner.txt']
    plugin.processFile = async (_p, _c, _in, _pre, _file, depth) => {
      depthsSeen.push(depth)
      return []
    }
    await plugin.listFiles(plugin, connection, '/dev/null', '', 3, ctx)
    assert.deepEqual(depthsSeen, [3], `expected processFile depth=3, got ${depthsSeen}`)
  })

  // Audit S1: cumulative entry count across every nested archive must
  // be bounded; once exceeded, listFiles stops recursing.
  it('listFiles aborts when totalEntries crosses max_total_entries', async () => {
    plugin.cfg.archive.max_depth = 5
    plugin.cfg.archive.max_total_entries = 2
    const ctx = {
      tmpfiles: [],
      timeouted: false,
      encrypted: false,
      depthExceeded: false,
      bytesExceeded: false,
      entriesExceeded: false,
    }
    plugin.listArchive = async () => ['a', 'b', 'c', 'd']
    plugin.processFile = async () => []
    await plugin.listFiles(plugin, connection, '/dev/null', '', 0, ctx)
    assert.ok(ctx.entriesExceeded, 'entriesExceeded should be set')
    assert.equal(ctx.totals.entries, 4)
  })
})
