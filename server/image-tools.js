import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import sharp from 'sharp'

export const IMAGE_STORAGE_VERSION = 1
export const MAX_IMAGE_EDGE = 3200
export const WEBP_QUALITY = 82

const imageError = (message, status = 400) => Object.assign(new Error(message), { status })

export async function convertToWebp(buffer) {
  try {
    return await sharp(buffer, { animated: true, limitInputPixels: 64 * 1024 * 1024 })
      .rotate()
      .resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY, alphaQuality: 90, effort: 5, smartSubsample: true })
      .toBuffer()
  } catch {
    throw imageError('无法读取图片，请选择有效的 PNG、JPG、WebP、GIF 或 AVIF 图片')
  }
}

export function uploadedWebpName() {
  return `${Date.now()}-${randomBytes(8).toString('hex')}.webp`
}

function migratedWebpName(originalName, content) {
  const stem = path.parse(originalName).name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'image'
  const digest = createHash('sha256').update(content).digest('hex').slice(0, 16)
  return `${stem}-${digest}.webp`
}

function replaceImageReferences(data, urls) {
  const replace = value => urls.get(value) || value
  for (const device of data.devices) device.image = replace(device.image)
  for (const template of data.templates) {
    template.config.heroImage = replace(template.config.heroImage)
    for (const device of template.config.devices) device.image = replace(device.image)
  }
  if (data.draft) {
    data.draft.config.heroImage = replace(data.draft.config.heroImage)
    for (const device of data.draft.config.devices) device.image = replace(device.image)
  }
}

export async function normalizeImageBundleToWebp(bundle) {
  const data = structuredClone(bundle.data)
  const urls = new Map()
  const files = []
  const names = new Set()
  const trustedWebp = bundle.data.imageStorageVersion === IMAGE_STORAGE_VERSION
  for (const file of bundle.files) {
    let content
    let name
    if (trustedWebp && file.name.toLowerCase().endsWith('.webp')) {
      let metadata
      try { metadata = await sharp(file.content, { limitInputPixels: 64 * 1024 * 1024 }).metadata() }
      catch { throw imageError('备份中包含无法读取的 WebP 图片') }
      if (metadata.format !== 'webp' || metadata.width > MAX_IMAGE_EDGE || metadata.height > MAX_IMAGE_EDGE) throw imageError('备份中的 WebP 图片不符合尺寸要求')
      content = file.content
      name = file.name
    } else {
      content = await convertToWebp(file.content)
      name = migratedWebpName(file.name, content)
    }
    urls.set(`/uploads/${file.name}`, `/uploads/${name}`)
    if (!names.has(name)) {
      names.add(name)
      files.push({ name, content })
    }
  }
  replaceImageReferences(data, urls)
  data.imageStorageVersion = IMAGE_STORAGE_VERSION
  return { data, files }
}

export async function migrateImagesToWebp({ db, dataDir, uploadDir, safeFile }) {
  const files = fs.readdirSync(uploadDir)
    .filter(safeFile)
    .filter(name => fs.lstatSync(path.join(uploadDir, name)).isFile())
  const needsMigration = db.data.imageStorageVersion !== IMAGE_STORAGE_VERSION || files.some(name => !name.toLowerCase().endsWith('.webp'))
  if (!needsMigration) return { migrated: false, files: files.length, beforeBytes: 0, afterBytes: 0 }

  const staging = fs.mkdtempSync(path.join(dataDir, '.webp-migration-'))
  const previousUploads = `${staging}-previous`
  const oldData = structuredClone(db.data)
  let beforeBytes = 0
  let moved = false

  try {
    const sourceFiles = files.map(name => {
      const content = fs.readFileSync(path.join(uploadDir, name))
      beforeBytes += content.length
      return { name, content }
    })
    const normalized = await normalizeImageBundleToWebp({ data: db.data, files: sourceFiles })
    let afterBytes = 0
    for (const file of normalized.files) {
      fs.writeFileSync(path.join(staging, file.name), file.content, { mode: 0o600 })
      afterBytes += file.content.length
    }

    normalized.data.revision = randomBytes(12).toString('hex')
    fs.renameSync(uploadDir, previousUploads)
    moved = true
    fs.renameSync(staging, uploadDir)
    db.data = normalized.data
    await db.write()
    fs.rmSync(previousUploads, { recursive: true, force: true })
    return { migrated: true, files: files.length, beforeBytes, afterBytes }
  } catch (error) {
    db.data = oldData
    if (moved) {
      fs.rmSync(uploadDir, { recursive: true, force: true })
      fs.renameSync(previousUploads, uploadDir)
      await db.write()
    }
    throw error
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
    fs.rmSync(previousUploads, { recursive: true, force: true })
  }
}
