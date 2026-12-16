// Fork-only (FORK.md § Hermes Dev): preloaded with `-r` into a preview run of another checkout
// (`node scripts/fork/dev-app.mjs preview <worktree>`). The preview runtime has no Dock icon; this
// makes its window invisible and click-through and keeps it from taking focus, while CDP can still
// drive and screenshot it (dev-app.mjs also turns Chromium's background throttling off).
const { app } = require('electron')

const keepVsync = process.env.HERMES_PREVIEW_KEEP_VSYNC === '1'

app.on('browser-window-created', (_event, win) => {
  win.setOpacity(0)
  win.setIgnoreMouseEvents(true)
  win.setFocusable(false)
  win.focus = () => undefined
  win.show = () => win.showInactive()
  if (keepVsync) {
    // Keep window offscreen + invisible without app.hide() so Chromium's rAF ticks at real vsync for benchmarks.
    win.on('show', () => win.setPosition(-10000, -10000))
  } else {
    win.on('show', () => app.hide())
  }
})

app.focus = () => undefined
