import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { addAbortSignal } from 'node:stream'
import { finished } from 'node:stream/promises'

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

export function load_disallowed_extns() {
  if (!this.cfg.main.disallowed_extensions) {
    if (this.re) delete this.re.bad_extn
    return
  }

  const extnList = this.cfg.main.disallowed_extensions
    .replace(/\s+/g, ' ')
    .split(/[;, ]/)
    .map((e) => e.trim())
    .filter(Boolean)
    .join('|')

  if (!this.re) this.re = {}
  this.re.bad_extn = new RegExp(`\\.(?:${extnList})$`, 'i')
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

  const res = {}
  for (const opt of options.toLowerCase().replace(/\s+/g, ' ').split(/[;, ]/)) {
    if (!opt) continue
    res[opt.trim()] = true
  }

  if (Object.keys(res).length) return res
  return false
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

/**
 * @param {any} plugin
 * @param {any} connection
 * @param {string} cmd_path
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} env
 * @param {NodeJS.WritableStream | null} pipe_stdout_ws
 * @param {any} ctx
 * @returns {Promise<string>} stdout, when it isn't piped
 */
export async function timedOutSpawn(plugin, connection, cmd_path, args, env, pipe_stdout_ws, ctx) {
  connection.logdebug(plugin, `running "${cmd_path} ${args.join(' ')}"`)

  return new Promise(function (resolve, reject) {
    let output = ''
    const p = spawn(cmd_path, args, env)

    let timeout = false
    const timer = setTimeout(() => {
      timeout = ctx.timeouted = true
      p.kill()

      reject(`command "${cmd_path} ${args}" timed out`)
    }, plugin.cfg.timeout)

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
        output += data
        if (add_to_total(ctx, 'listed', data.length) > max_total_entries * MAX_LISTED_NAME) {
          ctx.entriesExceeded = true
          p.kill()
        }
      })
    }

    p.stderr.on('data', (data) => {
      if (String(data).includes('Incorrect passphrase')) {
        ctx.encrypted = true
      }
      connection.logdebug(plugin, `"${cmd_path} ${args.join(' ')}": ${data}`)
    })

    // 'exit' can fire before stdout is drained and before the piped file is written
    p.on('close', (code, signal) => {
      if (timeout) return
      clearTimeout(timer)

      if (code && code > 0) {
        return reject(`"${cmd_path} ${args.join(' ')}" returned error code: ${code}`)
      }

      if (signal) {
        return reject(`"${cmd_path} ${args.join(' ')}" terminated by signal: ${signal}`)
      }

      if (pipe_stdout_ws) {
        // a failed write is in ctx.error
        finished(pipe_stdout_ws)
          .catch(() => {})
          .then(() => resolve(output))
      } else {
        resolve(output)
      }
    })
  })
}

/** @returns {Promise<{ name: string, fd: number }>} */
export function createTmp() {
  return new Promise((resolve, reject) => {
    tmp.file((err, tmpfile, fd) => {
      if (err) return reject(err)
      resolve({ name: tmpfile, fd })
    })
  })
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
  ctx.tmpfiles.push([t.fd, t.name])

  connection.logdebug(plugin, `created tmp file: ${t.name} (fd=${t.fd}) for file ${file}`)

  const tws = fs.createWriteStream(t.name)
  try {
    await this.timedOutSpawn(
      plugin,
      connection,
      plugin.bsdtar_path,
      ['-Oxf', in_file, `--include=${file}`, '--passphrase', 'deliberately_invalid'],
      { cwd: '/tmp', env: { LANG: 'C' } },
      tws,
      ctx,
    )
  } catch (e) {
    connection.logdebug(plugin, e)
  }
  return t
}

/**
 * @param {any} plugin
 * @param {any} connection
 * @param {string} in_file
 * @param {any} ctx
 * @returns {Promise<string[]>}
 */
export async function listArchive(plugin, connection, in_file, ctx) {
  try {
    const lines = await this.timedOutSpawn(
      plugin,
      connection,
      plugin.bsdtar_path,
      ['-tf', in_file, '--passphrase', 'deliberately_invalid'],
      { cwd: '/tmp', env: { LANG: 'C' } },
      null,
      ctx,
    )
    return String(lines)
      .split(/\r?\n/)
      .filter((fl) => fl)
  } catch (e) {
    connection.logdebug(plugin, e)
    return []
  }
}

export function deleteTempFiles(plugin, connection, ctx) {
  for (const [fd, name] of ctx.tmpfiles) {
    fs.close(fd, () => {
      connection.logdebug(plugin, `closed fd: ${fd}`)
      fs.unlink(name, () => {
        connection.logdebug(plugin, `deleted tempfile: ${name}`)
      })
    })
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

  if (!plugin.isArchive(path.extname(file.toLowerCase()))) {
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
 * @param {string} filename
 * @returns {string} the lower-cased extension, or ''
 */
export function file_extension(filename) {
  if (!filename) return ''

  const ext_match = filename.match(/\.([^. ]+)$/)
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
    const { name, fd } = await plugin.createTmp()
    tmpfiles.push([fd, name])
    await save_stream(stream, name, save.signal)
    save.signal.throwIfAborted()
    await inspect_archive(plugin, connection, txn, filename, name)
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

  if (!filename) return

  connection.logdebug(this, `found attachment file: ${filename}`)
  const file_ext = this.file_extension(filename)
  if (this.archives_disabled || !this.isArchive(file_ext)) return

  connection.logdebug(this, `found ${file_ext} on archive list`)
  txn.notes.attachment_count++

  stream.connection = connection
  stream.pause()

  save_and_inspect(this, connection, filename, stream).then(() => {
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
    for (const extn of items) {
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

export function check_attachments(next, connection) {
  const txn = connection?.transaction
  if (!txn) return next()

  if (txn.notes.attachment_result) {
    const result = txn.notes.attachment_result
    return next(result[0], result[1])
  }

  const ctypes = txn.notes.attachment_ctypes

  this.collect_ctypes(connection, txn.body, ctypes)

  const bad_extn = this.disallowed_extensions(txn)
  if (bad_extn) {
    return next(DENY, `Message contains disallowed file extension (${bad_extn})`)
  }

  const ctypes_result = this.check_items_against_regexps(ctypes, this.re.ctype)
  if (ctypes_result) {
    connection.loginfo(this, `match ctype="${ctypes_result[0]}" regexp=/${ctypes_result[1]}/`)
    return next(DENY, `Message contains unacceptable content type (${ctypes_result[0]})`)
  }

  const files = txn.notes.attachment_files
  const files_result = this.check_items_against_regexps(files, this.re.file)
  if (files_result) {
    connection.loginfo(this, `match file="${files_result[0]}" regexp=/${files_result[1]}/`)
    return next(DENY, `Message contains unacceptable attachment (${files_result[0]})`)
  }

  const archive_files = txn.notes.attachment_archive_files
  const archives_result = this.check_items_against_regexps(archive_files, this.re.archive)
  if (archives_result) {
    connection.loginfo(this, `match file="${archives_result[0]}" regexp=/${archives_result[1]}/`)
    return next(DENY, `Message contains unacceptable attachment (${archives_result[0]})`)
  }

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
