import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../..'
)
const dist = path.join(root, 'out/vite-dist')
const gpuijsRepo = process.env.GPUIJS_REPO ?? path.resolve(root, '../gpuijs')
const moduleAt = (...parts) => pathToFileURL(path.join(...parts)).href
const html = readFileSync(path.join(dist, 'index.html'), 'utf8')
const entry = html.match(/<script[^>]+src="\.\/(assets\/[^"]+\.js)"/)?.[1]
const css = html.match(/<link[^>]+href="\.\/(assets\/[^"]+\.css)"/)?.[1]
if (!entry || !existsSync(path.join(dist, entry)))
  throw new Error(`renderer entry not found in ${dist}`)
if (css) process.env.GPUIJS_CSS ??= path.join(dist, css)
process.env.GPUIJS_PUBLIC ??= dist
process.env.GPUIJS_APP_NAME ??= 'GitHub Desktop'

await import(moduleAt(gpuijsRepo, 'js/src/env.js'))
if (process.env.GPUIJS_DEBUG_LISTENERS) {
  const add = document.addEventListener.bind(document)
  document.addEventListener = (type, listener, options) => {
    console.log('[harness] document listener', type, options)
    return add(type, listener, options)
  }
}
await import('fake-indexeddb/auto')
const { Window } = await import(moduleAt(gpuijsRepo, 'js/src/index.js'))

location.href = `http://127.0.0.1:9418/#token=${process.env.GPUIJS_DESKTOP_TOKEN ?? ''}`
const home = process.env.HOME ?? '/tmp'
const documents = path.join(home, 'Documents')
globalThis.__GPUIJS_NATIVE__ = true
globalThis.__GPUIJS_DEBUG_MENU__ = Boolean(process.env.GPUIJS_DEBUG_MENU)
globalThis.__GPUIJS_PATHS__ = {
  home,
  documents: existsSync(documents) ? documents : home,
  downloads: existsSync(path.join(home, 'Downloads'))
    ? path.join(home, 'Downloads')
    : home,
  desktop: existsSync(path.join(home, 'Desktop'))
    ? path.join(home, 'Desktop')
    : home,
  temp: '/tmp',
}
new Window({
  width: 1180,
  height: 760,
  title: 'GitHub Desktop (gpuijs native)',
})

process.on('uncaughtException', error =>
  console.error('[harness] uncaught', error)
)
process.on('unhandledRejection', error =>
  console.error('[harness] unhandled', error)
)
if (process.env.GPUIJS_DEBUG_KEYS) {
  document.addEventListener(
    'keydown',
    event =>
      console.log(
        '[harness] keydown',
        JSON.stringify({
          key: event.key,
          ctrl: event.ctrlKey,
          shift: event.shiftKey,
          alt: event.altKey,
          meta: event.metaKey,
          target: event.target?.tag ?? event.target?.tagName,
        })
      ),
    true
  )
}
if (process.env.GPUIJS_DEBUG_EVENTS) {
  for (const type of ['input', 'change']) {
    document.addEventListener(
      type,
      event =>
        console.log(
          '[harness]',
          type,
          event.target?.type,
          JSON.stringify(event.target?.value),
          Object.keys(event.target ?? {})
            .filter(k => k.startsWith('__react'))
            .map(k => `${k}:${typeof event.target[k]?.onChange}`)
        ),
      true
    )
  }
}

const container = document.createElement('div')
container.id = 'desktop-app-container'
document.body.appendChild(container)

await import(moduleAt(dist, entry))

if (process.env.GPUIJS_AUTOPILOT_REPO) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const all = selector => [...document.querySelectorAll(selector)]
  const byText = (selector, text) =>
    all(selector).find(el => el.textContent?.includes(text))
  const waitFor = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const value = fn()
      if (value) return value
      await sleep(100)
    }
    throw new Error(`autopilot timed out waiting for ${label}`)
  }
  const clickText = async (selector, text) => {
    const el = await waitFor(
      () => byText(selector, text),
      `${selector}: ${text}`
    )
    el.click()
    await sleep(250)
  }
  ;(async () => {
    await clickText('button, a', 'Skip this step')
    await clickText('button', 'Finish')
    await clickText('button', 'Add an Existing Repository')
    const input = await waitFor(
      () =>
        all('input').find(
          el =>
            el.props?.placeholder === 'repository path' ||
            el.getAttribute?.('placeholder') === 'repository path'
        ),
      'repository path input'
    )
    input.value = process.env.GPUIJS_AUTOPILOT_REPO
    input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }))
    await sleep(250)
    await clickText('button', 'Add repository')
    console.log('[harness] autopilot repository submission complete')
    if (process.env.GPUIJS_DEBUG_MENU) {
      await sleep(1000)
      console.log(
        '[harness] menubar',
        document.getElementById('app-menu-bar')?.outerHTML
      )
      for (const q of [
        '#app-menu-bar',
        '#app-menu-bar .toolbar-dropdown',
        '#app-menu-bar button',
        '#app-menu-bar .menu-item',
        '#app-menu-bar .label',
      ]) {
        const n = document.querySelector(q)
        const r = n?.getBoundingClientRect()
        console.log(
          '[harness] menurect',
          q,
          r?.x,
          r?.y,
          r?.width,
          r?.height,
          n?.rect?.width,
          n?.rect?.height
        )
      }
      let parent = document.getElementById('app-menu-bar')?.parentNode
      for (let i = 0; parent && i < 5; i++, parent = parent.parentNode)
        console.log(
          '[harness] menuparent',
          i,
          parent.tagName,
          parent.className,
          parent.outerHTML?.slice(0, 300)
        )
      console.log(
        '[harness] titlebar',
        document.querySelector('.title-bar')?.outerHTML
      )
    }
  })().catch(error => console.error('[harness] autopilot failed', error))
}
