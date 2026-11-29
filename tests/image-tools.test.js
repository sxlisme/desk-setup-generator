import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { migrateImagesToWebp } from '../server/image-tools.js'
import { safeFile } from '../server/data-tools.js'

test('legacy images migrate atomically to bounded WebP files and update every reference', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-webp-'))
  const uploadDir = path.join(dataDir, 'uploads')
  fs.mkdirSync(uploadDir)
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))

  const source = await sharp({
    create: { width: 4200, height: 2100, channels: 3, background: { r: 45, g: 110, b: 170 } }
  }).png().toBuffer()
  fs.writeFileSync(path.join(uploadDir, 'legacy-photo.png'), source)
  const legacyUrl = '/uploads/legacy-photo.png'
  const config = { heroImage: legacyUrl, devices: [{ id: 'snapshot', name: '快照', type: '显示器', image: legacyUrl }] }
  const db = {
    data: {
      types: ['显示器'],
      devices: [{ id: 'device', name: '设备', type: '显示器', image: legacyUrl }],
      templates: [{ id: 'template', name: '模板', createdAt: new Date().toISOString(), config: structuredClone(config) }],
      draft: { templateId: 'template', config: structuredClone(config) },
      revision: 'legacy'
    },
    async write() { fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(this.data)) }
  }

  const result = await migrateImagesToWebp({ db, dataDir, uploadDir, safeFile })
  assert.equal(result.migrated, true)
  assert.equal(result.files, 1)
  assert(result.afterBytes < result.beforeBytes)
  const files = fs.readdirSync(uploadDir)
  assert.equal(files.length, 1)
  assert.match(files[0], /\.webp$/)
  const metadata = await sharp(path.join(uploadDir, files[0])).metadata()
  assert.equal(metadata.format, 'webp')
  assert.equal(metadata.width, 3200)
  assert.equal(metadata.height, 1600)
  const migratedUrl = `/uploads/${files[0]}`
  assert.equal(db.data.devices[0].image, migratedUrl)
  assert.equal(db.data.templates[0].config.heroImage, migratedUrl)
  assert.equal(db.data.templates[0].config.devices[0].image, migratedUrl)
  assert.equal(db.data.draft.config.heroImage, migratedUrl)
  assert.equal(db.data.draft.config.devices[0].image, migratedUrl)
  assert.equal((await migrateImagesToWebp({ db, dataDir, uploadDir, safeFile })).migrated, false)

  const stableData = structuredClone(db.data)
  const stableWebp = fs.readFileSync(path.join(uploadDir, files[0]))
  fs.writeFileSync(path.join(uploadDir, 'broken.jpg'), Buffer.from('not an image'))
  await assert.rejects(migrateImagesToWebp({ db, dataDir, uploadDir, safeFile }), /无法读取图片/)
  assert.deepEqual(db.data, stableData)
  assert.deepEqual(fs.readFileSync(path.join(uploadDir, files[0])), stableWebp)
  assert.equal(fs.readFileSync(path.join(uploadDir, 'broken.jpg')).toString(), 'not an image')
})
