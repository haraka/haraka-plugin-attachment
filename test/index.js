import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { describe, it, beforeEach } from 'node:test'
import { gzipSync } from 'node:zlib'

import * as constants from '@haraka/constants'
import { makePlugin, makeConnection } from '@haraka/test-fixtures'
import tmp from 'tmp'

import { tar } from './tar.js'

const attach = makePlugin('index')

let plugin, connection, directory

const _set_up = (t, done) => {
  plugin = makePlugin('attachment', { register: false })
  plugin.cfg = {}
  plugin.cfg.timeout = 10

  connection = makeConnection({ withTxn: true })

  connection.logdebug = function (where, message) {
    if (process.env.DEBUG) console.log(message)
  }
  connection.loginfo = function (where, message) {
    console.log(message)
  }

  directory = path.resolve(import.meta.dirname, 'fixtures')

  // finds bsdtar
  plugin.register()
  plugin.hook_init_master(done)
}

describe('options_to_object', () => {
  it('converts string to object', () => {
    const expected = { gz: true, zip: true }
    assert.deepEqual(expected, attach.options_to_object('gz zip'))
    assert.deepEqual(expected, attach.options_to_object('gz,zip'))
    assert.deepEqual(expected, attach.options_to_object(' gz , zip '))
  })
})

describe('options_to_object regression', () => {
  it('accepts a leading dot or wildcard', () => {
    assert.deepEqual(attach.options_to_object('.zip,*.tar'), { zip: true, tar: true })
  })

  it('should split on all whitespace, not just the first', () => {
    const input = 'zip   gz   rar'
    const result = attach.options_to_object(input)
    assert.deepEqual(result, { zip: true, gz: true, rar: true })
  })
})

describe('load_disallowed_extns', () => {
  it('loads comma separated options', () => {
    attach.cfg = { main: { disallowed_extensions: 'exe,scr' } }
    attach.load_disallowed_extns()

    assert.ok(attach.re.bad_extn)
    assert.ok(attach.re.bad_extn.test('bad.scr'))
  })

  it('loads space separated options', () => {
    attach.cfg = { main: { disallowed_extensions: 'dll tnef' } }
    attach.load_disallowed_extns()
    assert.ok(attach.re.bad_extn)
    assert.ok(attach.re.bad_extn.test('bad.dll'))
  })

  it('accepts a leading dot or wildcard', () => {
    for (const disallowed_extensions of ['.exe,.com', '*.exe *.com', 'exe;com', '.exe,,;']) {
      attach.cfg = { main: { disallowed_extensions } }
      attach.load_disallowed_extns()
      assert.ok(attach.re.bad_extn.test('evil.exe'), disallowed_extensions)
      assert.ok(!attach.re.bad_extn.test('evil.txt'), disallowed_extensions)
      assert.ok(!attach.re.bad_extn.test('evil.'), disallowed_extensions)
    }
  })

  it('skips only an invalid extension', () => {
    const p = makePlugin('attachment', { register: false })
    const errors = []
    p.logerror = (msg) => errors.push(msg)
    p.cfg = { main: { disallowed_extensions: 'c++,exe,(' } }
    p.load_disallowed_extns()
    assert.ok(p.re.bad_extn.test('evil.exe'))
    assert.equal(errors.length, 2)
  })
})

describe('file_extension', () => {
  it('returns a file extension from a filename', () => {
    assert.equal('ext', attach.file_extension('file.ext'))
    assert.equal('exe', attach.file_extension('file.exe.'))
    assert.equal('exe', attach.file_extension('file.exe . '))
  })

  it('returns empty string for no extension', () => {
    assert.equal('', attach.file_extension('file'))
  })
})

describe('disallowed_extensions', () => {
  it('blocks filename extensions in attachment_files', () => {
    attach.cfg = { main: { disallowed_extensions: 'exe;scr' } }
    attach.load_disallowed_extns()

    const connection = makeConnection({ withTxn: true })
    const txn = connection.transaction

    txn.notes.attachment_files = ['naughty.exe']
    assert.equal('exe', attach.disallowed_extensions(txn))

    txn.notes.attachment_files = ['good.pdf', 'naughty.exe']
    assert.equal('exe', attach.disallowed_extensions(txn))
  })

  it('blocks filename extensions in archive_files', () => {
    attach.cfg = { main: { disallowed_extensions: 'dll tnef' } }
    attach.load_disallowed_extns()

    const connection = makeConnection({ withTxn: true })
    const txn = connection.transaction
    txn.notes.attachment = {}

    txn.notes.attachment_archive_files = ['icky.tnef']
    assert.equal('tnef', attach.disallowed_extensions(txn))

    txn.notes.attachment_archive_files = ['good.pdf', 'naughty.dll']
    assert.equal('dll', attach.disallowed_extensions(txn))

    txn.notes.attachment_archive_files = ['good.pdf', 'better.png']
    assert.equal(false, attach.disallowed_extensions(txn))
  })
})

describe('load_n_compile_re', () => {
  it('loads regex lines from file, compiles to array', () => {
    attach.load_n_compile_re('test', 'attachment.filename.regex')
    assert.ok(attach.re.test)
    assert.ok(attach.re.test[0].test('foo.exe'))
  })
})

describe('check_items_against_regexps', () => {
  it('positive', () => {
    attach.load_n_compile_re('test', 'attachment.filename.regex')

    assert.ok(attach.check_items_against_regexps(['file.exe'], attach.re.test))
    assert.ok(attach.check_items_against_regexps(['fine.pdf', 'awful.exe'], attach.re.test))
  })

  it('negative', () => {
    attach.load_n_compile_re('test', 'attachment.filename.regex')

    assert.ok(!attach.check_items_against_regexps(['file.png'], attach.re.test))
    assert.ok(!attach.check_items_against_regexps(['fine.pdf', 'godiva.chocolate'], attach.re.test))
  })
})

describe('isArchive', () => {
  it('zip', () => {
    attach.load_attachment_ini()
    // console.log(attach.cfg.archive);
    assert.equal(true, attach.isArchive('.zip'))
    assert.equal(true, attach.isArchive('zip'))
  })

  it('png', () => {
    attach.load_attachment_ini()
    assert.equal(false, attach.isArchive('.png'))
    assert.equal(false, attach.isArchive('png'))
  })

  it('returns false for undefined archive config', () => {
    const plugin = makePlugin('attachment', { register: false })
    plugin.cfg = { archive: { exts: {} } }
    assert.equal(plugin.isArchive('foo'), false)
  })

  it('returns true for extension in exts', () => {
    const plugin = makePlugin('attachment', { register: false })
    plugin.cfg = { archive: { exts: { zip: true } } }
    assert.equal(plugin.isArchive('zip'), true)
  })

  it('returns true for .ext in exts', () => {
    const plugin = makePlugin('attachment', { register: false })
    plugin.cfg = { archive: { exts: { zip: true } } }
    assert.equal(plugin.isArchive('.zip'), true)
  })
})

describe('content_type', () => {
  it('returns unknown/unknown for invalid ctype', () => {
    const plugin = makePlugin('attachment', { register: false })
    const connection = {
      transaction: { notes: { attachment_ctypes: [] } },
      logdebug: () => {},
    }
    plugin.re = { ct: /^([^/]+\/[^;\r\n ]+)/ }
    const result = plugin.content_type(connection, 'not a type')
    assert.equal(result, 'unknown/unknown')
  })
})

describe('unarchive_recursive', () => {
  beforeEach(_set_up)
  it('3layers', async () => {
    if (!plugin.bsdtar_path) return
    const files = await plugin.unarchive_recursive(connection, `${directory}/3layer.zip`, '3layer.zip')
    assert.equal(files.length, 3)
  })

  it('empty.gz', async () => {
    if (!plugin.bsdtar_path) return
    const files = await plugin.unarchive_recursive(connection, `${directory}/empty.gz`, 'empty.gz')
    assert.equal(files.length, 0)
  })

  it('encrypt.zip', async () => {
    if (!plugin.bsdtar_path) return
    const files = await plugin.unarchive_recursive(connection, `${directory}/encrypt.zip`, 'encrypt.zip')
    // we see files list in encrypted zip, but we can't extract so no error here
    assert.equal(files?.length, 1)
  })

  it('encrypt-recursive.zip', async () => {
    if (!plugin.bsdtar_path) return
    try {
      await plugin.unarchive_recursive(
        connection,
        `${directory}/encrypt-recursive.zip`,
        'encrypt-recursive.zip',
      )
      throw new Error('expected encrypted error')
    } catch (e) {
      // we can't extract encrypted file in encrypted zip so error here
      assert.equal(true, e.message.includes('encrypted'))
      const files = e.files || []
      assert.equal(files.length, 1)
    }
  })

  it('gz-in-zip.zip', async () => {
    if (!plugin.bsdtar_path) return
    const files = await plugin.unarchive_recursive(connection, `${directory}/gz-in-zip.zip`, 'gz-in-zip.zip')
    // gz is not listable in bsdtar
    assert.equal(files.length, 1)
  })

  it('invalid.zip', async () => {
    if (!plugin.bsdtar_path) return
    const files = await plugin.unarchive_recursive(connection, `${directory}/invalid.zip`, 'invalid.zip')
    // invalid zip is assumed to be just file, so error of bsdtar is ignored
    assert.equal(files.length, 0)
  })

  it('invalid-in-valid.zip', async () => {
    if (!plugin.bsdtar_path) return
    const files = await plugin.unarchive_recursive(
      connection,
      `${directory}/invalid-in-valid.zip`,
      'invalid-in-valid.zip',
    )
    assert.equal(files.length, 1)
  })

  it('password.zip', async () => {
    if (!plugin.bsdtar_path) return
    const files = await plugin.unarchive_recursive(connection, `${directory}/password.zip`, 'password.zip')
    // we see files list in encrypted zip, but we can't extract so no error here
    assert.equal(files.length, 1)
  })

  it('valid.zip', async () => {
    if (!plugin.bsdtar_path) return
    const files = await plugin.unarchive_recursive(connection, `${directory}/valid.zip`, 'valid.zip')
    assert.equal(files.length, 1)
  })

  const inspect_tar = (entries, keep) => {
    const name = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'att-tar-')), 'outer.tar')
    fs.writeFileSync(name, tar(entries).subarray(0, keep))
    return plugin
      .unarchive_recursive(connection, name, 'outer.tar')
      .finally(() => fs.rmSync(path.dirname(name), { recursive: true }))
  }
  const evil = tar([['evil.exe', 'x']])

  for (const [name, listed] of [
    ['a[1].tar'],
    ['a*?.tar'],
    ['^a$.tar'],
    ['d/-T.tar'],
    ['отчет.tar'],
    [Buffer.from('caf\xe9.tar', 'latin1'), 'caf\\351.tar'],
    ['new\nline.tar', 'new\\nline.tar'],
    ['back\\351.tar', 'back\\\\351.tar'],
    ['a.tar '],
    ['a.tar.'],
    ['a.tar/.'],
  ]) {
    it(`opens a nested archive named ${JSON.stringify(String(name))}`, async () => {
      if (!plugin.bsdtar_path) return
      const files = await inspect_tar([
        [name, evil],
        [Buffer.from('caf\xe8.tar', 'latin1'), tar([['ok.txt', 'x']])],
        ['a.tar/b.tar', tar([['ok.txt', 'x']])],
      ])
      assert.ok(files.includes(`outer.tar/${listed ?? name}/evil.exe`), files.join())
    })
  }

  for (const [first, second] of [
    ['a.tar', 'a.tar'],
    ['d/a.tar', './d//a.tar'],
    ['a.tar', 'a.tar/.'],
    ['a.tar/.', 'a.tar'],
  ]) {
    it(`refuses nested archives named ${first} and ${second}`, async () => {
      if (!plugin.bsdtar_path) return
      const inspected = inspect_tar([
        [first, evil],
        [second, tar([['ok.txt', 'x']])],
      ])
      await assert.rejects(inspected, { refusal: 'Message contains nested archives with the same name' })
    })
  }

  it('accepts other files with the same name', async () => {
    if (!plugin.bsdtar_path) return
    const files = await inspect_tar([
      ['a.txt', 'x'],
      ['a.txt', 'y'],
    ])
    assert.equal(files.length, 2)
  })

  it('reports the names in a truncated archive', async () => {
    if (!plugin.bsdtar_path) return
    const files = await inspect_tar(
      [
        ['evil.exe', 'x'],
        ['b.txt', 'x'.repeat(5000)],
      ],
      2048,
    )
    assert.ok(files.includes('outer.tar/evil.exe'), files.join())
  })

  it('does not take a compressed text for a list of file names', async (t) => {
    if (!plugin.bsdtar_path) return
    const name = path.join(os.tmpdir(), `att-${process.pid}.txt.gz`)
    t.after(() => fs.rmSync(name, { force: true }))
    fs.writeFileSync(name, gzipSync('setup.exe\nnotes.txt\n'.repeat(2000)))
    assert.deepEqual(await plugin.unarchive_recursive(connection, name, 'a.gz'), [])
  })

  it('timeout', async () => {
    if (!plugin.bsdtar_path) return
    plugin.cfg.timeout = 0
    try {
      await plugin.unarchive_recursive(
        connection,
        `${directory}/encrypt-recursive.zip`,
        'encrypt-recursive.zip',
      )
      throw new Error('expected timeout error')
    } catch (e) {
      assert.ok(e.message.includes('timeout'))
      const files = e.files || []
      assert.equal(files.length, 0)
    }
  })
})

describe('start_attachment', () => {
  beforeEach(_set_up)

  it('finds an message attachment', async () => {
    // const pi = plugin
    const txn = connection.transaction

    await new Promise((resolve) => {
      plugin.hook_data(function () {
        // console.log(pi)
        const msgPath = path.join(import.meta.dirname, 'fixtures', 'haraka-icon-attach.eml')
        // console.log(`msgPath: ${msgPath}`)
        const specimen = fs.readFileSync(msgPath, 'utf8')

        for (const line of specimen.split(/\r?\n/g)) {
          txn.add_data(`${line}\r\n`)
        }

        txn.end_data()
        txn.ensure_body()

        // console.dir(txn.message_stream)
        assert.deepEqual(txn.message_stream.idx['Apple-Mail=_65C16661-5FA8-4757-B627-13E55C40C8D7'], {
          start: 5232,
          end: 6384,
        })
        resolve()
      }, connection)
    })
  })
})

describe('wait_for_attachment_hooks and start_attachment (md5 only)', () => {
  // beforeEach(_set_up)

  it('wait_for_attachment_hooks sets attachment_next when count > 0', (t, done) => {
    const plugin = makePlugin('attachment', { register: false })
    const connection = makeConnection({ withTxn: true })
    connection.transaction.notes.attachment_count = 1

    plugin.wait_for_attachment_hooks(function () {
      // should not be called immediately
      done(new Error('next should not be called'))
    }, connection)

    // ensure attachment_next was set
    setImmediate(() => {
      if (connection.transaction.notes.attachment_next) return done()
      done(new Error('attachment_next not set'))
    })
  })

  it('start_attachment computes md5 and records attachment when no filename', (t, done) => {
    const plugin = makePlugin('attachment', { register: false })
    const connection = makeConnection({ withTxn: true })
    const txn = connection.transaction
    txn.notes.attachments = []
    txn.notes.attachment_ctypes = []

    const stream = new PassThrough()

    // call start_attachment with no filename -> should only compute md5
    plugin.start_attachment(connection, 'application/octet-stream', null, null, stream)

    stream.write('hello world')
    stream.end()

    // registered after the plugin's 'end' listener, so it runs after it
    stream.once('end', () => {
      try {
        if (!txn.notes.attachments || txn.notes.attachments.length === 0) {
          return done(new Error('no attachment recorded'))
        }
        const a = txn.notes.attachments[0]
        if (!a.md5) return done(new Error('md5 missing'))
        done()
      } catch (e) {
        done(e)
      }
    })
  })
})

describe('compute_and_log_md5sum', () => {
  it('logs each attachment once, readably', async () => {
    const plugin = makePlugin('attachment', { register: false })
    const connection = makeConnection({ withTxn: true })
    connection.transaction.notes.attachments = []
    connection.transaction.notes.attachment_ctypes = []
    const logged = []
    connection.loginfo = (p, msg) => logged.push(String(msg))

    const stream = new PassThrough()
    plugin.compute_and_log_md5sum(connection, 'application/pdf', 'test.pdf', stream)
    stream.end('hello world')
    await new Promise((resolve) => stream.once('end', () => setImmediate(resolve)))

    assert.deepEqual(logged, [
      'file="test.pdf" ctype="application/pdf" md5=5eb63bbbe01eeed093cb22bb8f5acdc3 bytes=11',
    ])
  })
})

it('an attachment that ends after a disconnect is logged', async () => {
  const p = makePlugin('attachment', { register: false })
  const c = makeConnection({ withTxn: true })
  const { notes } = c.transaction
  notes.attachments = []
  notes.attachment_ctypes = []
  const stream = new PassThrough()
  p.compute_and_log_md5sum(c, 'application/zip', 'a.zip', stream)
  c.transaction = null
  stream.end('data')
  await new Promise((resolve) => stream.once('close', resolve).once('end', resolve))
  assert.equal(notes.attachments.length, 1)
})

describe('check_attachments', () => {
  const mkPlugin = (re = {}) => {
    const p = makePlugin('attachment', { register: false })
    p.cfg = { main: {} }
    p.re = {
      ct: /^([^/]+\/[^;\r\n ]+)/,
      ctype: [],
      file: [],
      archive: [],
      ...re,
    }
    return p
  }

  const mkConn = (notes = {}) =>
    makeConnection({
      txNotes: { attachment_ctypes: [], attachment_files: [], attachment_archive_files: [], ...notes },
    })

  const header = (ctype) => ({
    get: () => ctype,
    get_all: (name) => (name === 'content-type' ? [ctype] : []),
  })

  const run = (p, c) => new Promise((res) => p.check_attachments((...a) => res(a), c))

  it('no transaction -> next()', async () => {
    assert.deepEqual(await run(mkPlugin(), {}), [])
  })

  it('relays a stored attachment_result', async () => {
    const c = mkConn({ attachment_result: [constants.DENYSOFT, 'boom'] })
    assert.deepEqual(await run(mkPlugin(), c), [constants.DENYSOFT, 'boom'])
  })

  for (const [notes, expected] of [
    [{ attachment_files: ['evil.exe'] }, constants.DENY],
    [{ attachment_archive_files: ['a.zip/evil.exe'] }, constants.DENY],
    [{ attachment_files: ['ok.txt'] }, constants.DENYSOFT],
  ]) {
    it(`a temporary failure with ${JSON.stringify(notes)}`, async () => {
      const p = mkPlugin({ bad_extn: /\.(exe)$/i })
      const c = mkConn({ attachment_result: [constants.DENYSOFT, 'boom'], ...notes })
      assert.equal((await run(p, c))[0], expected)
    })
  }

  it('accepts a directory named like a disallowed file', async () => {
    const c = mkConn({ attachment_archive_files: ['a.zip/example.com/', 'a.zip/example.com/./'] })
    assert.deepEqual(await run(mkPlugin({ bad_extn: /\.(com)$/i }), c), [])
  })

  for (const name of ['evil.exe.', 'evil.exe ', 'evil.exe. .', 'evil.exe/.', 'evil.exe/./.']) {
    it(`DENYs ${JSON.stringify(name)}`, async () => {
      for (const re of [{ bad_extn: /\.(exe)$/i }, { file: [/\.exe$/] }]) {
        assert.equal((await run(mkPlugin(re), mkConn({ attachment_files: [name] })))[0], constants.DENY)
      }
      for (const re of [{ bad_extn: /\.(exe)$/i }, { archive: [/\.exe$/] }]) {
        const c = mkConn({ attachment_archive_files: [`a.zip/${name}`] })
        assert.equal((await run(mkPlugin(re), c))[0], constants.DENY)
      }
    })
  }

  it('does not test the encoded form of a name', async () => {
    const c = mkConn()
    const value = 'inline; filename="=?utf-8?B?b2sudHh0?="; x="a; filename=b.exe"'
    c.transaction.body = {
      header: { get: () => 'text/plain', get_all: (key) => (key === 'content-type' ? [] : [value]) },
    }
    assert.deepEqual(await run(mkPlugin({ file: [/b2su|exe/i] }), c), [])
    assert.deepEqual(c.transaction.notes.attachment_files, ['ok.txt'])
  })

  it('still tests a name as it was sent', async () => {
    const c = mkConn({ attachment_files: ['evil.txt.'] })
    assert.equal((await run(mkPlugin({ file: [/\.$/] }), c))[0], constants.DENY)
  })

  for (const [name, value] of [
    ['content-type', 'text/plain; name="evil.exe"'],
    ['content-disposition', 'inline; filename=evil.exe'],
    ['content-disposition', 'inline; filename="ok.txt"; name="evil.exe"'],
    ['content-disposition', "inline; filename*=utf-8''evil%2Eexe"],
    ['content-disposition', 'inline; filename=ok.txt; filename=evil.exe'],
    ['content-disposition', 'inline; filename=evil.exe; filename=ok.txt'],
    ['content-disposition', "inline; filename=evil.exe; filename*=utf-8''ok.txt"],
    ['content-disposition', "inline; filename*=utf-8''ok.txt; filename*=utf-8''evil.exe"],
    ['content-disposition', 'inline; x="\\";"; filename=ok.txt; filename="evil.exe"'],
    ['content-disposition', 'inline; x="; filename=evil.exe'],
    ['content-disposition', 'inline; filename*0="evil."; filename*1="exe"'],
    ['content-disposition', 'inline;\r\n filename="=?utf-8?B?ZXZpbC5leGU=?="'],
  ]) {
    it(`DENYs an inline text part with ${JSON.stringify(value)}`, async () => {
      const c = mkConn()
      c.transaction.body = {
        header: header('multipart/mixed'),
        children: [{ header: { get: () => 'text/plain', get_all: (key) => (key === name ? [value] : []) } }],
      }
      const [code] = await run(mkPlugin({ bad_extn: /\.(exe)$/i }), c)
      assert.equal(code, constants.DENY)
    })
  }

  it('DENYs a disallowed file extension', async () => {
    const p = mkPlugin({ bad_extn: /\.(exe)$/i })
    const c = mkConn({ attachment_files: ['resume.exe'] })
    const [code, msg] = await run(p, c)
    assert.equal(code, constants.DENY)
    assert.match(msg, /disallowed file extension \(exe\)/)
  })

  it('DENYs an unacceptable content type', async () => {
    const p = mkPlugin({ ctype: [/application\/x-bad/] })
    const c = mkConn({ attachment_ctypes: ['application/x-bad'] })
    const [code, msg] = await run(p, c)
    assert.equal(code, constants.DENY)
    assert.match(msg, /unacceptable content type/)
  })

  it('DENYs an unacceptable filename', async () => {
    const p = mkPlugin({ file: [/\.scr$/] })
    const c = mkConn({ attachment_files: ['photo.scr'] })
    const [code, msg] = await run(p, c)
    assert.equal(code, constants.DENY)
    assert.match(msg, /unacceptable attachment \(photo\.scr\)/)
  })

  it('DENYs an unacceptable archived filename', async () => {
    const p = mkPlugin({ archive: [/payload\.js$/] })
    const c = mkConn({ attachment_archive_files: ['a/payload.js'] })
    const [code] = await run(p, c)
    assert.equal(code, constants.DENY)
  })

  it('extracts content types from the body and MIME children', async () => {
    const p = mkPlugin({ ctype: [/application\/zip/] })
    const c = mkConn()
    c.transaction.body = {
      header: header('application/zip; charset=x'),
      children: [{ header: header('image/png') }],
    }
    const [code] = await run(p, c)
    assert.equal(code, constants.DENY) // matched the body content-type
  })

  it('walks nested multiparts (audit C1) — finds ctype 3 levels deep', async () => {
    const p = mkPlugin({ ctype: [/application\/x-bad/] })
    const c = mkConn()
    // multipart/mixed > multipart/alternative > multipart/related > [bad]
    c.transaction.body = {
      header: header('multipart/mixed'),
      children: [
        {
          header: header('multipart/alternative'),
          children: [
            {
              header: header('multipart/related'),
              children: [{ header: header('application/x-bad') }],
            },
          ],
        },
      ],
    }
    const [code, msg] = await run(p, c)
    assert.equal(code, constants.DENY)
    assert.match(msg, /unacceptable content type \(application\/x-bad\)/)
  })

  it('passes a clean message', async () => {
    const c = mkConn({
      attachment_ctypes: ['text/plain'],
      attachment_files: ['notes.txt'],
    })
    assert.deepEqual(await run(mkPlugin(), c), [])
  })
})

describe('hook_data / content_type / start_attachment', () => {
  it('hook_data with no transaction calls next()', async () => {
    const p = makePlugin('attachment', { register: false })
    const args = await new Promise((res) => p.hook_data((...a) => res(a), {}))
    assert.deepEqual(args, [])
  })

  it('hook_data initializes txn notes and registers the hook', async () => {
    const p = makePlugin('attachment', { register: false })
    const c = makeConnection({ withTxn: true })
    let hooked = false
    c.transaction.attachment_hooks = () => (hooked = true)
    await new Promise((res) => p.hook_data((...a) => res(a), c))
    assert.equal(c.transaction.parse_body, 1)
    assert.deepEqual(c.transaction.notes.attachment_ctypes, [])
    assert.ok(hooked)
  })

  it('content_type records a recognized type', () => {
    const p = makePlugin('attachment', { register: false })
    p.re = { ct: /^([^/]+\/[^;\r\n ]+)/ }
    const c = {
      transaction: { notes: { attachment_ctypes: [] } },
      logdebug: () => {},
    }
    assert.equal(p.content_type(c, 'application/zip; charset=utf-8'), 'application/zip')
    assert.deepEqual(c.transaction.notes.attachment_ctypes, ['application/zip'])
  })

  it('start_attachment records a non-archive filename', () => {
    const p = makePlugin('attachment', { register: false })
    p.cfg = { main: {} }
    p.compute_and_log_md5sum = () => {}
    const c = makeConnection({ withTxn: true })
    c.transaction.notes.attachment_files = []
    c.logdebug = () => {}
    p.start_attachment(c, 'text/plain', 'readme.txt', null, {})
    assert.deepEqual(c.transaction.notes.attachment_files, ['readme.txt'])
  })
})

describe('start_attachment archive extraction', () => {
  beforeEach(_set_up)

  it('extracts a real zip via the attachment pipeline', (t, done) => {
    if (!plugin.bsdtar_path) return done() // bsdtar not installed
    const txn = connection.transaction
    txn.notes.attachment_count = 0
    txn.notes.attachment_files = []
    txn.notes.attachment_archive_files = []
    connection.pause = () => {}
    connection.resume = () => {}
    plugin.compute_and_log_md5sum = () => {}
    txn.notes.attachment_next = () => {
      try {
        assert.ok(txn.notes.attachment_archive_files.length >= 1, 'archive contents were listed')
        done()
      } catch (e) {
        done(e)
      }
    }
    const stream = fs.createReadStream(`${directory}/valid.zip`)
    plugin.start_attachment(connection, 'application/zip', 'valid.zip', null, stream)
  })

  it('DENYs when archive nesting exceeds max_depth', (t, done) => {
    if (!plugin.bsdtar_path) return done()
    const txn = connection.transaction
    txn.notes.attachment_count = 0
    txn.notes.attachment_files = []
    txn.notes.attachment_archive_files = []
    plugin.cfg.archive.max_depth = 1 // 3layer.zip nests deeper
    connection.pause = () => {}
    connection.resume = () => {}
    plugin.compute_and_log_md5sum = () => {}
    txn.notes.attachment_next = () => {
      try {
        assert.ok(Array.isArray(txn.notes.attachment_result))
        assert.equal(txn.notes.attachment_result[0], constants.DENY)
        done()
      } catch (e) {
        done(e)
      }
    }
    const stream = fs.createReadStream(`${directory}/3layer.zip`)
    plugin.start_attachment(connection, 'application/zip', '3layer.zip', null, stream)
  })
})

describe('start_attachment with a name that Haraka did not pass on', () => {
  beforeEach(_set_up)

  for (const [name, passed, value] of [
    ['content-disposition', 'ok.txt', 'attachment; filename=ok.txt; filename=a.tar'],
    ['content-disposition', 'ok.txt', "attachment; filename=a.tar; filename*=utf-8''ok.txt"],
    ['content-type', 'ok.txt', 'application/octet-stream; name=a.tar'],
    ['content-type', undefined, 'application/octet-stream; name=a.tar'],
  ]) {
    it(`opens the archive in ${name}: ${value}, passed ${passed}`, async (t) => {
      if (!plugin.bsdtar_path) return t.skip('bsdtar is not installed')
      const { notes } = connection.transaction
      Object.assign(notes, { attachment_count: 0, attachment_files: [], attachment_archive_files: [] })
      connection.pause = () => {}
      connection.resume = () => {}
      plugin.compute_and_log_md5sum = () => {}

      const body = { header: { get_all: (key) => (key === name ? [value] : []) } }
      const stream = new PassThrough()
      const ended = new Promise((resolve) => (notes.attachment_next = resolve))
      plugin.start_attachment(connection, 'application/octet-stream', passed, body, stream)
      assert.equal(notes.attachment_count, 1)
      stream.end(tar([['evil.exe', 'x']]))
      await ended
      assert.deepEqual(notes.attachment_archive_files, ['a.tar/evil.exe'])
    })
  }

  it('leaves an attachment without an archive name alone', () => {
    const { notes } = connection.transaction
    Object.assign(notes, { attachment_count: 0, attachment_files: [] })
    plugin.compute_and_log_md5sum = () => {}
    const body = { header: { get_all: () => ['attachment; filename=ok.txt; filename=b.txt'] } }
    plugin.start_attachment(connection, 'text/plain', 'ok.txt', body, new PassThrough())
    assert.equal(notes.attachment_count, 0)
  })
})

describe('config & init branches', () => {
  it('hook_init_master disables archives when bsdtar is absent', (t, done) => {
    const p = makePlugin('attachment', { register: false })
    p.find_bsdtar_path = async () => {
      throw new Error('nope')
    }
    p.hook_init_master(() => {
      assert.equal(p.bsdtar_path, undefined)
      done()
    })
  })

  it('load_attachment_ini honors legacy archive_extensions config', () => {
    const p = makePlugin('attachment', { register: false })
    p.config.get = () => ({
      main: { archive_extensions: 'zip rar', archive_max_depth: 9 },
      archive: {},
    })
    p.load_attachment_ini()
    assert.equal(p.cfg.archive.exts.zip, true)
    assert.equal(p.cfg.archive.exts.rar, true)
    assert.equal(p.cfg.archive.max_depth, 9)
  })
})

describe('start_attachment error paths', () => {
  const setup = () => {
    const p = makePlugin('attachment', { register: false })
    p.cfg = { main: {}, archive: { exts: { zip: true } } }
    p.compute_and_log_md5sum = () => {}
    const c = makeConnection({ withTxn: true })
    const notes = c.transaction.notes
    notes.attachment_count = 0
    notes.attachment_files = []
    notes.attachment_archive_files = []
    c.pause = () => {}
    c.resume = () => {}
    return { p, c, notes }
  }

  it('tmp file creation failure DENYSOFTs without throwing', (t, done) => {
    const { p, c, notes } = setup()
    t.mock.method(tmp, 'file', (_options, cb) => cb(new Error('ENOSPC')))
    notes.attachment_next = () => {
      assert.deepEqual(notes.attachment_result, [constants.DENYSOFT, 'ENOSPC'])
      assert.equal(notes.attachment_count, 0)
      done()
    }
    p.start_attachment(c, 'application/zip', 'a.zip', null, new PassThrough())
  })

  it('a write stream error calls next once', (t, done) => {
    const { p, c, notes } = setup()
    t.mock.method(fs, 'createWriteStream', () => {
      return new Writable({ write: (chunk, enc, cb) => cb(new Error('EIO')) })
    })
    p.unarchive_recursive = async () => assert.fail('unarchive_recursive should not run')
    let calls = 0
    notes.attachment_next = () => {
      // temp file creation is slow on Windows: time a second call from the first
      if (++calls > 1) return
      setTimeout(() => {
        assert.equal(calls, 1)
        assert.equal(notes.attachment_count, 0)
        assert.deepEqual(notes.attachment_result, [constants.DENYSOFT, 'EIO'])
        done()
      }, 50)
    }
    const stream = new PassThrough()
    p.start_attachment(c, 'application/zip', 'a.zip', null, stream)
    stream.end('data')
  })

  for (const [allow, expected] of [
    [false, [constants.DENY, 'Message contains encrypted archive']],
    [true, undefined],
  ]) {
    it(`encrypted archive with allow_encrypted=${allow}`, (t, done) => {
      const { p, c, notes } = setup()
      p.cfg.archive.allow_encrypted = allow
      p.listFiles = async (_p, _c, _f, _prefix, _depth, ctx) => {
        ctx.encrypted = true
        return ['a.zip/b.txt']
      }
      notes.attachment_next = () => {
        assert.deepEqual(notes.attachment_result, expected)
        assert.deepEqual(notes.attachment_archive_files, ['a.zip/b.txt'])
        done()
      }
      const stream = new PassThrough()
      p.start_attachment(c, 'application/zip', 'a.zip', null, stream)
      stream.end('data')
    })
  }

  const inspect = (p, c, names) =>
    new Promise((resolve) => {
      c.transaction.notes.attachment_next = resolve
      for (const name of names) {
        const stream = new PassThrough()
        p.start_attachment(c, 'application/zip', name, null, stream)
        stream.end('data')
      }
    })

  for (const [flags, relaying, expected] of [
    [{ bytesExceeded: true, timeouted: true }, false, constants.DENY],
    [{ depthExceeded: true, error: new Error('ENOSPC') }, true, constants.DENY],
    [{ entriesExceeded: true }, true, constants.DENY],
    [{ timeouted: true }, false, constants.DENYSOFT],
    [{ error: new Error('ENOSPC') }, false, constants.DENYSOFT],
    [{ timeouted: true }, true, undefined],
  ]) {
    it(`${Object.keys(flags).join(' and ')}, relaying=${relaying}`, async () => {
      const { p, c, notes } = setup()
      c.relaying = relaying
      p.listFiles = async (_p, _c, _f, _prefix, _depth, ctx) => {
        Object.assign(ctx, flags)
        return []
      }
      await inspect(p, c, ['a.zip'])
      assert.equal(notes.attachment_result?.[0], expected)
    })
  }

  it('deletes the tmp file of a message that is dropped', async () => {
    const { p, c, notes } = setup()
    p.unarchive_recursive = async () => assert.fail('unarchive_recursive should not run')
    let name
    const createTmp = p.createTmp
    p.createTmp = async () => {
      const t = await createTmp()
      name = t.name
      return t
    }
    const ended = new Promise((resolve) => (notes.attachment_next = resolve))
    const deleted = new Promise((resolve) => {
      c.logdebug = (_p, msg) => String(msg).startsWith('deleted tempfile') && resolve()
    })
    const stream = new PassThrough()
    p.start_attachment(c, 'application/zip', 'a.zip', null, stream)
    stream.write('data')
    while (!name) await new Promise((resolve) => setTimeout(resolve, 5))
    p.hook_reset_transaction(() => {}, c)
    c.transaction = null
    await Promise.all([ended, deleted])
    assert.equal(fs.existsSync(name), false)
    assert.equal(notes.attachment_count, 0)
  })

  it('an attachment stream error DENYSOFTs', async () => {
    const { p, c, notes } = setup()
    const ended = new Promise((resolve) => (notes.attachment_next = resolve))
    const stream = new PassThrough()
    p.start_attachment(c, 'application/zip', 'a.zip', null, stream)
    stream.emit('error', new Error('buffer exceeded'))
    await ended
    assert.deepEqual(notes.attachment_result, [constants.DENYSOFT, 'buffer exceeded'])
  })

  it('records every name of a very long listing', async () => {
    const { p, c, notes } = setup()
    p.listFiles = async () => Array(200_000).fill('a.txt')
    await inspect(p, c, ['a.zip'])
    assert.equal(notes.attachment_result, undefined)
    assert.equal(notes.attachment_archive_files.length, 200_000)
  })

  for (const order of [
    ['refused.zip', 'slow.zip'],
    ['slow.zip', 'refused.zip'],
  ]) {
    it(`a refusal stands when the archives finish as ${order.join(', ')}`, async () => {
      const { p, c, notes } = setup()
      p.listFiles = async (_p, _c, _f, name, _depth, ctx) => {
        await new Promise((resolve) => setTimeout(resolve, 50 * order.indexOf(name)))
        ctx[name === 'refused.zip' ? 'bytesExceeded' : 'timeouted'] = true
        return []
      }
      await inspect(p, c, order)
      assert.equal(notes.attachment_result[0], constants.DENY)
      assert.equal(notes.attachment_count, 0)
    })
  }
})

describe('config regressions', () => {
  it('archive.allow_encrypted is a boolean', () => {
    const p = makePlugin('attachment', { register: false })
    p.load_attachment_ini()
    assert.strictEqual(p.cfg.archive.allow_encrypted, false)
  })

  it('the old allow_encrypted_archives still applies', () => {
    const p = makePlugin('attachment', { register: false })
    p.config.get = () => ({ main: { allow_encrypted_archives: true }, archive: { allow_encrypted: false } })
    p.load_attachment_ini()
    assert.equal(p.cfg.archive.allow_encrypted, true)
  })

  it('loads an attachment.ini without an [archive] section', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-cfg-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.mkdirSync(path.join(dir, 'config'))
    fs.writeFileSync(path.join(dir, 'config', 'attachment.ini'), 'archive_extensions=zip\n')
    const p = makePlugin('attachment', { register: false })
    p.config = p.config.module_config(dir)
    p.load_attachment_ini()
    assert.deepEqual(p.cfg.archive.exts, { zip: true })
  })

  it('removing disallowed_extensions clears the regex', () => {
    const p = makePlugin('attachment', { register: false })
    p.re = {}
    p.cfg = { main: { disallowed_extensions: 'exe' } }
    p.load_disallowed_extns()
    assert.ok(p.re.bad_extn)
    p.cfg = { main: {} }
    p.load_disallowed_extns()
    assert.equal(p.re.bad_extn, undefined)
  })

  it('archives_disabled is per instance and reset when bsdtar is found', async () => {
    const p = makePlugin('attachment', { register: false })
    const other = makePlugin('attachment', { register: false })
    p.find_bsdtar_path = async () => {
      throw new Error('nope')
    }
    await new Promise((res) => p.hook_init_master(res))
    assert.equal(p.archives_disabled, true)
    assert.notEqual(other.archives_disabled, true)

    p.find_bsdtar_path = async () => '/usr/bin'
    await new Promise((res) => p.hook_init_master(res))
    assert.equal(p.archives_disabled, false)
  })
})
