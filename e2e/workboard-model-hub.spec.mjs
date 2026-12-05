import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { startServer } from '../server/index.ts'

test('工作台可单独安装任务板和资源中心，实际保存计划和渠道', async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), 'maoqiu-workboard-browser-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
  try {
    await once(app.server, 'listening')
    await page.goto('http://127.0.0.1:' + app.server.address().port + '/login?ticket=' + app.ticket)
    const dialog = page.locator('#dialog')
    const board = page.getByRole('button', { name: '任务与计划', exact: true })
    const hub = page.getByRole('button', { name: '工作资源', exact: true })
    const close = () => dialog.locator('.dialog-head').getByRole('button', { name: '关闭' }).click()
    const heading = name => expect(dialog.getByRole('heading', { name, exact: true })).toBeVisible()
    const install = async name => {
      await dialog.getByRole('button', { name: '插件与 Skill' }).click()
      await dialog.getByRole('button', { name: '默认可选插件库' }).click()
      await heading('默认可选插件库')
      for (const checkbox of await dialog.getByRole('checkbox').all()) await checkbox.uncheck()
      await dialog.getByLabel(new RegExp(name)).check()
      await dialog.getByRole('button', { name: '安装并审查所选' }).click()
      await dialog.getByRole('button', { name: '授权并启用所选版本' }).click()
      const installed = dialog.locator('article.record').filter({ hasText: name })
      await expect(installed.getByRole('button', { name: '停用', exact: true })).toBeVisible()
      await close()
    }
    await board.click()
    await heading('任务与计划中心')
    await install('任务与计划中心')
    await hub.click()
    await expect(dialog.getByRole('button', { name: '插件与 Skill' })).toBeVisible()
    await install('模型资源中心')
    await board.click()
    await dialog.getByRole('button', { name: '新建事项' }).click()
    await dialog.getByLabel('标题', { exact: true }).fill('资料核查计划')
    await dialog.getByLabel('执行目标').fill('核对公开资料与来源')
    await dialog.getByLabel('验收条件（每行一项）').fill('给出原始来源')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await heading('资料核查计划')
    await dialog.getByRole('button', { name: '添加步骤' }).click()
    await dialog.getByLabel('步骤', { exact: true }).fill('收集来源')
    await dialog.getByRole('button', { name: '添加', exact: true }).click()
    await expect(dialog.getByText('收集来源', { exact: true }).first()).toBeVisible()
    await dialog.getByRole('button', { name: '添加步骤' }).click()
    await dialog.getByLabel('步骤', { exact: true }).fill('核查引用')
    await dialog.getByLabel('前置步骤').selectOption({ label: '收集来源' })
    await dialog.getByRole('button', { name: '添加', exact: true }).click()
    await dialog.getByRole('button', { name: '上移', exact: true }).click()
    await expect(dialog.locator('article.record').nth(1)).toContainText('核查引用')
    await dialog.getByRole('button', { name: '暂停', exact: true }).click()
    await expect(dialog.getByText('暂缓', { exact: true })).toBeVisible()
    await page.reload()
    await board.click()
    await dialog.getByRole('button', { name: '查看计划' }).click()
    await heading('资料核查计划')
    await expect(dialog.locator('article.record').nth(1)).toContainText('收集来源')
    await expect(dialog.getByText('暂缓', { exact: true })).toBeVisible()
    if (process.env.MAOQIU_WORKBENCH_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.MAOQIU_WORKBENCH_SCREENSHOTS, 'workboard.png') })
    }
    await close()
    await hub.click()
    await heading('模型资源中心')
    await dialog.getByRole('button', { name: '登记渠道' }).click()
    await dialog.getByLabel('渠道名称').fill('公开测试权益')
    await dialog.getByLabel('套餐或账户权益').fill('短期可用额度，等待核验')
    await expect(dialog.getByRole('combobox', { name: '状态', exact: true })).toHaveValue('candidate')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await heading('模型资源中心')
    await expect(dialog.locator('article.record').filter({ hasText: '公开测试权益' })).toContainText('待核验')
    await expect(dialog.getByRole('button', { name: '高级 Agent 设置' })).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    const width = await dialog.boundingBox()
    expect(width.x).toBeGreaterThanOrEqual(0)
    expect(width.x + width.width).toBeLessThanOrEqual(391)
    if (process.env.MAOQIU_WORKBENCH_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.MAOQIU_WORKBENCH_SCREENSHOTS, 'model-hub-mobile.png') })
    }
    expect(errors).toEqual([])
  } finally {
    await page.close()
    const close = app.close()
    app.server.closeAllConnections()
    await close
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
