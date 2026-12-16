import { execFileSync } from 'child_process'

export interface IAPIPR {
  readonly title: string
  readonly body: string
  readonly headRefName: string
  readonly url: string
}

export function fetchPR(id: number): IAPIPR | null {
  try {
    const response = execFileSync(
      'gh',
      ['pr', 'view', String(id), '--json', 'title,body,headRefName,url'],
      {
        encoding: 'utf8',
      }
    )

    return JSON.parse(response)
  } catch {
    return null
  }
}

export function createPR(
  title: string,
  body: string,
  branch: string
): IAPIPR | null {
  try {
    const response = execFileSync(
      'gh',
      [
        'pr',
        'create',
        '--repo',
        'desktop/desktop',
        '--title',
        title,
        '--body',
        body,
        '--head',
        branch,
      ],
      {
        encoding: 'utf8',
      }
    )

    // The PR url is the last line of the output
    const url = response.split('\n').pop() ?? ''

    return {
      title,
      body,
      headRefName: branch,
      url,
    }
  } catch {
    return null
  }
}
