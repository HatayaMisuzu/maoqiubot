import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from '@playwright/test'
import { startServer } from '../server/index.ts'

test('backup CLI restore --without-access omits the saved access configuration', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-cli-restore-access-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const source = join(root, 'source')
  const backup = join(root, 'backup')
  const restored = join(root, 'restored')
  const app = startServer({ port: 0, dataDir: source, chat: false })
  await once(app.server, 'listening')
  const close = app.close()
  app.server.closeAllConnections()
  await close

  writeFileSync(join(source, 'access.local.json'), JSON.stringify({
    ownerToken: 'synthetic-owner-token-' + 'o'.repeat(24),
    nodes: { local: 'synthetic-node-token-' + 'n'.repeat(24) }
  }))
  const save = spawnSync(process.execPath, ['scripts/backup.ts', 'save', source, backup], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 30_000
  })
  assert.equal(save.status, 0, save.stderr)
  assert.ok(readdirSync(backup).includes('access.local.json'), 'the fixture backup should include the access file')

  const restore = spawnSync(process.execPath,
    ['scripts/backup.ts', 'restore', backup, restored, '--without-access'],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 })
  assert.equal(restore.status, 0, restore.stderr)
  assert.equal(readdirSync(restored).includes('access.local.json'), false)
})

test('image draft thumbnails reuse URLs on redraw and revoke them on removal, send, and view disposal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-thumbnail-lifecycle-'))
  let app
  let browser
  t.after(async () => {
    if (browser) await browser.close()
    if (app) {
      const close = app.close()
      app.server.closeAllConnections()
      await close
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  app = startServer({ port: 0, dataDir: root, chat: false })
  await once(app.server, 'listening')
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL)
    const revoke = URL.revokeObjectURL.bind(URL)
    window.__thumbnailUrls = { created: [], revoked: [] }
    URL.createObjectURL = blob => {
      const value = create(blob)
      window.__thumbnailUrls.created.push(value)
      return value
    }
    URL.revokeObjectURL = value => {
      window.__thumbnailUrls.revoked.push(value)
      return revoke(value)
    }
  })

  const baseUrl = 'http://127.0.0.1:' + app.server.address().port
  await page.goto(baseUrl + '/login?ticket=' + app.ticket)
  await page.evaluate(() => { location.hash = '#chat?instance=main&draft=1' })
  await page.locator('#input').waitFor()
  const image = {
    name: 'thumbnail-fixture.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8xoAAAAASUVORK5CYII=', 'base64')
  }
  const stats = () => page.evaluate(() => ({
    created: [...window.__thumbnailUrls.created], revoked: [...window.__thumbnailUrls.revoked]
  }))

  await page.locator('#compose input[type=file]').setInputFiles(image)
  await page.locator('#compose img.chip-thumb').waitFor()
  assert.deepEqual((await stats()).created.length, 1)

  // Force the real composer render path while retaining the same draft/file.
  // The chat module owns the URL cache, so a newly-rendered composer must reuse it.
  await page.evaluate(async () => {
    document.getElementById('compose').dataset.key = ''
    const { chat } = await import('/chat.js')
    chat({}).draw()
  })
  assert.equal((await stats()).created.length, 1)
  assert.equal((await stats()).revoked.length, 0)

  // Leaving chat tears down the mounted composer and releases the draft URL.
  await page.evaluate(() => { location.hash = '#home' })
  await page.waitForFunction(() => document.getElementById('heading')?.textContent === '项目与空间目录')
  assert.equal((await stats()).revoked.length, 1)

  // Returning to the draft recreates one live URL; removing the file releases it.
  await page.evaluate(() => { location.hash = '#chat?instance=main&draft=1' })
  await page.locator('#compose img.chip-thumb').waitFor()
  assert.equal((await stats()).created.length, 2)
  await page.locator('#compose .chip').filter({ hasText: 'thumbnail-fixture.png' }).click()
  assert.equal((await stats()).revoked.length, 2)

  // Successful send removes the image from the draft and releases its URL.
  await page.locator('#compose input[type=file]').setInputFiles({ ...image, name: 'sent-image.png' })
  await page.locator('#input').fill('发送这张合成图片')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('#input').waitFor()
  await page.waitForFunction(() => window.__thumbnailUrls.created.length === 3 && window.__thumbnailUrls.revoked.length === 3)
  assert.deepEqual(errors, [])
})
