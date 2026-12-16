import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

import { type Browser, chromium, expect, test } from '@playwright/test'

import { seedUiPreferences } from '../ui-preferences-seed'

import { coreAppEnv, createCoreSandbox, freePort, REPO_ROOT, webappLaunchLink, writeProviderHome } from './harness'
import { startScriptedProvider } from './provider'

// Give the same agent a newer work thread. The pin must always open the hidden conversation,
// and switching back to the work thread must restore its detailed presentation.
const seed = `
from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import NewSession
from persistence.core.identity import SessionId
from persistence_assembly import open_persistence, profile_scope
from pathlib import Path
import sys

with open_persistence(profile_scope(home=Path(sys.argv[1]))) as db:
    for key, title, turns in [
        ('main', 'Bot Chat', [
            ('What’s still open?', 'Two reviews. Everything else is done.'),
            ('Can you check the release notes?', 'Yes. I’ll flag anything missing before the review.'),
            ('Thanks!', 'Anytime.')]),
        ('review', 'Review the release notes', [('Check the changelog', 'The changelog is ready for review.')]),
        ('build', 'Compare build times', [('Check the latest builds', 'Build comparison ready.')])
    ]:
        sid = SessionId('e2e-pin-' + key)
        db.sessions.create(NewSession(session_id=sid, source='desktop', model='mock-model'))
        db.sessions.set_title(sid, title)
        if key == 'main':
            db.sessions.set_hidden(sid, True)
        for prompt, reply in turns:
            db.messages.append_batch(sid, [
                NewMessage.from_live({'role': 'user', 'content': prompt}),
                NewMessage.from_live({'role': 'assistant', 'content': reply})])
`

test('a single centered profile returns to the same message history above detailed work cards', async ({}, info) => {
  const sandbox = createCoreSandbox('pinned-conversation')
  const provider = await startScriptedProvider()
  let browser: Browser | undefined

  try {
    writeProviderHome(sandbox.hermesHome, provider.url, `webapp:\n  enabled: true\n  port: ${await freePort()}\n`)
    writeProviderHome(join(sandbox.hermesHome, 'profiles', 'ops'), provider.url)
    seedUiPreferences(sandbox.hermesHome, {
      'hermes.desktop.guidance.v1': JSON.stringify({
        firstTimeSplash: 'seen',
        renameSplash: 'not_applicable',
        usageStatsOffer: 'cleared'
      })
    })
    execFileSync(process.env.HERMES_E2E_PYTHON || 'python3', ['-c', seed, sandbox.hermesHome], {
      cwd: REPO_ROOT,
      env: coreAppEnv(sandbox),
      timeout: 60_000
    })
    browser = await chromium.launch({ executablePath: process.env.HERMES_E2E_CHROMIUM || undefined })
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce' })
    const pin = page.locator('.portal-inbox-pin')
    const thread = page.locator('[data-slot="thread"]:visible')
    const dock = page.locator('[data-slot="composer-dock"]:visible')
    const work = page.locator('.portal-inbox-card').filter({ hasText: 'Review the release notes' })
    try {
      await page.goto(webappLaunchLink(sandbox))
      await expect(pin).toHaveText('Hermes', { timeout: 30_000 })
      await expect(work).toBeVisible()
      await expect(page.locator('[data-slot="inbox-bot-chat"]')).toHaveCount(0)
      const offset = await pin.evaluate(el => {
        const parent = el.parentElement!.getBoundingClientRect()
        const rect = el.getBoundingClientRect()
        return Math.abs((rect.left + rect.right - parent.left - parent.right) / 2)
      })
      expect(offset).toBeLessThan(1)
      await pin.click()
      await expect(thread).toContainText('Anytime.')
      await expect(pin).toHaveAttribute('aria-current', 'page')
      await expect(thread).toHaveAttribute('data-chat-mode', 'messages')
      await expect(dock).toHaveAttribute('data-chat-mode', 'messages')
      const gap = await thread.evaluate(el => {
        const first = el.querySelector('.composer-human-message')!.getBoundingClientRect()
        const content = el.querySelector('[data-slot="aui_thread-content"]')!
        const header = parseFloat(getComputedStyle(content).getPropertyValue('--portal-stage-header-height'))
        return first.top - content.getBoundingClientRect().top - header
      })
      expect(gap).toBeGreaterThanOrEqual(8)
      if (info.project.use.screenshot === 'on') {
        await page.mouse.move(1, 1)
        await page.screenshot({ path: info.outputPath('conversation.png') })
      }
      for (const mode of ['details', 'messages']) {
        await dock.locator('.portal-composer-attach').click()
        await page.getByRole('menuitemcheckbox', { name: 'Show work details' }).click()
        await expect(thread).toHaveAttribute('data-chat-mode', mode)
        await expect(dock).toHaveAttribute('data-chat-mode', mode)
      }
      await work.click()
      await expect(thread).toContainText('The changelog is ready for review.')
      await expect(thread).not.toHaveAttribute('data-chat-mode', 'messages')
      await expect(dock).not.toHaveAttribute('data-chat-mode', 'messages')
      await expect(pin).not.toHaveAttribute('aria-current', 'page')
      await pin.click()
      await expect(thread).toContainText('Two reviews. Everything else is done.')
      await expect(thread).toHaveAttribute('data-chat-mode', 'messages')
      await page.getByRole('button', { name: 'Manage pinned agents' }).click()
      const toggle = page.getByRole('menuitemcheckbox', { name: 'Hermes' })
      await toggle.click()
      await expect(pin).toHaveCount(0)
      await expect(page.locator('[data-slot="inbox-bot-chat"]')).toHaveCount(1)
      await toggle.click()
      await expect(pin).toHaveText('Hermes')
      await expect(page.locator('[data-slot="inbox-bot-chat"]')).toHaveCount(0)
    } catch (error) {
      await page.screenshot({ path: info.outputPath('failed.png') })
      throw error
    }
  } finally {
    await browser?.close()
    sandbox.cleanup()
    await provider.close()
  }
})
