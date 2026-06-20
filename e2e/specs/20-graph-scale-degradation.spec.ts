import { test, expect } from '@playwright/test'

test.describe.configure({ mode: 'serial', retries: 0 })

test('scale degradation: large tier disables cxtmenu / tooltip / badges / domNodes', async ({
  page,
}) => {
  test.setTimeout(60_000)
  await page.goto('/dev/graph-bench?n=6000&renderer=cytoscape')
  // Warmup for layout to complete + tier write to land.
  await page.waitForTimeout(5_000)

  // Tier write should have produced a graph:tier:large mark.
  const hadLargeTier = await page.evaluate(() => {
    const entries = performance.getEntriesByName('graph:tier:large', 'mark')
    return entries.length > 0
  })
  expect(hadLargeTier).toBe(true)

  // cxtmenu trigger: a right-click on the graph in "large" tier should
  // NOT open the context menu (its consumer is mounted but tier-gated
  // off). Probe via the DOM: cxtmenu root element should not exist.
  //
  // Cytoscape stacks several <canvas> layers, all absolutely positioned
  // overlays that Playwright's actionability check treats as not
  // "visible" (the selectbox layer is even height=0). Locator-based
  // clicks therefore hang until timeout. Dispatch the pointer events at
  // a coordinate inside the graph viewport instead — that reaches the
  // cytoscape canvas listeners without requiring an actionable locator,
  // which is all this absence-assertion needs.
  const graphPage = page.locator('[data-testid="graph-bench-page"]')
  await expect(graphPage).toBeVisible()
  const box = await graphPage.boundingBox()
  expect(box).not.toBeNull()
  if (!box) return
  // Left-of-centre point: the graph canvas fills the left region while
  // the controls panel sits on the right, so a quarter-width x keeps us
  // over the canvas.
  const px = box.x + box.width * 0.25
  const py = box.y + box.height * 0.5

  await page.mouse.click(px, py, { button: 'right' })
  const cxtmenu = page.locator('.cy-cxtmenu')
  await expect(cxtmenu).toHaveCount(0)

  // Tooltip: hover the graph area — tooltip body should not appear.
  await page.mouse.move(px, py)
  await expect(page.locator('[data-testid="graph-tooltip"]')).toHaveCount(0)

  // Badges: badge root has data-testid="graph-badges-root"; should not be in DOM.
  await expect(page.locator('[data-testid="graph-badges-root"]')).toHaveCount(0)

  // domNodes: asserting no DOM-node card hosts exist on top of the canvas.
  await expect(page.locator('.gv-custom-node-host')).toHaveCount(0)
})
