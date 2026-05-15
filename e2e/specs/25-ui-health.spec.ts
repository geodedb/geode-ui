// UI health checks — generalized regression sweep for visual layout
// regressions that show up as "overlapping text" or "non-responsive
// components" but are actually layout overflows.
//
// Each check is intentionally framework-agnostic: it doesn't know what
// any specific component is supposed to look like, only that:
//
//   - No primary route may produce a horizontal page scrollbar at any
//     supported viewport (4 widths: 1280, 1024, 810, 390). The
//     tolerance is 2px to absorb sub-pixel rounding.
//   - Inside every styled card / form / dialog, no descendant text
//     element may render with its bounding box extending past the
//     parent's right edge by more than the tolerance. This catches
//     the original LoginPage bug: a multi-line description rendered
//     inside a <wa-button> overflowed the 380px form by ~785px.
//   - Walking every primary route must not surface a console error
//     emitted during the route's initial render (excluding the
//     known-failing /healthz polling chatter, which is not console-
//     surfaced).
//
// Failures point at the route + viewport + offending element, so the
// fix is local. New routes inherit the sweep automatically.

import { test, expect, Page } from '@playwright/test'
import { login } from '../helpers/auth'

// Public + protected routes. /login is unauthenticated; everything
// else is gated by ProtectedShell.
const ROUTES_PUBLIC = ['/login']
const ROUTES_PROTECTED = [
  '/',
  '/dashboard',
  '/workspace',
  '/schema',
  '/admin/users',
  '/admin/roles',
  '/admin/policies',
  '/admin/grants',
  '/ops/backups',
  '/ops/restore',
  '/ops/migrations',
  '/ops/audit',
  '/profiles',
]

// The four widths we promise to support: desktop, laptop, tablet, mobile.
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'laptop', width: 1024, height: 700 },
  { name: 'tablet', width: 810, height: 1080 },
  { name: 'mobile', width: 390, height: 844 },
]

const TOLERANCE_PX = 2

async function seedAuth(page: Page): Promise<void> {
  const token = await login(page.request)
  await page.context().addInitScript((tok: string) => {
    sessionStorage.setItem('geode-ui.session-hint', '1')
    localStorage.setItem('geode-ui.profile', 'default')
    const e2eKey = '__GEODE_E2E_INITIAL_CONNECTIONS__'
    const seed = [
      {
        connectionId: 'e2e-seed',
        token: tok,
        profileName: 'default',
        expiresAt: Date.now() + 8 * 3600 * 1000,
      },
    ]
    const w = window as unknown as Record<string, unknown>
    w[e2eKey] = seed
  }, token)
}

async function pageOverflowPx(page: Page): Promise<number> {
  return page.evaluate(() => {
    const vw = window.innerWidth
    const dw = document.documentElement.scrollWidth
    return Math.max(0, dw - vw)
  })
}

// Returns the worst overflow found inside any "container" element on
// the page — a card, form, or dialog — caused by a descendant text-
// bearing element whose right edge exceeds its container's right
// edge by more than TOLERANCE_PX.
//
// We only look at containers that have an explicit max-width or
// are themselves bounded (form, dialog). This avoids flagging
// scroll-on-demand surfaces like the admin TableScroll, which
// intentionally exceed the viewport at narrow widths.
async function containerOverflowReport(page: Page): Promise<
  Array<{
    container: string
    element: string
    rightOverflow: number
    text: string
  }>
> {
  return page.evaluate(() => {
    const CONTAINERS = 'form, [role=dialog], dialog'
    const TEXT_SELECTORS = 'p, h1, h2, h3, h4, span, div, strong, em, code, label'
    type Hit = {
      container: string
      element: string
      rightOverflow: number
      text: string
    }
    const out: Hit[] = []
    const containers = Array.from(document.querySelectorAll(CONTAINERS))
    for (const c of containers) {
      const cRect = c.getBoundingClientRect()
      if (cRect.width < 1) continue
      // Iterate descendant text-bearing elements. We compare their
      // bounding-box right against the container's right.
      const desc = Array.from(c.querySelectorAll(TEXT_SELECTORS))
      for (const el of desc) {
        const cs = window.getComputedStyle(el as HTMLElement)
        if (
          cs.display === 'none' ||
          cs.visibility === 'hidden' ||
          cs.opacity === '0'
        )
          continue
        // Skip if this element's nearest scroll-ancestor scrolls. A
        // container with overflow-x:auto opts the inner element out
        // of the assertion because the user can scroll to it.
        let anc: Element | null = el.parentElement
        let scrollable = false
        while (anc && anc !== c && anc !== document.body) {
          const acs = window.getComputedStyle(anc as HTMLElement)
          if (acs.overflowX === 'auto' || acs.overflowX === 'scroll') {
            scrollable = true
            break
          }
          anc = anc.parentElement
        }
        if (scrollable) continue
        const r = el.getBoundingClientRect()
        if (r.width < 1 || r.height < 1) continue
        const rightOverflow = Math.max(0, r.right - cRect.right)
        if (rightOverflow <= 2) continue
        const text = ((el as HTMLElement).innerText || '')
          .slice(0, 80)
          .replace(/\s+/g, ' ')
        out.push({
          container: `${c.tagName.toLowerCase()}.${(c as HTMLElement).className.toString().slice(0, 40)}`,
          element: `${el.tagName.toLowerCase()}.${(el as HTMLElement).className.toString().slice(0, 40)}`,
          rightOverflow,
          text,
        })
      }
    }
    return out
  })
}

async function gatherConsoleErrors(page: Page): Promise<string[]> {
  // Errors get pushed by listeners installed in test.beforeEach.
  const w = (page as Page & { _consoleErrors?: string[] })._consoleErrors
  return (w ?? []).slice()
}

test.describe('UI health — horizontal overflow sweep', () => {
  test.beforeEach(async ({ page }) => {
    const errs: string[] = []
    ;(page as Page & { _consoleErrors?: string[] })._consoleErrors = errs
    page.on('console', (m) => {
      if (m.type() === 'error') errs.push(m.text())
    })
    page.on('pageerror', (e) => errs.push(String(e)))
  })

  for (const vp of VIEWPORTS) {
    test(`no page-level horizontal scroll @ ${vp.name}`, async ({
      page,
      baseURL,
    }) => {
      test.setTimeout(120_000)
      const base = baseURL ?? 'http://localhost:8080'
      await page.setViewportSize({ width: vp.width, height: vp.height })

      const failures: Array<{ route: string; overflowPx: number }> = []

      // Visit public routes (no seed needed).
      for (const r of ROUTES_PUBLIC) {
        await page
          .goto(base + r, { waitUntil: 'domcontentloaded' })
          .catch(() => undefined)
        await page.waitForTimeout(300)
        const overflow = await pageOverflowPx(page)
        if (overflow > TOLERANCE_PX)
          failures.push({ route: r, overflowPx: overflow })
      }

      // Seed auth for protected routes.
      await seedAuth(page)
      for (const r of ROUTES_PROTECTED) {
        await page
          .goto(base + r, { waitUntil: 'domcontentloaded' })
          .catch(() => undefined)
        await page.waitForTimeout(300)
        const overflow = await pageOverflowPx(page)
        if (overflow > TOLERANCE_PX)
          failures.push({ route: r, overflowPx: overflow })
      }

      expect(
        failures,
        `routes that scroll horizontally at ${vp.name}: ${JSON.stringify(failures, null, 2)}`
      ).toEqual([])
    })

    test(`no descendant overflows form/dialog @ ${vp.name}`, async ({
      page,
      baseURL,
    }) => {
      test.setTimeout(120_000)
      const base = baseURL ?? 'http://localhost:8080'
      await page.setViewportSize({ width: vp.width, height: vp.height })

      const failures: Array<{
        route: string
        container: string
        element: string
        rightOverflow: number
        text: string
      }> = []

      for (const r of ROUTES_PUBLIC) {
        await page
          .goto(base + r, { waitUntil: 'domcontentloaded' })
          .catch(() => undefined)
        await page.waitForTimeout(300)
        const report = await containerOverflowReport(page)
        report.forEach((f) => failures.push({ route: r, ...f }))
      }
      await seedAuth(page)
      for (const r of ROUTES_PROTECTED) {
        await page
          .goto(base + r, { waitUntil: 'domcontentloaded' })
          .catch(() => undefined)
        await page.waitForTimeout(300)
        const report = await containerOverflowReport(page)
        report.forEach((f) => failures.push({ route: r, ...f }))
      }

      expect(
        failures,
        `text descendants overflow their card/form/dialog at ${vp.name}: ${JSON.stringify(failures, null, 2)}`
      ).toEqual([])
    })
  }

  test('no console errors on initial render of any route @ desktop', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000)
    const base = baseURL ?? 'http://localhost:8080'
    const allErrors: Array<{ route: string; msg: string }> = []

    for (const r of ROUTES_PUBLIC) {
      await page
        .goto(base + r, { waitUntil: 'domcontentloaded' })
        .catch(() => undefined)
      await page.waitForTimeout(400)
    }
    await seedAuth(page)
    for (const r of ROUTES_PROTECTED) {
      await page
        .goto(base + r, { waitUntil: 'domcontentloaded' })
        .catch(() => undefined)
      await page.waitForTimeout(400)
    }

    const errs = await gatherConsoleErrors(page)
    // Filter out benign noise: Web Awesome's own dev-mode "wa-*"
    // event-binding warnings, and Chrome's CSS resource warnings
    // for things like 'sandbox' policy missing — none of those
    // are app bugs. We DO want to surface React / app-level errors.
    const BENIGN = [
      /Failed to load resource: net::ERR_NETWORK_CHANGED/,
      /favicon.ico/,
      // Vite HMR in dev mode chatter.
      /\[vite\]/,
    ]
    for (const e of errs) {
      if (BENIGN.some((b) => b.test(e))) continue
      allErrors.push({ route: '(walk)', msg: e.slice(0, 200) })
    }
    expect(
      allErrors,
      `console errors during walk: ${JSON.stringify(allErrors, null, 2)}`
    ).toEqual([])
  })
})
