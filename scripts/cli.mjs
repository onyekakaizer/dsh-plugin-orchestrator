#!/usr/bin/env node
/**
 * Verification for the Orchestrator bundle.
 *
 * `dsh-plugin verify` (npm run check) answers one question: would this package
 * load in a DeepSeek Harness profile and register a right-Sidebar tab? It reads
 * the manifest, patch, locale resources, icons and detail document, parses both
 * JavaScript halves, imports the Host half, and checks the Client half's
 * module-loader contract and theme-token discipline.
 *
 * It never installs anything, touches no profile, and calls no network.
 */
import { spawnSync } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const problems = []
const checks = []

/**
 * Record one check.
 * @param {string} name - what was checked.
 * @param {boolean} ok - whether it passed.
 * @param {string} [detail] - failure explanation.
 */
function check(name, ok, detail) {
  checks.push({ name, ok, detail })
  if (!ok) problems.push(detail === undefined ? name : `${name}: ${detail}`)
}

/** Read and parse a JSON file relative to the package root. */
async function readJson(relative) {
  const text = await readFile(join(ROOT, relative), 'utf8')
  return JSON.parse(text)
}

/** Whether a path exists. */
async function exists(relative) {
  try {
    await stat(join(ROOT, relative))
    return true
  } catch {
    return false
  }
}

/** Expand the manifest's simple `files` entries into concrete existing paths. */
async function filesExist(entries) {
  const missing = []
  for (const entry of entries ?? []) {
    if (entry.includes('*')) {
      const [head, pattern] = entry.split('*')
      const directory = join(ROOT, dirname(`${head || '.'}/x`))
      let names = []
      try {
        names = await readdir(directory)
      } catch {
        missing.push(entry)
        continue
      }
      const matched = names.filter(name => name.endsWith(pattern.replace(/^\./, '')))
      if (matched.length === 0) missing.push(entry)
      continue
    }
    if (!(await exists(entry))) missing.push(entry)
  }
  return missing
}

/** Run `node --check` on one file and report its diagnostics. */
function syntaxCheck(relative) {
  const result = spawnSync(process.execPath, ['--check', join(ROOT, relative)], { encoding: 'utf8' })
  if (result.status === 0) {
    check(`parse ${relative}`, true)
    return
  }
  const detail = (result.stderr || result.stdout || 'no diagnostic').split('\n').slice(0, 4).join(' ').trim()
  check(`parse ${relative}`, false, detail)
}

// ---------------------------------------------------------------- manifest --

const manifest = await readJson('package.json')
check('manifest name', typeof manifest.name === 'string' && manifest.name !== '', 'package name is required')
check('manifest version', /^\d+\.\d+\.\d+/.test(manifest.version ?? ''), 'a semver version is required')
check('manifest is ESM', manifest.type === 'module', 'the bundle Host half is an ES module')
check('manifest exports host entry', manifest.exports?.['.'] === './index.js', 'exports["."] must be ./index.js')
check('manifest exports client entry', manifest.exports?.['./client'] === './client.js', 'exports["./client"] must be ./client.js')
check('manifest exports locale', manifest.exports?.['./locale/*.json'] === './locale/*.json', 'export locale JSON files')
check('manifest exports icon', typeof manifest.exports?.['./icon'] === 'string', 'export the icon')
check('manifest declares a bundle patch', typeof manifest.dsh?.bundle?.patch === 'string', 'dsh.bundle.patch is required')
check('manifest declares a Client half', manifest.dsh?.client?.platform === 'web', 'dsh.client.platform must be "web"')

const missingFiles = await filesExist(manifest.files)
check('manifest files exist', missingFiles.length === 0, `missing: ${missingFiles.join(', ')}`)

// ------------------------------------------------------------------ patch --

let patch = ''
try {
  patch = await readFile(join(ROOT, manifest.dsh?.bundle?.patch ?? ''), 'utf8')
} catch {
  patch = ''
}
check('patch file readable', patch !== '', 'the bundle patch is missing')
check('patch inserts one row', /^\s*-\s*insert:/m.test(patch), 'patch must insert at least one row')
check('patch row names this package', new RegExp(`name:\\s*['"]?${manifest.name}['"]?\\s*$`, 'm').test(patch),
  `the patch must insert a row named "${manifest.name}"`)
check('patch row has an id', /^\s*(?:-\s*)?id:\s*\S+/m.test(patch), 'the inserted row needs an id')

// --------------------------------------------------------------- locales --

const locales = ['en', 'zh']
for (const locale of locales) {
  if (!(await exists(`locale/${locale}.json`))) {
    check(`locale ${locale}`, false, 'missing locale file')
    continue
  }
  const dictionary = await readJson(`locale/${locale}.json`)
  const title = dictionary?.meta?.title
  const description = dictionary?.meta?.description
  check(`locale ${locale} title`, typeof title === 'string' && title !== '', 'meta.title is required')
  check(`locale ${locale} description`, typeof description === 'string' && description.length >= 40,
    'meta.description must explain the capability and how to reach it')
}

// ------------------------------------------------------- detail document --

const english = await readJson('locale/en.json')
const detail = english?.meta?.detail
check('detail document declared', typeof detail === 'string' && detail.endsWith('.md'), 'meta.detail must name a .md file')
if (typeof detail === 'string') {
  const documentExists = await exists(detail)
  check('detail document exists', documentExists, `missing ${detail}`)
  if (documentExists) {
    const body = (await readFile(join(ROOT, detail), 'utf8')).trim()
    const lines = body.split('\n').filter(line => line.trim() !== '')
    check('detail document holds exactly one image', lines.length === 1 && /^!\[[^\]]+\]\([^)]+\)$/.test(lines[0]),
      'DETAIL.md must be a single image line with alternative text')
    if (lines.length === 1) {
      const match = /^!\[[^\]]+\]\(([^)]+)\)$/.exec(lines[0])
      if (match !== null && !/^[a-z]+:/i.test(match[1])) {
        const imagePath = join(dirname(detail), match[1])
        check('detail image exists', await exists(imagePath), `missing ${imagePath}`)
        const image = await readFile(join(ROOT, imagePath), 'utf8').catch(() => '')
        check('detail image declares 640x300', /width="640"/.test(image) && /height="300"/.test(image),
          'the preview must be a 640x300 SVG')
        check('detail image avoids text and scripts',
          !/<text\b/.test(image) && !/<foreignObject\b/.test(image) && !/<script\b/.test(image) && !/on[a-z]+=/.test(image),
          'the preview must not carry text, scripts, or event handlers')
      }
    }
  }
}

// ------------------------------------------------------------------- icon --

if (!(await exists('icon.svg'))) {
  check('icon', false, 'icon.svg is missing')
} else {
  const bytes = await stat(join(ROOT, 'icon.svg'))
  const source = await readFile(join(ROOT, 'icon.svg'), 'utf8')
  check('icon is SVG', /<svg\b/.test(source) && source.trimEnd().endsWith('</svg>'), 'icon must be a complete SVG document')
  check('icon within size limit', bytes.size <= 256 * 1024, `${bytes.size} bytes exceeds 256 KiB`)
}

// ------------------------------------------------------------------- code --

syntaxCheck('index.js')
syntaxCheck('client.js')
syntaxCheck('scripts/cli.mjs')

let hostModule
try {
  hostModule = await import(pathToFileURL(join(ROOT, 'index.js')).href)
} catch (error) {
  check('host module imports', false, error instanceof Error ? error.message : String(error))
}
if (hostModule !== undefined) {
  check('host exports apply', typeof hostModule.apply === 'function', 'index.js must export apply(ctx, config)')
  check('host declares injected services', Array.isArray(hostModule.inject) && hostModule.inject.includes('webServer'),
    'index.js must inject webServer')
}

const client = await readFile(join(ROOT, 'client.js'), 'utf8')
check('client uses the module loader', /window\.__ModuleLoader__\.load\(\s*\{/.test(client),
  'client.js must call window.__ModuleLoader__.load({ id, factory })')
check('client id matches the package', new RegExp(`id:\\s*['"]${manifest.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(client),
  `the loader id must be "${manifest.name}"`)
check('client loads no Harness package', !/require\(\s*['"]@deepseek-ai\//.test(client),
  'client.js must not require a Harness Client package')
check('client registers a right-Sidebar tab type', /sidebarRightTabs\.register\(/.test(client),
  'client.js must register with ctx.sidebarRightTabs')
check('client registers the pane body', /name:\s*'sidebar\.right\.pane\.tab'/.test(client),
  "client.js must register into 'sidebar.right.pane.tab'")
check('client styles with theme tokens only',
  !/#[0-9a-fA-F]{3,8}\b/.test(client) && !/\brgba?\(/.test(client) && !/\bhsla?\(/.test(client),
  'client.js must use --dsw-* tokens instead of literal colors')
check('client inherits the dark theme', /body\[data-ds-dark-theme\]/.test(client),
  'client.js must carry its dark-theme adjustment under body[data-ds-dark-theme]')
check('client cleans up its registrations', /ctx\.effect\(/.test(client),
  'client.js must own registrations with ctx.effect')

// Every copy key the panel asks for must exist in the English dictionary.
const englishKeys = new Set([...client.matchAll(/^\s*'([a-zA-Z0-9._-]+)':\s*'/gm)].map(match => match[1]))
const usedKeys = new Set([...client.matchAll(/translate\('([^']+)'\)/g)].map(match => match[1]))
const missingKeys = [...usedKeys].filter(key => !englishKeys.has(key))
check('client copy keys resolve', missingKeys.length === 0, `missing dictionary keys: ${missingKeys.join(', ')}`)

// ------------------------------------------------------ runtime artifacts --

// `.reset-backup/` and `.plugin-manager/` hold local runtime state, so they must
// stay ignored, and no backup file may be tracked. Asserting both here keeps a
// `.gitignore` edit from silently re-adding them to the package.
const gitignore = await readFile(join(ROOT, '.gitignore'), 'utf8').catch(() => '')
const ignoreLines = new Set(gitignore.split('\n').map(line => line.trim()))
const requiredIgnores = ['.reset-backup/', '.plugin-manager/']
const missingIgnores = requiredIgnores.filter(entry => ignoreLines.has(entry) === false)
const trackedFiles = spawnSync('git', ['-C', ROOT, 'ls-files'], { encoding: 'utf8' })
// A real empty listing is a pass, but a run that never produced one is not:
// git can be missing, or ROOT can sit outside any checkout. Keep that apart
// from "ran and listed nothing" so the half is reported as skipped, not clean.
const gitRan = trackedFiles.status === 0 && typeof trackedFiles.stdout === 'string'
const trackedBackups = gitRan
  ? trackedFiles.stdout.split('\n').filter(path => path.startsWith('.reset-backup/'))
  : []
check('runtime artifacts stay ignored', missingIgnores.length === 0 && trackedBackups.length === 0,
  [
    missingIgnores.length > 0 ? `.gitignore must contain ${missingIgnores.join(', ')}` : '',
    trackedBackups.length > 0 ? `tracked backup paths: ${trackedBackups.join(', ')}` : '',
    gitRan === false ? 'not a git checkout; tracked-backup assertion skipped' : '',
  ].filter(part => part !== '').join('; '))

// -------------------------------------------------------------- reporting --

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, checks, problems }, null, 2)}\n`)
} else {
  for (const entry of checks) {
    const detail = entry.ok
      ? (entry.detail ? ` — ${entry.detail}` : '')
      : ` — ${entry.detail ?? ''}`
    process.stdout.write(`${entry.ok ? '  ok  ' : ' fail '} ${entry.name}${detail}\n`)
  }
  process.stdout.write(
    problems.length === 0
      ? `\n${checks.length} checks passed for ${manifest.name}@${manifest.version}\n`
      : `\n${problems.length} of ${checks.length} checks failed for ${manifest.name}@${manifest.version}\n`,
  )
}

process.exitCode = problems.length === 0 ? 0 : 1
