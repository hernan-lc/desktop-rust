// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { compareArchitecture } from './architecture-metrics'

const metric = (path: string, lines: number, kind: 'production' | 'test') =>
  ({
    path,
    lines,
    kind,
    tier: lines >= 4000 ? 'critical' : lines >= 2000 ? 'high' : 'watch',
  }) as const

const metrics = (files: ReturnType<typeof metric>[]) => ({
  files,
  duplication: { duplicateGroups: 0, duplicateWindows: 0, examples: [] },
})

describe('architecture baseline comparison', () => {
  it('passes when a tracked file does not grow', () => {
    expect(
      compareArchitecture(metrics([metric('a.ts', 1300, 'production')]), {
        version: 1,
        files: { 'a.ts': 1300 },
      }).regressions
    ).toEqual([])
  })

  it('rejects growth in a tracked file', () => {
    expect(
      compareArchitecture(metrics([metric('a.ts', 1301, 'production')]), {
        version: 1,
        files: { 'a.ts': 1300 },
      }).regressions
    ).toEqual(['a.ts: 1301 lines is above the baseline 1300'])
  })

  it('rejects an untracked production file above the new-file budget', () => {
    expect(
      compareArchitecture(metrics([metric('new.ts', 1001, 'production')]), {
        version: 1,
        files: {},
      }).regressions
    ).toEqual(['new.ts: new production file has 1001 lines; budget is 1000'])
  })

  it('reports shrinking and retired files as improvements', () => {
    expect(
      compareArchitecture(metrics([metric('a.ts', 900, 'production')]), {
        version: 1,
        files: { 'a.ts': 1300, 'gone.ts': 1500 },
      }).improvements
    ).toEqual([
      'a.ts: 900 lines is below the baseline 1300',
      'gone.ts: baseline entry 1500 is retired',
    ])
  })
})
