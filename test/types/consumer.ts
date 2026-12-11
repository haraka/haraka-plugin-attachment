import * as attachment from 'haraka-plugin-attachment'

const ext: string = attachment.file_extension('photo.JPG')
const archive: boolean = attachment.isArchive('.zip')
const opts: Record<string, true> | false = attachment.options_to_object('zip gz')
const match: [string, RegExp] | false = attachment.check_items_against_regexps(['a.exe'], [/\.exe$/])
const ct: RegExp = attachment.re.ct
const files: Promise<string[]> = attachment.unarchive_recursive({}, '/tmp/a.zip', 'a.zip')
const bsdtar: Promise<string> = attachment.find_bsdtar_path()
const tmpfile: Promise<{ name: string; fd: number }> = attachment.createTmp()

const hooks: Array<(...args: any[]) => unknown> = [
  attachment.register,
  attachment.load_tmp_module,
  attachment.load_attachment_ini,
  attachment.hook_init_master,
  attachment.hook_init_child,
  attachment.load_disallowed_extns,
  attachment.load_n_compile_re,
  attachment.timedOutSpawn,
  attachment.unpackArchive,
  attachment.listArchive,
  attachment.deleteTempFiles,
  attachment.processFile,
  attachment.listFiles,
  attachment.compute_and_log_md5sum,
  attachment.content_type,
  attachment.start_attachment,
  attachment.hook_data,
  attachment.disallowed_extensions,
  attachment.collect_ctypes,
  attachment.check_attachments,
  attachment.wait_for_attachment_hooks,
]

// @ts-expect-error filename is a string
attachment.file_extension(42)

export { ext, archive, opts, match, ct, files, bsdtar, tmpfile, hooks }
