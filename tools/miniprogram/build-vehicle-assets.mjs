import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../miniprogram')
const assets = path.join(project, 'vehicle-assets')
const MAX_GROUP = 1.75 * 1024 * 1024, MAX_MAIN = 2 * 1024 * 1024, MAX_TOTAL = 19 * 1024 * 1024
const sha = data => crypto.createHash('sha256').update(data).digest('hex')
const fail = message => { throw new Error(message) }
const args = process.argv.slice(2), sourceIndex = args.indexOf('--source'), showroomIndex = args.indexOf('--showroom-source')
const source = sourceIndex >= 0 ? path.resolve(args[sourceIndex + 1] || fail('Missing source directory')) : null
const showroomSource = showroomIndex >= 0 ? path.resolve(args[showroomIndex + 1] || fail('Missing showroom directory')) : null
const pattern = /^(m3|m3h|m3hp|my|myjs|myj|myjp|ms|mx)_([A-Z0-9]{4})_([A-Z0-9]{4,5})\.png$/
const json = value => JSON.stringify(value, null, 2) + '\n'
function write(file, content) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content) }
function groupsFor(rows) {
  const groups = []
  for (const row of rows) {
    if (row.bytes > MAX_GROUP) fail(`Image exceeds group budget: ${row.file}`)
    let group = groups[groups.length - 1]
    if (!group || group.bytes + row.bytes > MAX_GROUP) { group = { name: `vehicle-assets-${groups.length + 1}`, bytes: 0, rows: [] }; groups.push(group) }
    group.rows.push(row); group.bytes += row.bytes
  }
  return groups
}
function expected(rows) {
  const groups = groupsFor(rows), runtime = {}, entries = []
  for (const group of groups) for (const row of group.rows) {
    const assetPath = `/${group.name}/images/${row.file}`, assetKey = row.file.slice(0, -4)
    runtime[assetKey] = { assetPath, packageName: group.name }
    entries.push({ ...row, assetKey, assetPath, packageName: group.name })
  }
  return { groups, runtime, entries }
}
function generated(rows) {
  const result = expected(rows)
  const config = result.groups.map(group => ({ root: group.name, name: group.name, pages: ['index'] }))
  const typescript = '// Generated deterministically from the committed original App PNG copies. No image imports.\n' +
    'export const vehicleVisualAssets: Record<string, { assetPath: string; packageName: string }> = ' + json(result.runtime).trimEnd() + '\n'
  const packages = '// Generated public resource subpackages; no user-facing business pages.\nexport const vehicleAssetPackages = ' + json(config).trimEnd() + '\n'
  const nativeManifest = '// Public string paths only; deliberately outside Webpack.\nmodule.exports = ' + json(result.runtime).trimEnd() + '\n'
  const loaders = '// Native require.async is retained in this module scope.\nmodule.exports = {\n' + result.groups.map(group =>
    `  '${group.name}': function () { return require.async('../../${group.name}/ready.js') }`).join(',\n') + '\n}\n'
  return { ...result, config, typescript, packages, nativeManifest, loaders }
}
function showroomGenerated(rows) {
  const groups = []
  for (const row of rows) {
    const bytes = row.bytes + row.referenceBytes
    if (bytes > MAX_GROUP) fail(`Showroom pair exceeds group budget: ${row.file}`)
    let group = groups[groups.length - 1]
    if (!group || group.bytes + bytes > MAX_GROUP) { group = { name: `showroom-public-${groups.length + 1}`, bytes: 0, rows: [] }; groups.push(group) }
    group.rows.push(row); group.bytes += bytes
  }
  const runtime = {}, entries = []
  for (const group of groups) for (const row of group.rows) {
    const assetKey = row.file.slice(0, -5), assetPath = `/${group.name}/images/${row.file}`
    const referencePath = `/${group.name}/references/${row.file}`
    runtime[assetKey] = { assetPath, referencePath, packageName: group.name }
    entries.push({ ...row, assetKey, assetPath, referencePath, packageName: group.name })
  }
  const config = groups.map(group => ({ root: group.name, name: group.name, pages: ['index'] }))
  const typescript = '// Generated showroom resources, keyed by original vehicle configuration.\n' +
    'export const showroomVisualAssets: Record<string, { assetPath: string; referencePath: string; packageName: string }> = ' + json(runtime).trimEnd() + '\n'
  const nativeManifest = '// Public string paths only; deliberately outside Webpack.\nmodule.exports = ' + json(runtime).trimEnd() + '\n'
  const loaders = '// Native require.async is retained in this module scope.\nmodule.exports = {\n' + groups.map(group =>
    `  '${group.name}': function () { return require.async('../../${group.name}/ready.js') }`).join(',\n') + '\n}\n'
  return { groups, entries, config, typescript, nativeManifest, loaders }
}
if (source) {
  const files = fs.readdirSync(source).filter(file => file.endsWith('.png')).sort()
  if (files.length !== 97 || files.some(file => !pattern.test(file))) fail('Expected the exact97 named original App PNGs')
  const rows = files.map(file => { const bytes = fs.readFileSync(path.join(source, file)); return { file, bytes: bytes.length, sha256: sha(bytes) } })
  const result = generated(rows)
  let count = 0
  for (const entry of result.entries) {
    const target = path.join(project, 'vehicle-assets', entry.packageName, 'images', entry.file)
    if (fs.existsSync(target) && sha(fs.readFileSync(target)) !== entry.sha256) fail(`Existing asset differs; refusing overwrite: ${entry.file}`)
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(path.join(source, entry.file), target)
    if (sha(fs.readFileSync(target)) !== entry.sha256) fail(`Copy mismatch: ${entry.file}`)
    console.log(`[${++count}/97] ${entry.file}`)
  }
  write(path.join(assets, 'integrity.json'), json({ schema: 1, entries: result.entries }))
  write(path.join(project, 'src/domain/vehicle_visual_manifest.ts'), result.typescript)
  write(path.join(project, 'vehicle-assets.config.ts'), result.packages)
  write(path.join(assets, 'native/vehicle-asset/manifest.js'), result.nativeManifest)
  write(path.join(assets, 'native/vehicle-asset/packages.js'), result.loaders)
  for (const group of result.groups) {
    write(path.join(assets, group.name, 'ready.js'), `module.exports = { packageName: '${group.name}' }\n`)
    write(path.join(project, `src/${group.name}/index.tsx`), "import { View } from '@tarojs/components'\nexport default function VehicleAssetsInternalPage() { return <View /> }\n")
  }
}
const integrity = JSON.parse(fs.readFileSync(path.join(assets, 'integrity.json'), 'utf8'))
if (integrity.schema !== 1 || !Array.isArray(integrity.entries) || integrity.entries.length !== 97) fail('Invalid original image inventory')
const rows = integrity.entries.map(({ file, bytes, sha256 }) => ({ file, bytes, sha256 })).sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
if (new Set(rows.map(row => row.file)).size !== 97 || rows.some(row => !pattern.test(row.file))) fail('Duplicate or invalid asset filename')
const result = generated(rows)
if (json(integrity.entries) !== json(result.entries)) fail('Non-deterministic or stale integrity entries')
for (const [file, expectedText] of [
  ['src/domain/vehicle_visual_manifest.ts', result.typescript], ['vehicle-assets.config.ts', result.packages],
  ['vehicle-assets/native/vehicle-asset/manifest.js', result.nativeManifest], ['vehicle-assets/native/vehicle-asset/packages.js', result.loaders],
]) if (fs.readFileSync(path.join(project, file), 'utf8') !== expectedText) fail(`Generated strings are stale: ${file}`)
for (const entry of result.entries) {
  const bytes = fs.readFileSync(path.join(assets, entry.packageName, 'images', entry.file))
  if (bytes.length !== entry.bytes || sha(bytes) !== entry.sha256) fail(`Original PNG bytes changed: ${entry.file}`)
  if (bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' || bytes.readUInt32BE(16) !== 720 || bytes.readUInt32BE(20) !== 405 || bytes[25] !== 6) fail(`Original dimensions/alpha format changed: ${entry.file}`)
}
const showroomInventoryPath = path.join(assets, 'showroom-integrity.json')
const referencesSource = path.resolve(project, '../android/app/src/main/assets/showroom-references')
const expectedShowroomFiles = ['m3', 'm3h', 'm3hp', 'my', 'myj', 'myjs', 'myjp', 'ms', 'mx', 'msr', 'mxr', 'myl', 'ct'].map(key => `${key}.webp`).sort()
const creditsPath = path.resolve(project, '../android/app/src/main/assets/showroom-credits.json')
const credits = JSON.parse(fs.readFileSync(creditsPath, 'utf8'))
const requiredCreditFields = ['key', 'name', 'author', 'license', 'url', 'licenseUrl', 'changes']
if (!Array.isArray(credits) || json(credits.map(row => `${row.key}.webp`).sort()) !== json(expectedShowroomFiles) ||
    credits.some(row => requiredCreditFields.some(field => typeof row[field] !== 'string' || !row[field].trim()) ||
      !/^https:\/\//.test(row.url) || !/^https:\/\//.test(row.licenseUrl))) fail('Invalid or incomplete showroom credits')
const creditModule = '// Generated from the shared showroom attribution inventory.\nexport const showroomCredits = ' + json(credits).trimEnd() + '\n'
if (showroomSource) {
  const files = fs.readdirSync(showroomSource).filter(file => file.endsWith('.webp')).sort()
  if (json(files) !== json(expectedShowroomFiles)) fail('Showroom images must cover the thirteen representative variants')
  const referenceFiles = fs.readdirSync(referencesSource).filter(file => file.endsWith('.webp')).sort()
  if (json(referenceFiles) !== json(expectedShowroomFiles)) fail('Reference images must cover the thirteen representative variants')
  const imageRows = files.map(file => {
    const bytes = fs.readFileSync(path.join(showroomSource, file)), reference = fs.readFileSync(path.join(referencesSource, file))
    return { file, bytes: bytes.length, sha256: sha(bytes), referenceBytes: reference.length, referenceSha256: sha(reference) }
  })
  const generatedShowroom = showroomGenerated(imageRows)
  const previous = fs.existsSync(showroomInventoryPath) ? JSON.parse(fs.readFileSync(showroomInventoryPath, 'utf8')).entries : []
  for (const entry of generatedShowroom.entries) {
    const target = path.join(assets, entry.packageName, 'images', entry.file)
    if (fs.existsSync(target) && sha(fs.readFileSync(target)) !== entry.sha256) {
      const prior = Array.isArray(previous) && previous.find(item => item.file === entry.file && item.packageName === entry.packageName)
      if (!args.includes('--refresh-showroom') || !prior || sha(fs.readFileSync(target)) !== prior.sha256) fail(`Existing showroom asset differs: ${entry.file}`)
    }
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(path.join(showroomSource, entry.file), target)
    const referenceTarget = path.join(assets, entry.packageName, 'references', entry.file)
    if (fs.existsSync(referenceTarget) && sha(fs.readFileSync(referenceTarget)) !== entry.referenceSha256) {
      const prior = Array.isArray(previous) && previous.find(item => item.file === entry.file && item.packageName === entry.packageName)
      if (!args.includes('--refresh-showroom') || !prior || sha(fs.readFileSync(referenceTarget)) !== prior.referenceSha256) fail(`Existing showroom reference differs: ${entry.file}`)
    }
    fs.mkdirSync(path.dirname(referenceTarget), { recursive: true }); fs.copyFileSync(path.join(referencesSource, entry.file), referenceTarget)
  }
  write(showroomInventoryPath, json({ schema: 1, entries: generatedShowroom.entries }))
  write(path.join(project, 'src/domain/showroom_visual_manifest.ts'), generatedShowroom.typescript)
  write(path.join(project, 'src/domain/showroom_credits.ts'), creditModule)
  write(path.join(assets, 'native/vehicle-asset/showroom-manifest.js'), generatedShowroom.nativeManifest)
  write(path.join(assets, 'native/vehicle-asset/showroom-packages.js'), generatedShowroom.loaders)
  write(path.join(project, 'showroom-assets.config.ts'), '// Generated public showroom resource subpackages.\nexport const showroomAssetPackages = ' + json(generatedShowroom.config).trimEnd() + '\n')
  for (const group of generatedShowroom.groups) {
    write(path.join(assets, group.name, 'ready.js'), `module.exports = { packageName: '${group.name}' }\n`)
    write(path.join(project, `src/${group.name}/index.tsx`), "import { View } from '@tarojs/components'\nexport default function ShowroomAssetsInternalPage() { return <View /> }\n")
  }
}
const showroomInventory = JSON.parse(fs.readFileSync(showroomInventoryPath, 'utf8'))
if (showroomInventory.schema !== 1 || !Array.isArray(showroomInventory.entries)) fail('Invalid showroom inventory')
const showroomRows = showroomInventory.entries.map(({ file, bytes, sha256, referenceBytes, referenceSha256 }) => ({ file, bytes, sha256, referenceBytes, referenceSha256 })).sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
if (json(showroomRows.map(row => row.file)) !== json(expectedShowroomFiles)) fail('Incomplete showroom inventory')
const showroom = showroomGenerated(showroomRows)
if (json(showroomInventory.entries) !== json(showroom.entries)) fail('Non-deterministic showroom inventory')
for (const [file, expectedText] of [
  ['src/domain/showroom_visual_manifest.ts', showroom.typescript], ['vehicle-assets/native/vehicle-asset/showroom-manifest.js', showroom.nativeManifest],
  ['src/domain/showroom_credits.ts', creditModule],
  ['vehicle-assets/native/vehicle-asset/showroom-packages.js', showroom.loaders],
  ['showroom-assets.config.ts', '// Generated public showroom resource subpackages.\nexport const showroomAssetPackages = ' + json(showroom.config).trimEnd() + '\n'],
]) if (fs.readFileSync(path.join(project, file), 'utf8') !== expectedText) fail(`Generated showroom strings are stale: ${file}`)
for (const entry of showroom.entries) {
  const bytes = fs.readFileSync(path.join(assets, entry.packageName, 'images', entry.file))
  if (bytes.length !== entry.bytes || sha(bytes) !== entry.sha256 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') fail(`Invalid showroom image: ${entry.file}`)
  const reference = fs.readFileSync(path.join(assets, entry.packageName, 'references', entry.file))
  if (reference.length !== entry.referenceBytes || sha(reference) !== entry.referenceSha256 || reference.toString('ascii', 0, 4) !== 'RIFF' || reference.toString('ascii', 8, 12) !== 'WEBP') fail(`Invalid showroom reference: ${entry.file}`)
}
const report = { images: result.entries.length, originalPngBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
  groups: result.groups.map(group => ({ name: group.name, images: group.rows.length, originalPngBytes: group.bytes })),
  showroomImages: showroom.entries.length, showroomBytes: showroomRows.reduce((sum, row) => sum + row.bytes, 0),
  internalBudgets: { main: MAX_MAIN, group: MAX_GROUP, total: MAX_TOTAL }, platformLimitClaim: false }
function walk(directory, prefix = '') {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(path.join(directory, entry.name), prefix + entry.name + '/')
    : [{ name: prefix + entry.name, bytes: fs.readFileSync(path.join(directory, entry.name)) }])
}
if (args.includes('--check-dist')) {
  const dist = path.join(project, 'dist'), all = walk(dist), app = JSON.parse(fs.readFileSync(path.join(dist, 'app.json'), 'utf8'))
  const definitions = app.subpackages ?? app.subPackages ?? []
  for (const pkg of [...result.config, ...showroom.config]) if (!definitions.some(entry => entry.root === pkg.root && entry.name === pkg.name && json(entry.pages) === json(pkg.pages))) fail(`Missing runtime subpackage: ${pkg.name}`)
  for (const entry of [...result.entries, ...showroom.entries]) {
    const found = all.find(file => file.name === entry.assetPath.slice(1))
    if (!found || found.bytes.length !== entry.bytes || sha(found.bytes) !== entry.sha256) fail(`Built PNG mismatch: ${entry.file}`)
  }
  for (const entry of showroom.entries) {
    const found = all.find(file => file.name === entry.referencePath.slice(1))
    if (!found || found.bytes.length !== entry.referenceBytes || sha(found.bytes) !== entry.referenceSha256) fail(`Built reference mismatch: ${entry.file}`)
  }
  const allGroups = [...result.groups, ...showroom.groups]
  const groups = allGroups.map(group => ({ name: group.name, bytes: all.filter(file => file.name.startsWith(group.name + '/')).reduce((sum, file) => sum + file.bytes.length, 0) }))
  const main = all.filter(file => !allGroups.some(group => file.name.startsWith(group.name + '/'))).reduce((sum, file) => sum + file.bytes.length, 0)
  const total = all.reduce((sum, file) => sum + file.bytes.length, 0)
  if (main > MAX_MAIN || total > MAX_TOTAL || groups.some(group => group.bytes > MAX_GROUP)) fail('Built package exceeds an internal conservative budget')
  const canonicalFiles = [...all].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    .map(file => `${file.name}\0${file.bytes.length}\0${sha(file.bytes)}`).join('\n')
  report.built = { main, groups, total, originalPngHashesMatch: true,
    compiledFiles: all.length, contentSha256: sha(canonicalFiles) }
}
console.log(JSON.stringify(report, null, 2))
