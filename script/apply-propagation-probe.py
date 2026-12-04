import sys
# 1. context module: disable propagation
p = 'app/src/lib/git/repository-operation-context.ts'
src = open(p).read()
if 'PROBE_NO_PROPAGATION' not in src:
    old = """  const hook = createHook({
    init: asyncId => {
      if (current !== undefined) {
        resources.set(asyncId, current)
      }
    },
    before: asyncId => {
      stack.push(current)
      current = resources.get(asyncId)
    },
    after: () => {
      current = stack.pop()
    },
    destroy: asyncId => {
      resources.delete(asyncId)
    },
  })"""
    new = """  const hook = createHook(
    process.env.PROBE_NO_PROPAGATION === '1'
      ? {}
      : {
          init: asyncId => {
            if (current !== undefined) {
              resources.set(asyncId, current)
            }
          },
          before: asyncId => {
            stack.push(current)
            current = resources.get(asyncId)
          },
          after: () => {
            current = stack.pop()
          },
          destroy: asyncId => {
            resources.delete(asyncId)
          },
        }
  )"""
    assert old in src, "context pattern"
    src = src.replace(old, new, 1)
    old2 = """  const supportsAsyncPropagation =
    (hook as typeof hook"""
    new2 = """  const supportsAsyncPropagation =
    process.env.PROBE_NO_PROPAGATION !== '1' &&
    (hook as typeof hook"""
    assert old2 in src, "flag pattern"
    src = src.replace(old2, new2, 1)
    open(p, 'w').write(src)
# 2. busy-throw instrumentation
p2 = 'app/src/lib/git/repository-operation.ts'
src2 = open(p2).read()
if 'PROBE-BUSY-THROW' not in src2:
    old4 = """      throw new AssistedCommitError(
        'busy',
        'An assisted commit run owns this repository'
      )"""
    new4 = """      if (process.env.PROBE_NO_PROPAGATION === '1') {
        console.log(
          'PROBE-BUSY-THROW',
          new Error('trace').stack?.split('\\n').slice(2, 12).join(' | ')
        )
      }
      throw new AssistedCommitError(
        'busy',
        'An assisted commit run owns this repository'
      )"""
    assert old4 in src2, "busy pattern"
    src2 = src2.replace(old4, new4, 1)
    open(p2, 'w').write(src2)
print('probe applied')
