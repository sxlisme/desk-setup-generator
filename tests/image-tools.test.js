import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { migrateImagesToWebp } from '../server/image-tools.js'
import { safeFile } from '../server/data-tools.js'

test('legacy images keep full-size heroes, bound device width and update every reference atomically', async t => {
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
  assert.equal(files.length, 2)
  const heroFile = files.find(name => name.includes('-hero-'))
  const deviceFile = files.find(name => name.includes('-device-'))
  assert(heroFile);assert(deviceFile)
  const heroMetadata = await sharp(path.join(uploadDir, heroFile)).metadata()
  const deviceMetadata = await sharp(path.join(uploadDir, deviceFile)).metadata()
  assert.equal(heroMetadata.format, 'webp')
  assert.equal(heroMetadata.width, 4200)
  assert.equal(heroMetadata.height, 2100)
  assert.equal(deviceMetadata.format, 'webp')
  assert.equal(deviceMetadata.width, 300)
  assert.equal(deviceMetadata.height, 150)
  const heroUrl = `/uploads/${heroFile}`
  const deviceUrl = `/uploads/${deviceFile}`
  assert.equal(db.data.devices[0].image, deviceUrl)
  assert.equal(db.data.templates[0].config.heroImage, heroUrl)
  assert.equal(db.data.templates[0].config.devices[0].image, deviceUrl)
  assert.equal(db.data.draft.config.heroImage, heroUrl)
  assert.equal(db.data.draft.config.devices[0].image, deviceUrl)
  assert.equal((await migrateImagesToWebp({ db, dataDir, uploadDir, safeFile })).migrated, false)

  const stableData = structuredClone(db.data)
  const stableWebps = new Map(files.map(name => [name,fs.readFileSync(path.join(uploadDir,name))]))
  fs.writeFileSync(path.join(uploadDir, 'broken.jpg'), Buffer.from('not an image'))
  await assert.rejects(migrateImagesToWebp({ db, dataDir, uploadDir, safeFile }), /无法读取图片/)
  assert.deepEqual(db.data, stableData)
  for (const [name,content] of stableWebps) assert.deepEqual(fs.readFileSync(path.join(uploadDir,name)),content)
  assert.equal(fs.readFileSync(path.join(uploadDir, 'broken.jpg')).toString(), 'not an image')
})
