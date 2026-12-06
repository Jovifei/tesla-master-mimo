const assert = require('node:assert/strict')
const { test } = require('node:test')
const { entries, checkSimulatorEntry } = require('./simulator-route-check.cjs')

test('covers 9 base routes and 33 uniquely named subpages', () => {
  assert.equal(new Set(entries.map(entry => entry.route)).size, 42)
  assert.equal(entries.filter(entry => entry.route.includes('?kind=')).length, 33)
  assert.equal(new Set(entries.filter(entry => entry.route.includes('?kind=')).map(entry => entry.title)).size, 33)
})

test('rejects apparently valid text from the wrong kind on the same base page', async () => {
  const entry = entries.find(item => item.route.endsWith('kind=updates'))
  const driver = { go: async () => ({ path: 'pages/tools/index' }), text: async () => '设置' }
  await assert.rejects(checkSimulatorEntry(driver, entry), /kind=updates/)
  driver.text = async () => ' 软件 '
  assert.equal((await checkSimulatorEntry(driver, entry)).title, '软件')
})

test('requires the authenticated fixture content on the basic page', async () => {
  const entry = entries.find(item => item.route === '/pages/drives/index')
  const driver = { go: async () => ({ path: 'pages/drives/index' }), es: async () => [] }
  await assert.rejects(checkSimulatorEntry(driver, entry), /history-interval/)
})

test('checks the authorization fixture text inside the rendered page', async () => {
  const entry = entries.find(item => item.route === '/pages/auth/index')
  const driver = {
    go: async () => ({ path: 'pages/auth/index' }),
    text: async selector => ({ '.subpage-title': 'Tesla 官方授权', '.page': '合成数据模式下授权不可用' }[selector] || ''),
  }
  assert.equal((await checkSimulatorEntry(driver, entry)).title, 'Tesla 官方授权')
})
