import { describe, expect, it } from 'vitest'
import path from 'node:path'
import {
  gitPathBasename,
  gitPathExtension,
  gitPathToHostPath,
  hostPathParentDirectory,
  isHostPathAbsolute,
  joinPosixPath,
  joinRepositoryFilePath,
  joinUserHostPath,
  normalizePosixPath,
  replaceHostPathBasename,
  platformPathBasename,
} from '../../src/lib/path-basename'

const samples = [
  '',
  '/',
  '///',
  '/repo',
  '/repo/',
  '/owner/repo',
  '/owner/repo/',
  'repo',
  'repo/',
  '.',
  '..',
  '.git',
  'repo.git',
  'repo.git/',
  'a//b///',
  'a\\b\\',
  'C:',
  'C:/',
  'C:\\',
  'C:repo',
  'C:repo/',
  'C:repo\\nested',
  'C:/repo/',
  'C:\\repo\\',
  '\\\\',
  '\\\\server',
  '\\\\server\\',
  '\\\\server\\share',
  '\\\\server\\share\\',
  '\\\\server\\share\\repo\\',
  '//server/share/repo/',
  '\\\\?\\C:\\repo\\',
  '\\\\?\\UNC\\server\\share\\repo\\',
]

describe('platformPathBasename', () => {
  it.each(samples)('matches Node posix basename for %j', value => {
    expect(platformPathBasename(value, undefined, 'posix')).toBe(
      path.posix.basename(value)
    )
    expect(platformPathBasename(value, '.git', 'posix')).toBe(
      path.posix.basename(value, '.git')
    )
  })

  it.each(samples)('matches Node win32 basename for %j', value => {
    expect(platformPathBasename(value, undefined, 'win32')).toBe(
      path.win32.basename(value)
    )
    expect(platformPathBasename(value, '.git', 'win32')).toBe(
      path.win32.basename(value, '.git')
    )
  })

  it('matches Node basename for deterministic mixed separator inputs', () => {
    const alphabet = ['a', 'b', '.', '/', '\\', ':']
    let state = 0x2f6e2b1
    const next = () => {
      state = (state * 1103515245 + 12345) >>> 0
      return state
    }
    for (let iteration = 0; iteration < 500; iteration++) {
      const length = next() % 9
      let value = ''
      for (let index = 0; index < length; index++) {
        value += alphabet[next() % alphabet.length]
      }
      expect(platformPathBasename(value, undefined, 'posix')).toBe(
        path.posix.basename(value)
      )
      expect(platformPathBasename(value, undefined, 'win32')).toBe(
        path.win32.basename(value)
      )
    }
  })
})

describe('gitPathExtension', () => {
  it.each([
    ['', ''],
    ['.', ''],
    ['..', ''],
    ['.gitignore', ''],
    ['..txt', '.txt'],
    ['foo', ''],
    ['foo.', '.'],
    ['foo.txt', '.txt'],
    ['a..b', '.b'],
    ['dir/file.txt', '.txt'],
    ['dir.with.dot/file', ''],
    ['dir/.gitignore', ''],
    ['dir\with-backslash.ts', '.ts'],
  ])('returns %j for %j', (value, expected) => {
    expect(gitPathExtension(value)).toBe(expected)
  })
})

describe('joinUserHostPath', () => {
  it('joins a base and child with the current host separator', () => {
    const separator = process.platform === 'win32' ? '\\' : '/'
    expect(joinUserHostPath(`${process.cwd()}base`, 'child')).toBe(
      `${process.cwd()}base${separator}child`
    )
  })

  it('does not duplicate an existing trailing slash', () => {
    expect(joinUserHostPath('/base/', 'child')).toBe('/base/child')
  })

  it('returns the child for an empty base', () => {
    expect(joinUserHostPath('', 'child')).toBe('child')
  })
})

describe('gitPathBasename', () => {
  it.each([
    ['', ''],
    ['file.txt', 'file.txt'],
    ['dir/file.txt', 'file.txt'],
    ['dir/nested/file.txt', 'file.txt'],
    ['dir/', 'dir'],
    ['dir\\name.ts', 'dir\\name.ts'],
  ])('returns %j for %j', (value, expected) => {
    expect(gitPathBasename(value)).toBe(expected)
  })
})

describe('isHostPathAbsolute', () => {
  it.each([
    ['/foo', true, true],
    ['//foo', true, true],
    ['\\foo', true, false],
    ['C:\\foo', true, false],
    ['C:/foo', true, false],
    ['C:foo', false, false],
    ['foo/bar', false, false],
  ])('classifies %j', (value, win32, posix) => {
    expect(isHostPathAbsolute(value, 'win32')).toBe(win32)
    expect(isHostPathAbsolute(value, 'posix')).toBe(posix)
  })
})

describe('POSIX path helpers', () => {
  it.each([
    ['', '.'],
    ['.', '.'],
    ['foo//bar', 'foo/bar'],
    ['/../x', '/x'],
    ['../x', '../x'],
    ['foo/..', '.'],
    ['//foo', '/foo'],
    ['/foo/', '/foo'],
  ])('normalizes %j', (value, expected) => {
    expect(normalizePosixPath(value)).toBe(expected)
  })

  it('joins fixed POSIX path segments', () => {
    expect(joinPosixPath('/Applications', 'GitHub Copilot.app')).toBe(
      '/Applications/GitHub Copilot.app'
    )
    expect(joinPosixPath('/home/user/', 'Applications', 'app')).toBe(
      '/home/user/Applications/app'
    )
  })
})

describe('replaceHostPathBasename', () => {
  it.each([
    ['/repo/worktree', 'new', '/repo/new'],
    ['/repo/worktree/', 'new', '/repo/new'],
    ['worktree', 'new', 'new'],
    ['/', 'new', null],
  ])('replaces the POSIX basename in %j', (value, replacement, expected) => {
    expect(replaceHostPathBasename(value, replacement, 'posix')).toBe(expected)
  })

  it('preserves Windows separators', () => {
    expect(replaceHostPathBasename('C:\\worktrees\\old', 'new', 'win32')).toBe(
      'C:\\worktrees\\new'
    )
    expect(replaceHostPathBasename('C:/worktrees/old/', 'new', 'win32')).toBe(
      'C:/worktrees/new'
    )
  })
})

describe('joinRepositoryFilePath', () => {
  it('joins a repository root and relative Git path', () => {
    const separator =
      process.platform === 'win32' ? String.fromCharCode(92) : '/'
    expect(joinRepositoryFilePath('/repo', 'src/file.txt')).toBe(
      `/repo${separator}src${separator}file.txt`
    )
  })

  it('does not duplicate a trailing separator', () => {
    const separator =
      process.platform === 'win32' ? String.fromCharCode(92) : '/'
    expect(joinRepositoryFilePath('/repo/', 'file.txt')).toBe(
      `/repo${separator}file.txt`
    )
  })
})

describe('gitPathToHostPath', () => {
  it('uses the host separator for normalized Git paths', () => {
    const separator =
      process.platform === 'win32' ? String.fromCharCode(92) : '/'
    expect(gitPathToHostPath('src/nested/file.txt')).toBe(
      `src${separator}nested${separator}file.txt`
    )
  })
})

describe('hostPathParentDirectory', () => {
  it.each([
    ['', '.'],
    ['foo', '.'],
    ['foo/bar', 'foo'],
    ['/foo', '/'],
    ['/foo/bar', '/foo'],
    ['/foo/bar/', '/foo'],
  ])('returns the POSIX parent of %j', (value, expected) => {
    expect(hostPathParentDirectory(value, 'posix')).toBe(expected)
  })

  it.each([
    ['C:', 'C:'],
    ['C:foo', 'C:'],
    ['C:/foo', 'C:/'],
    ['C:/foo/bar', 'C:/foo'],
    ['C:\\foo\\bar', 'C:\\foo'],
    ['\\server\\share\\dir\\file', '\\server\\share\\dir'],
  ])('returns the Windows parent of %j', (value, expected) => {
    expect(hostPathParentDirectory(value, 'win32')).toBe(expected)
  })
})
