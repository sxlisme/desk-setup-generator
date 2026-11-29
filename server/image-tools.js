import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import sharp from 'sharp'

export const IMAGE_STORAGE_VERSION = 2
export const DEVICE_MAX_WIDTH = 300
export const WEBP_QUALITY = 82

const imageError = (message, status = 400) => Object.assign(new Error(message), { status })

export async function convertToWebp(buffer, purpose = 'device') {
  try {
    if (!['hero', 'device'].includes(purpose)) throw imageError('图片用途无效')
    let pipeline = sharp(buffer, { animated: true, limitInputPixels: 64 * 1024 * 1024 }).rotate()
    if (purpose === 'device') pipeline = pipeline.resize({ width: DEVICE_MAX_WIDTH, withoutEnlargement: true })
    return await pipeline.webp({ quality: WEBP_QUALITY, alphaQuality: 90, effort: 5, smartSubsample: true }).toBuffer()
  } catch {
    throw imageError('无法读取图片，请选择有效的 PNG、JPG、WebP、GIF 或 AVIF 图片')
  }
}

export function uploadedWebpName(purpose) {
  return `${Date.now()}-${randomBytes(8).toString('hex')}-${purpose}.webp`
}

function migratedWebpName(originalName, content, purpose) {
  const stem = path.parse(originalName).name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'image'
  const digest = createHash('sha256').update(content).digest('hex').slice(0, 16)
  return `${stem}-${purpose}-${digest}.webp`
}

function imageRoles(data) {
  const roles = new Map()
  const add = (url, role) => {
    if (!url?.startsWith('/uploads/')) return
    if (!roles.has(url)) roles.set(url, new Set())
    roles.get(url).add(role)
  }
  for (const device of data.devices) add(device.image, 'device')
  for (const template of data.templates) {
    add(template.config.heroImage, 'hero')
    for (const device of template.config.devices) add(device.image, 'device')
  }
  if (data.draft) {
    add(data.draft.config.heroImage, 'hero')
    for (const device of data.draft.config.devices) add(device.image, 'device')
  }
  return roles
}

function replaceImageReferences(data, heroUrls, deviceUrls) {
  const replace = (value, urls) => urls.get(value) || value
  for (const device of data.devices) device.image = replace(device.image, deviceUrls)
  for (const template of data.templates) {
    template.config.heroImage = replace(template.config.heroImage, heroUrls)
    for (const device of template.config.devices) device.image = replace(device.image, deviceUrls)
  }
  if (data.draft) {
    data.draft.config.heroImage = replace(data.draft.config.heroImage, heroUrls)
    for (const device of data.draft.config.devices) device.image = replace(device.image, deviceUrls)
  }
}

export async function normalizeImageBundleToWebp(bundle) {
  const data = structuredClone(bundle.data)
  const roles = imageRoles(bundle.data)
  const heroUrls = new Map()
  const deviceUrls = new Map()
  const files = []
  const names = new Set()
  const trustedWebp = bundle.data.imageStorageVersion === IMAGE_STORAGE_VERSION
  for (const file of bundle.files) {
    const oldUrl = `/uploads/${file.name}`
    const purposes = roles.get(oldUrl) || new Set(['device'])
    let metadata
    const trustedFile = trustedWebp && file.name.toLowerCase().endsWith('.webp')
    if (trustedFile) {
      try { metadata = await sharp(file.content, { limitInputPixels: 64 * 1024 * 1024 }).metadata() }
      catch { throw imageError('备份中包含无法读取的 WebP 图片') }
      if (metadata.format !== 'webp') throw imageError('备份中包含格式错误的 WebP 图片')
    }
    for (const purpose of purposes) {
      const reusable = trustedFile && (purpose === 'hero' || metadata.width <= DEVICE_MAX_WIDTH)
      const content = reusable ? file.content : await convertToWebp(file.content, purpose)
      const name = reusable && purposes.size === 1 ? file.name : migratedWebpName(file.name, content, purpose)
      const target = purpose === 'hero' ? heroUrls : deviceUrls
      target.set(oldUrl, `/uploads/${name}`)
      if (!names.has(name)) {
        names.add(name)
        files.push({ name, content })
      }
    }
  }
  replaceImageReferences(data, heroUrls, deviceUrls)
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
