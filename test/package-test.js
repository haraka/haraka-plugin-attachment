import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)

describe('package entry', () => {
  it('import() exposes the plugin', async () => {
    const plugin = await import('haraka-plugin-attachment')
    assert.equal(typeof plugin.register, 'function')
    assert.equal(typeof plugin.check_attachments, 'function')
    assert.equal(plugin.hook_init_child, plugin.hook_init_master)
  })

  it('require() returns the same module, as plugin loaders do', async () => {
    const plugin = require('haraka-plugin-attachment')
    const esm = await import('haraka-plugin-attachment')
    assert.equal(plugin.check_attachments, esm.check_attachments)
  })

  it('rejects deep imports', async () => {
    await assert.rejects(import('haraka-plugin-attachment/config/attachment.ini'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    })
  })
})
