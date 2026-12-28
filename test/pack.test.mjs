import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function runNpm(args, cwd) {
  if (process.env.NPM_CLI) {
    const direct = spawnSync(process.execPath, [process.env.NPM_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      env: process.env,
    })
    if (direct.error) throw direct.error
    if (direct.status !== 0) {
      throw new Error('npm ' + args.join(' ') + ' failed: ' + (direct.stderr || direct.stdout))
    }
    return direct.stdout
  }
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: process.env,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error('npm ' + args.join(' ') + ' failed: ' + (result.stderr || result.stdout))
  }
  return result.stdout
}

function packedFiles() {
  const output = runNpm(['pack', '--dry-run', '--json'], root)
  const parsed = JSON.parse(output)
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  return new Set(entry.files.map((file) => file.path.replace(/\\/g, '/')))
}

function relativeImports(file) {
  const source = readFileSync(join(root, file), 'utf8')
  const pattern = /(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g
  const imports = []
  let match
  while ((match = pattern.exec(source))) {
    const target = resolve(root, dirname(file), match[1])
    imports.push(relative(root, target).replace(/\\/g, '/'))
  }
  return imports
}

test('все файлы, импортируемые из упакованных модулей, входят в npm-пакет', () => {
  const files = packedFiles()
  assert.ok(files.has('index.js'), 'в пакете должен быть index.js')
  assert.ok(files.has('client.js'), 'в пакете должен быть client.js')
  assert.equal(
    Array.from(files).some((file) => file.startsWith('docs/')),
    false,
    'docs и скриншоты не должны входить в npm-пакет',
  )
  for (const file of files) {
    if (!file.endsWith('.js')) continue
    for (const imported of relativeImports(file)) {
      assert.ok(files.has(imported), file + ' импортирует ' + imported + ', которого нет в пакете')
    }
  }
})

test('относительные ссылки README указывают на файлы внутри npm-пакета', () => {
  const files = packedFiles()
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const pattern = /!?\[[^\]]*\]\(([^)]+)\)/g
  let match
  while ((match = pattern.exec(readme))) {
    const target = match[1].trim()
    if (/^(?:https?:|#|mailto:)/.test(target)) continue
    const local = target.split('#')[0].replace(/^\.\//, '')
    assert.ok(
      files.has(local),
      'README ссылается на ' + local + ', которого нет в npm-пакете',
    )
  }
})

test('engines.dsh разрешает линии DSH 0.3.0-rc.2 и 0.4.0-rc.1', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const range = manifest.engines && manifest.engines.dsh
  assert.equal(typeof range, 'string')
  assert.ok(range.includes('^0.3.0-rc.2'), 'должна сохраняться поддержка линии 0.3.x')
  assert.ok(range.includes('^0.4.0-rc.1'), 'должна быть разрешена текущая линия 0.4.0-rc.1')
})

test('index.js из распакованного npm-пакета загружается', async () => {
  const work = mkdtempSync(join(tmpdir(), 'expenses-panel-pack-'))
  const extract = join(work, 'extract')
  try {
    const output = runNpm(['pack', root, '--json'], work)
    const parsed = JSON.parse(output)
    const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
    const filename = entry.filename
    mkdirSync(extract)
    const tarball = join(work, filename)
    assert.ok(existsSync(tarball), 'npm pack не создал архив')
    execFileSync('tar', ['-xzf', tarball, '-C', extract], { stdio: 'pipe' })
    const indexPath = join(extract, 'package', 'index.js')
    assert.ok(existsSync(indexPath), 'в распакованном пакете нет index.js')
    const mod = await import(pathToFileURL(indexPath).href)
    assert.equal(typeof mod.apply, 'function')
    assert.equal(typeof mod.parsePricingMarkdown, 'function')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
