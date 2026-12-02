import { createHash, randomBytes } from 'crypto'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { exec, spawn } from '../helpers/host-git-exec'

function gitBlobSha256(buf: Buffer): string {
  const hash = createHash('sha256')
  hash.update(`blob ${buf.length}\0`)
  hash.update(buf)
  return hash.digest('hex')
}

async function hashThroughSpawnStdin(
  cwd: string,
  payload: Buffer,
  slice: number
): Promise<string> {
  const child = spawn(['hash-object', '--stdin'], cwd, {})
  const chunks: Buffer[] = []
  child.stdout!.on('data', (c: Buffer) => chunks.push(c))
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', () => resolve())
  })
  let offset = 0
  const writeNext = () => {
    while (offset < payload.length) {
      const end = Math.min(offset + slice, payload.length)
      const ok = child.stdin!.write(payload.subarray(offset, end))
      offset = end
      if (!ok) {
        child.stdin!.once('drain', writeNext)
        return
      }
    }
    child.stdin!.end()
  }
  writeNext()
  await done
  return Buffer.concat(chunks).toString().trim()
}

describe('shim binary stdin fidelity', () => {
  it('round-trips binary across sizes and write shapes', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'shim-roundtrip-'))
    await exec(['init', '--object-format=sha256', '.'], cwd)
    for (const size of [1024, 65536, 65537, 1048576, 5242880]) {
      const payload = randomBytes(size)
      expect(await hashThroughSpawnStdin(cwd, payload, 65537)).toBe(
        gitBlobSha256(payload)
      )
    }
    const big = randomBytes(2 * 1024 * 1024)
    const child = spawn(['hash-object', '--stdin'], cwd, {})
    const chunks: Buffer[] = []
    child.stdout!.on('data', (c: Buffer) => chunks.push(c))
    const done = new Promise<void>(resolve =>
      child.on('close', () => resolve())
    )
    child.stdin!.end(big)
    await done
    expect(Buffer.concat(chunks).toString().trim()).toBe(gitBlobSha256(big))
  }, 60000)
})
