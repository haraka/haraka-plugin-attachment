import { isUtf8 } from 'node:buffer'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { addAbortSignal } from 'node:stream'
import { finished } from 'node:stream/promises'

import libmime from 'libmime'
import tmp from 'tmp'

/** @type {{ ct: RegExp, [name: string]: RegExp | RegExp[] }} */
export const re = {
  ct: /^([^/]+\/[^;\r\n ]+)/,
}

export function register() {
  this.load_tmp_module()
  this.load_attachment_ini()

  this.load_n_compile_re('file', 'attachment.filename.regex')
  this.load_n_compile_re('ctype', 'attachment.ctype.regex')
  this.load_n_compile_re('archive', 'attachment.archive.filename.regex')

  this.register_hook('data_post', 'wait_for_attachment_hooks')
  this.register_hook('data_post', 'check_attachments')
}

export function load_tmp_module() {
  tmp.setGracefulCleanup()
}

export function load_attachment_ini() {
  this.cfg = this.config.get(
    'attachment.ini',
    { booleans: ['-archive.allow_encrypted', '-main.allow_encrypted_archives'] },
    () => {
      this.load_attachment_ini()
    },
  )

  this.cfg.timeout = (this.cfg.main.timeout || 30) * 1000

  // repair a mismatch between legacy docs and code
  const extns = this.cfg.archive?.extensions
    ? this.cfg.archive.extensions // new
    : this.cfg.main.archive_extensions // old code
      ? this.cfg.main.archive_extensions
      : this.cfg.main.archive_extns // old docs
        ? this.cfg.main.archive_extns
        : 'zip tar tgz taz z gz rar 7z'

  this.cfg.archive.exts = this.options_to_object(extns)

  this.cfg.archive.max_depth = this.cfg.archive?.max_depth
    ? this.cfg.archive.max_depth // new
    : this.cfg.main.archive_max_depth // old
      ? this.cfg.main.archive_max_depth
      : 5

  this.cfg.archive.allow_encrypted ||= this.cfg.main.allow_encrypted_archives // old

  this.cfg.archive.max_total_bytes = parseInt(this.cfg.archive.max_total_bytes, 10) || 100 * 1024 * 1024
  this.cfg.archive.max_total_entries = parseInt(this.cfg.archive.max_total_entries, 10) || 1000
  this.cfg.archive.max_processes = Math.max(parseInt(this.cfg.archive.max_processes, 10) || 8, 1)

  this.load_disallowed_extns()
}

/** @returns {Promise<string>} the directory holding bsdtar */
export async function find_bsdtar_path() {
  const dirs = ['/bin', '/usr/bin', '/usr/local/bin']
  for (const dir of dirs) {
    try {
      await fs.promises.stat(`${dir}/bsdtar`)
      return dir
    } catch (ignore) {
      // not present in this directory, continue
    }
  }
  throw new Error('bsdtar not found')
}

export function hook_init_master(next) {
  this.find_bsdtar_path()
    .then((dir) => {
      this.logdebug(`found bsdtar in ${dir}`)
      this.bsdtar_path = `${dir}/bsdtar`
      this.archives_disabled = false
      next()
    })
    .catch(() => {
      this.archives_disabled = true
      this.logwarn(`This plugin requires the 'bsdtar' binary to extract filenames from archive files`)
      next()
    })
}

export { hook_init_master as hook_init_child }

// people write exe, .exe and *.exe
const split_extns = (list) =>
  list
    .split(/[;,\s]+/)
    .map((e) => e.replace(/^\*?\.?/, ''))
    .filter(Boolean)

export function load_disallowed_extns() {
  if (!this.re) this.re = {}
  delete this.re.bad_extn

  const extns = split_extns(this.cfg.main.disallowed_extensions || '').filter((extn) => {
    try {
      return new RegExp(extn)
    } catch (e) {
      this.logerror(`skipping invalid disallowed extension: ${extn} (${e.message})`)
    }
  })
  if (extns.length) this.re.bad_extn = new RegExp(`\\.(?:${extns.join('|')})$`, 'i')
}

export function load_n_compile_re(name, file) {
  const valid_re = []

  const try_re = this.config.get(file, 'list', () => {
    this.load_n_compile_re(name, file)
  })

  for (let r = 0; r < try_re.length; r++) {
    try {
      const reg = new RegExp(try_re[r], 'i')
      valid_re.push(reg)
    } catch (e) {
      this.logerror(`skipping invalid regexp: /${try_re[r]}/ (${e})`)
    }
  }

  if (!this.re) this.re = {}
  this.re[name] = valid_re
}

/**
 * @param {string} options extensions separated by spaces, commas or semicolons
 * @returns {Record<string, true> | false}
 */
export function options_to_object(options) {
  if (!options) return false

  const extns = split_extns(options.toLowerCase())
  return extns.length ? Object.fromEntries(extns.map((extn) => [extn, true])) : false
}

// longer than any path that bsdtar can be expected to list
const MAX_LISTED_NAME = 4096

/** @returns {number} the new total */
function add_to_total(ctx, name, amount) {
  ctx.totals ??= {}
  return (ctx.totals[name] = (ctx.totals[name] ?? 0) + amount)
}

const is_stopped = (ctx) => Boolean(ctx.timeouted || ctx.bytesExceeded || ctx.entriesExceeded || ctx.error)

/**
 * Runs a task once fewer than `max` others of the same message are running.
 *
 * @template T
 * @param {any} ctx
 * @param {number} max
 * @param {() => Promise<T>} task must not wait for another task, which may be queued behind it
 * @returns {Promise<T | undefined>} undefined when extraction was stopped while the task waited
 */
async function run_limited(ctx, max, task) {
  const totals = (ctx.totals ??= {})
  const waiting = (totals.waiting ??= [])
  if (totals.running >= max) await new Promise((resolve) => waiting.push(resolve))
  else add_to_total(ctx, 'running', 1)

  try {
    if (!is_stopped(ctx)) return await task()
  } finally {
    // the next task takes over the place of this one
    if (waiting.length) waiting.shift()()
    else add_to_total(ctx, 'running', -1)
  }
}

// libarchive has no single message for this
const ENCRYPTED = new RegExp(
  [
    'Incorrect passphrase',
    'RAR encryption support unavailable',
    'Encryption is not supported',
    'Encryption is unsupported',
    'is encrypted, but currently not supported',
    'Reading encrypted data is not currently supported',
    'Encrypted central directory is unsupported',
    'Unknown encryption algorithm',
    'Unsupported encryption format version',
  ].join('|'),
)

/**
 * Rejects with an Error that has the `output` and the start of `stderr` when the command fails.
 *
 * @param {any} plugin
 * @param {any} connection
 * @param {string} cmd_path
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} env
 * @param {NodeJS.WritableStream | null} pipe_stdout_ws
 * @param {any} ctx
 * @returns {Promise<string>} stdout with one character per byte, when it isn't piped
 */
export async function timedOutSpawn(plugin, connection, cmd_path, args, env, pipe_stdout_ws, ctx) {
  connection.logdebug(plugin, `running "${cmd_path} ${args.join(' ')}"`)

  return new Promise(function (resolve, reject) {
    let output = ''
    let stderr = ''
    const p = spawn(cmd_path, args, env)

    let timeout = false
    const time_left = ctx.deadline === undefined ? plugin.cfg.timeout : ctx.deadline - Date.now()
    const timer = setTimeout(() => {
      timeout = ctx.timeouted = true
      p.kill()

      reject(`command "${cmd_path} ${args}" timed out`)
    }, time_left)

    pipe_stdout_ws?.on('error', (err) => {
      ctx.error ??= err
      p.kill()
    })

    p.on('error', (err) => {
      ctx.error ??= err
      clearTimeout(timer)
      pipe_stdout_ws?.destroy()
      reject(`"${cmd_path} ${args.join(' ')}" failed: ${err.message}`)
    })

    if (!p.stdout) return // out of file descriptors: only 'error' follows

    const { max_total_bytes, max_total_entries } = plugin.cfg.archive
    if (pipe_stdout_ws) {
      p.stdout.on('data', (data) => {
        if (add_to_total(ctx, 'bytes', data.length) > max_total_bytes) {
          ctx.bytesExceeded = true
          p.kill()
        }
      })
      p.stdout.pipe(pipe_stdout_ws)
    } else {
      p.stdout.on('data', (data) => {
        if (ctx.entriesExceeded) return
        output += data.toString('latin1')
        if (add_to_total(ctx, 'listed', data.length) > max_total_entries * MAX_LISTED_NAME) {
          ctx.entriesExceeded = true
          p.kill()
        }
      })
    }

    p.stderr.on('data', (data) => {
      if (ENCRYPTED.test(data)) ctx.encrypted = true
      if (stderr.length < 10_000) stderr += data
      connection.logdebug(plugin, `"${cmd_path} ${args.join(' ')}": ${data}`)
    })

    // 'exit' can fire before stdout is drained and before the piped file is written
    p.on('close', async (code, signal) => {
      if (timeout) return
      clearTimeout(timer)

      // a failed write is in ctx.error
      if (pipe_stdout_ws) await finished(pipe_stdout_ws).catch(() => {})

      if (!code && !signal) return resolve(output)

      const reason = signal ? `terminated by signal: ${signal}` : `returned error code: ${code}`
      const err = new Error(`"${cmd_path} ${args.join(' ')}" ${reason}`)
      if (signal && !is_stopped(ctx)) ctx.error = err // it crashed
      reject(Object.assign(err, { output, stderr }))
    })
  })
}

/** @returns {Promise<{ name: string, remove: (done?: () => void) => void }>} */
export function createTmp() {
  return new Promise((resolve, reject) => {
    // a message can need a thousand of these: don't keep them open
    tmp.file({ discardDescriptor: true }, (err, name, _fd, remove) => {
      if (err) return reject(err)
      resolve({ name, remove })
    })
  })
}

// In the C locale, newer libarchive versions fail to list names that aren't ASCII
const bsdtar_options = { cwd: '/tmp', env: { LANG: 'C.UTF-8' } }

/**
 * bsdtar escapes the bytes that it can't print. Those that turn out to be UTF-8
 * are decoded, and the others stay escaped, so that no two names become equal.
 *
 * @param {string} line of a listing, with one character per byte
 * @returns {string}
 */
function listed_name(line) {
  const raw = line.replace(/\\(?:([23][0-7]{2})|.)/g, (escape, octal) =>
    octal ? String.fromCharCode(parseInt(octal, 8)) : escape,
  )
  const bytes = Buffer.from(raw, 'latin1')
  if (isUtf8(bytes)) return bytes.toString()
  return raw.replace(/[\x80-\xff]/g, (byte) => `\\${byte.charCodeAt(0).toString(8)}`)
}

// to bsdtar, ./a.zip, /a.zip and a.zip/. are the same name
const entry_path = (name) => path.posix.join('/', name, '.')

const C_ESCAPES = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }

/**
 * @param {string} name from listed_name()
 * @returns {Buffer} a bsdtar pattern that matches only this name
 */
function name_pattern(name) {
  // bsdtar ignores this in an entry's name, but not in a pattern
  while (name.endsWith('/.')) name = name.slice(0, -2)

  const pattern = Buffer.from(name)
    .toString('latin1')
    .replace(/\\(?:([0-7]{3})|(.))|[*?[\]^$]/g, (match, octal, letter) => {
      if (octal) return String.fromCharCode(parseInt(octal, 8))
      if (letter) return C_ESCAPES[letter] ?? match
      return `\\${match}`
    })
  // without the $, it would also match what is below a directory of this name
  return Buffer.from(`${pattern}$\0`, 'latin1')
}

/**
 * @param {any} plugin
 * @param {any} connection
 * @param {string} in_file
 * @param {string} file
 * @param {any} ctx
 * @returns {Promise<{ name: string, fd: number }>} the tmp file holding the extracted file
 */
export async function unpackArchive(plugin, connection, in_file, file, ctx) {
  const t = await this.createTmp()
  ctx.tmpfiles.push(t)

  // an argument can't hold a name that isn't UTF-8
  const pattern = await this.createTmp()
  ctx.tmpfiles.push(pattern)
  await fs.promises.writeFile(pattern.name, name_pattern(file))

  connection.logdebug(plugin, `created tmp file: ${t.name} for file ${file}`)

  const tws = fs.createWriteStream(t.name)
  try {
    await this.timedOutSpawn(
      plugin,
      connection,
      plugin.bsdtar_path,
      ['-Oxf', in_file, '--null', '-T', pattern.name, '--passphrase', 'deliberately_invalid'],
      bsdtar_options,
      tws,
      ctx,
    )
  } catch (e) {
    connection.logdebug(plugin, e)
  }
  return t
}

// bsdtar takes a compressed text, such as a CSV file, for a list of file names in mtree format
const NOT_AN_ARCHIVE = /^bsdtar: Missing type keyword in mtree/m

/**
 * @param {any} plugin
 * @param {any} connection
 * @param {string} in_file
 * @param {any} ctx
 * @returns {Promise<string[]>} those listed before an error, when the archive is damaged
 */
export async function listArchive(plugin, connection, in_file, ctx) {
  let lines
  try {
    lines = await this.timedOutSpawn(
      plugin,
      connection,
      plugin.bsdtar_path,
      ['-tf', in_file, '--passphrase', 'deliberately_invalid'],
      bsdtar_options,
      null,
      ctx,
    )
  } catch (e) {
    connection.logdebug(plugin, e)
    lines = NOT_AN_ARCHIVE.test(e.stderr) ? '' : (e.output ?? '')
  }
  return lines.split(/\r?\n/).filter(Boolean).map(listed_name)
}

export function deleteTempFiles(plugin, connection, ctx) {
  for (const { name, remove } of ctx.tmpfiles) {
    remove(() => connection.logdebug(plugin, `deleted tempfile: ${name}`))
  }
}

/**
 * @param {any} plugin
 * @param {any} connection
 * @param {string} in_file
 * @param {string} prefix
 * @param {string} file
 * @param {number} depth
 * @param {any} ctx
 * @returns {Promise<string[]>}
 */
export async function processFile(plugin, connection, in_file, prefix, file, depth, ctx) {
  let result = [(prefix ? `${prefix}/` : '') + file]

  connection.logdebug(plugin, `found file: ${prefix ? `${prefix}/` : ''}${file} depth=${depth}`)

  if (!plugin.isArchive(plugin.file_extension(file))) {
    return result
  }

  connection.logdebug(plugin, `need to extract file: ${prefix ? `${prefix}/` : ''}${file}`)

  let t
  try {
    t = await run_limited(ctx, plugin.cfg.archive.max_processes, () =>
      this.unpackArchive(plugin, connection, in_file, file, ctx),
    )
  } catch (err) {
    // rejecting would delete the tmp files while others are still being extracted
    ctx.error ??= err
  }
  if (is_stopped(ctx)) return result

  try {
    result = result.concat(
      await this.listFiles(plugin, connection, t.name, (prefix ? `${prefix}/` : '') + file, depth + 1, ctx),
    )
  } catch (e) {
    connection.logdebug(plugin, e)
  }

  return result
}

/**
 * @param {any} plugin
 * @param {any} connection
 * @param {string} in_file
 * @param {string} prefix
 * @param {number} depth
 * @param {any} ctx
 * @returns {Promise<string[]>}
 */
export async function listFiles(plugin, connection, in_file, prefix, depth, ctx) {
  const result = []
  depth = depth || 0

  if (ctx.timeouted) {
    connection.logdebug(
      plugin,
      `already timeouted, not going to process ${prefix ? `${prefix}/` : ''}${in_file}`,
    )
    return result
  }

  if (is_stopped(ctx)) return result

  if (depth >= plugin.cfg.archive.max_depth) {
    ctx.depthExceeded = true
    connection.logdebug(plugin, `hit maximum depth with ${prefix ? `${prefix}/` : ''}${in_file}`)
    return result
  }

  const fls =
    (await run_limited(ctx, plugin.cfg.archive.max_processes, () =>
      this.listArchive(plugin, connection, in_file, ctx),
    )) ?? []

  if (add_to_total(ctx, 'entries', fls.length) > plugin.cfg.archive.max_total_entries) {
    ctx.entriesExceeded = true
    connection.logdebug(plugin, `archive entry count exceeded with ${prefix ? `${prefix}/` : ''}${in_file}`)
    return result
  }

  // bsdtar extracts those with the same name together, and only one would be inspected
  const seen = new Set()
  const repeated = new Set()
  for (const file of fls) {
    const name = entry_path(file)
    if (seen.has(name)) repeated.add(name)
    seen.add(name)
  }
  if (repeated.size) {
    ctx.duplicated ||= fls.some(
      (file) => plugin.isArchive(plugin.file_extension(file)) && repeated.has(entry_path(file)),
    )
  }

  await Promise.all(
    fls.map(async (file) => {
      const output = await this.processFile(plugin, connection, in_file, prefix, file, depth, ctx)
      result.push(...output)
    }),
  )

  connection.loginfo(
    plugin,
    `finish (${prefix ? `${prefix}/` : ''}${in_file}): count=${result.length} depth=${depth}`,
  )
  return result
}

// Those with a refusal come first: a temporary failure must not hide one
const extraction_failures = [
  {
    flag: 'bytesExceeded',
    message: 'archive total bytes exceeded',
    refusal: 'Message contains an archive whose decompressed size exceeds the limit',
  },
  {
    flag: 'entriesExceeded',
    message: 'archive total entries exceeded',
    refusal: 'Message contains an archive whose entry count exceeds the limit',
  },
  {
    flag: 'depthExceeded',
    message: 'maximum archive depth exceeded',
    refusal: 'Message contains nested archives exceeding the maximum depth',
  },
  {
    flag: 'duplicated',
    message: 'nested archives with the same name',
    refusal: 'Message contains nested archives with the same name',
  },
  { flag: 'encrypted', message: 'archive encrypted', refusal: 'Message contains encrypted archive' },
  { flag: 'timeouted', message: 'archive extraction timeouted' },
  { flag: 'error', message: 'archive extraction failed' },
]

/**
 * Rejects with an Error that has the `files` found so far, and a `refusal` for
 * the client when the message must be denied.
 *
 * @param {any} connection
 * @param {string} f path of the archive on disk
 * @param {string} archive_file_name
 * @returns {Promise<string[]>} the file names in the archive and its nested archives
 */
export async function unarchive_recursive(connection, f, archive_file_name) {
  if (this.archives_disabled) {
    connection.logdebug(this, 'archive support disabled')
    return []
  }

  const ctx = {
    tmpfiles: [],
    timeouted: false,
    encrypted: false,
    depthExceeded: false,
    bytesExceeded: false,
    entriesExceeded: false,
    duplicated: false,
    deadline: Date.now() + this.cfg.timeout,
    error: undefined,
    // shared by every archive of the message
    totals: connection.transaction ? (connection.transaction.notes.attachment_totals ??= {}) : {},
  }

  const timer = setTimeout(() => {
    ctx.timeouted = true
  }, this.cfg.timeout)

  let files
  try {
    files = await this.listFiles(this, connection, f, archive_file_name, 0, ctx)
  } finally {
    clearTimeout(timer)
    this.deleteTempFiles(this, connection, ctx)
  }

  if (this.cfg.archive.allow_encrypted) ctx.encrypted = false

  const failure = extraction_failures.find(({ flag }) => ctx[flag])
  if (!failure) return files

  const detail = ctx.error && failure.flag === 'error' ? `: ${ctx.error.message}` : ''
  throw Object.assign(new Error(failure.message + detail), { refusal: failure.refusal, files })
}

export function compute_and_log_md5sum(connection, ctype, filename, stream) {
  const plugin = this
  const txn = connection.transaction // unset by a disconnect, after which the stream can still end
  const md5 = crypto.createHash('md5')
  let bytes = 0

  stream.on('data', (data) => {
    md5.update(data)
    bytes += data.length
  })

  stream.once('end', () => {
    stream.pause()

    const digest = md5.digest('hex') || ''
    const ct = plugin.content_type(connection, ctype, txn)

    txn.notes.attachments.push({
      ctype: ct,
      filename,
      extension: plugin.file_extension(filename),
      md5: digest,
    })

    txn.results.push(plugin, {
      attach: {
        file: filename,
        ctype: ct,
        md5: digest,
        bytes,
      },
    })
    connection.loginfo(plugin, `file="${filename}" ctype="${ctype}" md5=${digest} bytes=${bytes}`)
  })
}

/**
 * Windows saves `evil.exe.` as `evil.exe`, and bsdtar extracts `evil.exe/.` as `evil.exe`
 *
 * @param {string} name
 * @returns {string} name without trailing dots and spaces, and the slashes before those
 */
function trim_name(name) {
  let end = name.length
  // a regular expression would take quadratic time. A final slash marks a directory.
  while (end && (/[\s.]/.test(name[end - 1]) || (end < name.length && name[end - 1] === '/'))) end--
  return name.slice(0, end)
}

/** @returns {string[]} the names, and those that some are saved as */
const with_saved_names = (names) => names.concat(names.map(trim_name).filter((name, i) => name !== names[i]))

/**
 * @param {string} filename
 * @returns {string} the lower-cased extension, or ''
 */
export function file_extension(filename) {
  if (!filename) return ''

  const ext_match = trim_name(filename).match(/\.([^. ]+)$/)
  if (!ext_match || !ext_match[1]) return ''

  return ext_match[1].toLowerCase()
}

/**
 * @param {any} connection
 * @param {string} ctype
 * @param {any} [txn]
 * @returns {string}
 */
export function content_type(connection, ctype, txn = connection.transaction) {
  const plugin = this

  const ct_match = ctype.match(plugin.re.ct)
  if (!ct_match || !ct_match[1]) return 'unknown/unknown'

  connection.logdebug(plugin, `found content type: ${ct_match[1]}`)
  txn.notes.attachment_ctypes.push(ct_match[1])
  return ct_match[1].toLowerCase()
}

/**
 * @param {string} file_ext with or without the leading dot
 * @returns {boolean}
 */
export function isArchive(file_ext) {
  const exts = this.cfg?.archive?.exts ?? false
  if (!exts) return false
  if (exts[file_ext]) return true
  if (file_ext && file_ext[0] === '.' && exts[file_ext.substring(1)]) return true
  return false
}

// A message can have several archives. The answer to one doesn't soften the refusal of another.
function set_result(txn, code, message) {
  if (txn.notes.attachment_result?.[0] === DENY) return
  txn.notes.attachment_result = [code, message]
}

async function save_stream(stream, file_name, signal) {
  const ws = addAbortSignal(signal, fs.createWriteStream(file_name))
  const saved = finished(ws)
  stream.pipe(ws)
  stream.resume()
  await saved
}

async function inspect_archive(plugin, connection, txn, filename, file_name) {
  connection.pause()
  let files
  try {
    files = await plugin.unarchive_recursive(connection, file_name, filename)
  } catch (err) {
    connection.logerror(plugin, err.message)
    files = err.files ?? []
    if (err.refusal) set_result(txn, DENY, err.refusal)
    else if (!connection.relaying) set_result(txn, DENYSOFT, 'Error unpacking archive')
  } finally {
    connection.resume()
  }
  txn.notes.attachment_archive_files = txn.notes.attachment_archive_files.concat(files)
}

const DROPPED = new Error('the message was dropped')

/** @type {WeakMap<object, Set<AbortController>>} the unfinished saves of a transaction */
const saves = new WeakMap()

// Haraka doesn't end the attachment streams of a message that it drops
export function hook_reset_transaction(next, connection) {
  for (const save of saves.get(connection.transaction) ?? []) save.abort(DROPPED)
  next()
}

async function save_and_inspect(plugin, connection, filename, stream) {
  const txn = connection.transaction // unset by a disconnect
  const save = new AbortController()
  if (!saves.has(txn)) saves.set(txn, new Set())
  saves.get(txn).add(save)
  stream.on('error', (err) => save.abort(err))

  const tmpfiles = []
  try {
    const t = await plugin.createTmp()
    tmpfiles.push(t)
    await save_stream(stream, t.name, save.signal)
    save.signal.throwIfAborted()
    await inspect_archive(plugin, connection, txn, filename, t.name)
  } catch (err) {
    const { message } = save.signal.reason ?? err
    if (save.signal.reason === DROPPED) connection.logdebug(plugin, message)
    else connection.logerror(plugin, `Error writing tempfile: ${message}`)
    set_result(txn, DENYSOFT, message)
  }
  saves.get(txn).delete(save)
  plugin.deleteTempFiles(plugin, connection, { tmpfiles })
  stream.resume()
}

export function start_attachment(connection, ctype, filename, body, stream) {
  const txn = connection?.transaction
  if (filename) txn.notes.attachment_files.push(filename)

  this.compute_and_log_md5sum(connection, ctype, filename, stream)

  if (filename) connection.logdebug(this, `found attachment file: ${filename}`)
  if (this.archives_disabled) return

  // Haraka passes only one of the names that the headers have
  const archive_name = [filename, ...header_filenames(body?.header)].find((name) =>
    this.isArchive(this.file_extension(name)),
  )
  if (!archive_name) return

  connection.logdebug(this, `found ${this.file_extension(archive_name)} on archive list`)
  txn.notes.attachment_count++

  stream.connection = connection
  stream.pause()

  save_and_inspect(this, connection, archive_name, stream).then(() => {
    txn.notes.attachment_count--
    if (txn.notes.attachment_count === 0) txn.notes.attachment_next?.()
  })
}

export function hook_data(next, connection) {
  if (!connection?.transaction) return next()
  const txn = connection?.transaction

  txn.parse_body = 1
  txn.notes.attachment_count = 0
  txn.notes.attachments = []
  txn.notes.attachment_ctypes = []
  txn.notes.attachment_files = []
  txn.notes.attachment_archive_files = []
  txn.attachment_hooks((ctype, filename, body, stream) => {
    this.start_attachment(connection, ctype, filename, body, stream)
  })
  next()
}

/**
 * @param {any} txn
 * @returns {string | false} the first disallowed extension found
 */
export function disallowed_extensions(txn) {
  if (!this.re.bad_extn) return false

  let bad = false
  for (const items of [txn.notes.attachment_files, txn.notes.attachment_archive_files]) {
    if (bad) continue
    if (!items || !Array.isArray(items)) continue
    for (const extn of with_saved_names(items)) {
      if (!this.re.bad_extn.test(extn)) continue
      bad = extn.split('.').slice(0).pop()
      break
    }
  }

  return bad
}

/**
 * @param {any} connection
 * @param {any} body a MIME part; its children are walked too
 * @param {string[]} out receives each part's Content-Type
 */
export function collect_ctypes(connection, body, out) {
  if (!body) return
  const ct = body.header && this.re.ct.exec(body.header.get('content-type'))
  if (ct) {
    connection.logdebug(this, `found content type: ${ct[1]}`)
    out.push(ct[1])
  }
  if (body.children) {
    for (const child of body.children) this.collect_ctypes(connection, child, out)
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g

/** @returns {string[]} the parts of a header value between semicolons that aren't quoted */
function split_params(value) {
  const params = []
  let quoted = false
  let start = 0
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '"') quoted = !quoted
    else if (value[i] === '\\' && quoted) i++
    else if (value[i] === ';' && !quoted) {
      params.push(value.slice(start, i))
      start = i + 1
    }
  }
  params.push(value.slice(start))
  return quoted ? params.concat(value.split(';')) : params
}

/** @returns {string[]} every name in a MIME part's headers */
function header_filenames(header) {
  return (
    ['content-disposition', 'content-type']
      .flatMap((name) => header?.get_all(name) ?? [])
      .map((value) => value.replace(/\r?\n/g, ''))
      // mail clients differ in which one of several names they use, and libmime returns only one
      .flatMap((value) => [value, ...split_params(value).map((param) => `x; ${param}`)])
      .map((value) => libmime.parseHeaderValue(value, { stripComments: true }).params)
      .flatMap(({ filename, name }) => [filename, name])
      .filter(Boolean)
      .map((name) => libmime.decodeWords(name).replace(CONTROL_CHARS, ''))
  )
}

/**
 * Haraka doesn't report an inline text part as an attachment, though it can have a file name.
 *
 * @param {any} body a MIME part; its children are walked too
 * @param {Set<string>} out receives the file names in each part's headers
 */
export function collect_filenames(body, out) {
  if (!body) return
  for (const name of header_filenames(body.header)) out.add(name)
  for (const child of body.children ?? []) this.collect_filenames(child, out)
}

export function check_attachments(next, connection) {
  const txn = connection?.transaction
  if (!txn) return next()

  const result = txn.notes.attachment_result
  if (result?.[0] === DENY) return next(...result)

  const ctypes = txn.notes.attachment_ctypes

  this.collect_ctypes(connection, txn.body, ctypes)
  const filenames = new Set(txn.notes.attachment_files)
  this.collect_filenames(txn.body, filenames)

  txn.notes.attachment_files = [...filenames]

  const bad_extn = this.disallowed_extensions(txn)
  if (bad_extn) {
    return next(DENY, `Message contains disallowed file extension (${bad_extn})`)
  }

  const ctypes_result = this.check_items_against_regexps(ctypes, this.re.ctype)
  if (ctypes_result) {
    connection.loginfo(this, `match ctype="${ctypes_result[0]}" regexp=/${ctypes_result[1]}/`)
    return next(DENY, `Message contains unacceptable content type (${ctypes_result[0]})`)
  }

  const files = with_saved_names(txn.notes.attachment_files)
  const files_result = this.check_items_against_regexps(files, this.re.file)
  if (files_result) {
    connection.loginfo(this, `match file="${files_result[0]}" regexp=/${files_result[1]}/`)
    return next(DENY, `Message contains unacceptable attachment (${files_result[0]})`)
  }

  const archive_files = with_saved_names(txn.notes.attachment_archive_files)
  const archives_result = this.check_items_against_regexps(archive_files, this.re.archive)
  if (archives_result) {
    connection.loginfo(this, `match file="${archives_result[0]}" regexp=/${archives_result[1]}/`)
    return next(DENY, `Message contains unacceptable attachment (${archives_result[0]})`)
  }

  if (result) return next(...result)
  next()
}

/**
 * @param {string[]} items
 * @param {RegExp[]} regexps
 * @returns {[string, RegExp] | false} the first match
 */
export function check_items_against_regexps(items, regexps) {
  if (!Array.isArray(regexps) || !Array.isArray(items)) return false
  if (!regexps?.length || !items?.length) return false

  for (const re of regexps) {
    for (const item of items) {
      if (re.test(item)) return [item, re]
    }
  }
  return false
}

export function wait_for_attachment_hooks(next, connection) {
  if (connection?.transaction?.notes?.attachment_count > 0) {
    connection.transaction.notes.attachment_next = next
  } else {
    next()
  }
}
