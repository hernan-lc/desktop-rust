import { directoryOf, isMainModule } from './esm-utils'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(directoryOf(import.meta.url), '..')
const baselinePath = path.join(root, 'architecture-baseline.json')

type FileKind = 'production' | 'test'
type Tier = 'critical' | 'high' | 'watch'

interface IFileMetric {
  readonly path: string
  readonly lines: number
  readonly kind: FileKind
  readonly tier: Tier
}

interface IDuplicationMetrics {
  readonly duplicateGroups: number
  readonly duplicateWindows: number
  readonly examples: readonly string[]
}

interface IArchitectureMetrics {
  readonly files: readonly IFileMetric[]
  readonly duplication: IDuplicationMetrics
}

interface IBaseline {
  readonly version: 1
  readonly files: Readonly<Record<string, number>>
}

const newFileBudgets: Record<FileKind, number> = {
  production: 1000,
  test: 1200,
}
const duplicateWindowSize = 6

function walk(directory: string, accept: (file: string) => boolean): string[] {
  const result: string[] = []
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules' || entry === 'target' || entry === '.git')
      continue
    const file = path.join(directory, entry)
    if (statSync(file).isDirectory()) {
      result.push(...walk(file, accept))
    } else if (accept(file)) {
      result.push(file)
    }
  }
  return result
}

function tier(lines: number): Tier {
  if (lines >= 4000) return 'critical'
  if (lines >= 2000) return 'high'
  return 'watch'
}

function generated(file: string): boolean {
  return /(?:^|[.-])generated\./.test(path.basename(file))
}

function sourceFiles(): Array<{ file: string; kind: FileKind }> {
  const ts = (file: string) => /\.(?:ts|tsx|mts)$/.test(file)
  const rs = (file: string) => file.endsWith('.rs')
  const entries: Array<{ file: string; kind: FileKind }> = []
  for (const file of walk(path.join(root, 'app', 'src'), ts)) {
    entries.push({ file, kind: 'production' })
  }
  for (const file of walk(path.join(root, 'script'), ts)) {
    entries.push({
      file,
      kind: /(?:-test|\.test)\.(?:ts|tsx|mts)$/.test(file)
        ? 'test'
        : 'production',
    })
  }
  for (const file of walk(path.join(root, 'rust', 'crates'), rs)) {
    const normalized = file.split(path.sep).join('/')
    entries.push({
      file,
      kind:
        normalized.includes('/tests/') || normalized.endsWith('/tests.rs')
          ? 'test'
          : 'production',
    })
  }
  for (const file of walk(path.join(root, 'app', 'test'), ts)) {
    entries.push({ file, kind: 'test' })
  }
  for (const file of walk(path.join(root, 'rust', 'tests'), ts)) {
    entries.push({ file, kind: 'test' })
  }
  return entries.filter(({ file }) => !generated(file))
}

function normalizedCodeLines(source: string): string[] {
  return source
    .split('\n')
    .map(line => line.trim())
    .filter(
      line =>
        line.length >= 8 &&
        !line.startsWith('//') &&
        !line.startsWith('/*') &&
        !line.startsWith('*') &&
        !line.startsWith('import ') &&
        !line.startsWith('use ')
    )
}

function duplication(
  files: readonly { file: string; kind: FileKind }[]
): IDuplicationMetrics {
  const windows = new Map<string, Set<string>>()
  for (const { file } of files) {
    const lines = normalizedCodeLines(readFileSync(file, 'utf8'))
    for (let index = 0; index + duplicateWindowSize <= lines.length; index++) {
      const key = lines.slice(index, index + duplicateWindowSize).join('\n')
      const owners = windows.get(key) ?? new Set<string>()
      owners.add(path.relative(root, file))
      windows.set(key, owners)
    }
  }
  const duplicated = [...windows.entries()].filter(
    ([, owners]) => owners.size > 1
  )
  return {
    duplicateGroups: duplicated.length,
    duplicateWindows: duplicated.reduce(
      (sum, [, owners]) => sum + owners.size,
      0
    ),
    examples: duplicated
      .sort((a, b) => b[1].size - a[1].size)
      .slice(0, 10)
      .map(([, owners]) => [...owners].sort().join(', ')),
  }
}

export function measureArchitecture(): IArchitectureMetrics {
  const entries = sourceFiles()
  const files = entries
    .map(({ file, kind }) => {
      const lines = readFileSync(file, 'utf8').split('\n').length
      return {
        path: path.relative(root, file).split(path.sep).join('/'),
        lines,
        kind,
        tier: tier(lines),
      }
    })
    .sort((a, b) => b.lines - a.lines)
  return { files, duplication: duplication(entries) }
}

export function baselineFor(
  metrics: IArchitectureMetrics
): Readonly<Record<string, number>> {
  return Object.fromEntries(
    metrics.files
      .filter(file => file.lines > newFileBudgets[file.kind])
      .map(file => [file.path, file.lines])
  )
}

export function compareArchitecture(
  metrics: IArchitectureMetrics,
  baseline: IBaseline
): { regressions: string[]; improvements: string[] } {
  const regressions: string[] = []
  const improvements: string[] = []
  const current = new Map(metrics.files.map(file => [file.path, file]))
  for (const [file, baselineLines] of Object.entries(baseline.files)) {
    const metric = current.get(file)
    if (!metric) {
      improvements.push(`${file}: baseline entry ${baselineLines} is retired`)
    } else if (metric.lines > baselineLines) {
      regressions.push(
        `${file}: ${metric.lines} lines is above the baseline ${baselineLines}`
      )
    } else if (metric.lines < baselineLines) {
      improvements.push(
        `${file}: ${metric.lines} lines is below the baseline ${baselineLines}`
      )
    }
  }
  for (const metric of metrics.files) {
    if (
      !Object.hasOwn(baseline.files, metric.path) &&
      metric.lines > newFileBudgets[metric.kind]
    ) {
      regressions.push(
        `${metric.path}: new ${metric.kind} file has ${metric.lines} lines; budget is ${newFileBudgets[metric.kind]}`
      )
    }
  }
  return { regressions, improvements }
}

function readBaseline(): IBaseline {
  return JSON.parse(readFileSync(baselinePath, 'utf8')) as IBaseline
}

function writeBaseline(metrics: IArchitectureMetrics): void {
  const baseline: IBaseline = {
    version: 1,
    files: Object.fromEntries(
      Object.entries(baselineFor(metrics)).sort(([a], [b]) =>
        a.localeCompare(b)
      )
    ),
  }
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`)
}

export function architectureReport(metrics: IArchitectureMetrics): string[] {
  const critical = metrics.files.filter(file => file.tier === 'critical')
  const high = metrics.files.filter(file => file.tier === 'high')
  return [
    `architecture: ${critical.length} critical, ${high.length} high, ${metrics.files.length} measured files`,
    `duplication: ${metrics.duplication.duplicateGroups} exact duplicate groups across ${metrics.duplication.duplicateWindows} file windows`,
    ...metrics.files
      .slice(0, 12)
      .map(file => `${file.path}: ${file.lines} lines (${file.tier})`),
  ]
}

if (isMainModule(import.meta.url)) {
  const metrics = measureArchitecture()
  if (process.argv.includes('--update')) {
    writeBaseline(metrics)
    console.log(`Updated ${path.relative(root, baselinePath)}`)
  }
  for (const line of architectureReport(metrics)) console.log(line)
  if (process.argv.includes('--check')) {
    const { regressions, improvements } = compareArchitecture(
      metrics,
      readBaseline()
    )
    for (const line of improvements) console.log(`improved: ${line}`)
    for (const line of regressions) console.error(`regression: ${line}`)
    if (regressions.length > 0) process.exitCode = 1
  }
}
