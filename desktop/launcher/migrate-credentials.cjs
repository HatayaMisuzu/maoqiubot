const { app, safeStorage } = require('electron')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

const { MAOQIU_MIGRATE_PROFILE: profile, MAOQIU_DATA: data } = process.env
if (!profile || !data) app.exit(1)
else {
  app.setName('小毛球 Bot 工作台')
  app.setPath('userData', profile)
  app.whenReady().then(async () => {
    const { readHostLock } = await import(pathToFileURL(join(__dirname, '../../server/index.ts')).href)
    if (readHostLock(data)) throw Error('宿主仍在运行')
    const { migrateElectronCredentialsForIndependentHost } = await import(pathToFileURL(join(__dirname, '../../server/db/secret-protection.ts')).href)
    if (!safeStorage.isEncryptionAvailable()) throw Error('Electron 凭据保护不可用')
    const converted = migrateElectronCredentialsForIndependentHost(data, ciphertext => safeStorage.decryptString(Buffer.from(ciphertext, 'base64')))
    writeFileSync(join(profile, 'result.json'), JSON.stringify({ converted }), { flag: 'wx', mode: 0o600 })
    app.exit(0)
  }).catch(() => app.exit(1))
}
