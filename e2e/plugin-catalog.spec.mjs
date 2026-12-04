import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { startServer } from '../server/index.ts'

test('默认库离线可见，批量暂存和明确代码授权，停用后再次浏览不复活',async({page})=>{
  const dir=await mkdtemp(join(tmpdir(),'maoqiu-catalog-browser-'))
  const app=startServer({port:0,dataDir:dir,chat:false})
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  try{
    await once(app.server,'listening')
    const base=`http://127.0.0.1:${app.server.address().port}`
    const api=async()=>{
      const response=await fetch(base+'/api/v1/chat/plugins',{headers:{Authorization:'Bearer '+app.auth.cfg.ownerToken}})
      return response.json()
    }
    await page.goto(base+'/login?ticket='+app.ticket)
    await page.locator('#tools').getByRole('button',{name:'设置'}).click()
    const dialog=page.locator('#dialog')
    await dialog.getByRole('button',{name:'插件与 Skill'}).click()
    await dialog.getByRole('button',{name:'默认可选插件库'}).click()
    await expect(dialog.locator('article.record')).toHaveCount(12)
    await expect(dialog).toContainText('依赖说明')
    for(const checkbox of await dialog.getByRole('checkbox').all())await checkbox.uncheck()
    await dialog.getByLabel(/Data Lab/).check()
    await dialog.getByRole('button',{name:'安装并审查所选'}).click()
    await expect(dialog).toContainText('审查默认库所选版本')
    let state=await api()
    expect(state.plugins.find(pkg=>pkg.id==='data-lab').enabled).toBe(false)
    await dialog.getByRole('button',{name:'授权并启用所选版本'}).click()
    await expect(dialog).toContainText('请明确勾选')
    await dialog.getByLabel('已审查并信任以上固定摘要版本的本机代码').check()
    await dialog.getByRole('button',{name:'授权并启用所选版本'}).click()
    const card=dialog.locator('article.record').filter({hasText:'Data Lab'})
    await expect(card).toContainText('data_lab__chart_spec')
    let releaseRefresh,refreshRequested
    const refreshGate=new Promise(resolve=>{releaseRefresh=resolve})
    const refreshStarted=new Promise(resolve=>{refreshRequested=resolve})
    await page.route('**/api/v1/chat/plugins',async route=>{
      if(route.request().method()!=='GET'){await route.continue();return}
      const response=await route.fetch()
      refreshRequested()
      await refreshGate
      await route.fulfill({response})
    })
    await card.getByRole('button',{name:'停用',exact:true}).click()
    await refreshStarted
    await dialog.getByRole('button',{name:'默认可选插件库'}).click()
    await expect(dialog.getByRole('heading',{name:'默认可选插件库',exact:true})).toBeVisible()
    const refreshed=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname==='/api/v1/chat/plugins')
    releaseRefresh()
    await (await refreshed).finished()
    // Let the delivered response render before checking that it kept the newer view.
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    await expect(dialog.getByLabel(/Data Lab/)).not.toBeChecked()
    state=await api()
    expect(state.plugins.find(pkg=>pkg.id==='data-lab').explicitlyDisabled).toBe(true)
    expect(errors).toEqual([])
  }finally{
    await page.close()
    const close=app.close()
    app.server.closeAllConnections()
    await close
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  }
})
