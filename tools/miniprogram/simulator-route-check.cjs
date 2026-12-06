const assert = require('node:assert/strict')

const kinds = {
  tools: {
    account: '账号与授权', settings: '设置', language: '语言与单位', maps: '地图与导航',
    localData: '本机数据', permissions: '提醒与权限', tariff: '分时电价配置', location: '车辆位置',
    temperature: '温度趋势', tpms: '胎压趋势', tpmsSettings: '每辆车的冷态胎压设置',
    sentry: '哨兵历史', updates: '软件', export: '导出数据', report: '年度报告',
    countries: '已到访国家', regions: '已到访地区', whereWasI: '我曾在哪里', about: '关于',
    vehiclePreview: '3D 车辆',
  },
  insights: { battery: '电池健康', range: '续航分析', cost: '费用分析', longTrips: '长途旅程', currentCharge: '当前充电' },
  analysis: { stats: '统计', mileage: '里程', efficiency: '能耗分析', timeline: '时间线', vampire: '待机能耗',
    curves: '行程曲线分析', parked: '驻车详情', chargeCurves: '充电曲线分析' },
}

const entries = [
  { route: '/pages/vehicle/index', marker: '.vehicle-page .dashboard-battery-trend' },
  { route: '/pages/drives/index', marker: '.drives-page .history-interval' },
  { route: '/pages/charges/index', marker: '.charges-page .history-interval' },
  { route: '/pages/me/index', marker: '.more-page .compact-account-hero' },
  { route: '/pages/legal/index', title: 'MateLink 服务条款', marker: '.legal-version' },
  { route: '/pages/auth/index', title: 'Tesla 官方授权', contains: '合成数据模式下授权不可用' },
  { route: '/pages/analysis/index', title: kinds.analysis.stats },
  { route: '/pages/insights/index', title: kinds.insights.battery },
  { route: '/pages/tools/index', title: kinds.tools.settings },
]
for (const [family, titles] of Object.entries(kinds)) {
  for (const [kind, title] of Object.entries(titles)) entries.push({ route: `/pages/${family}/index?kind=${kind}`, title })
}

async function checkSimulatorEntry(driver, entry) {
  const { path } = await driver.go(entry.route)
  assert.equal('/' + path, entry.route.split('?')[0], entry.route)
  if (entry.title) assert.equal((await driver.text('.subpage-title')).trim(), entry.title, entry.route)
  if (entry.marker) assert.ok((await driver.es(entry.marker)).length, `${entry.route} 缺少 ${entry.marker}`)
  if (entry.contains) assert.ok((await driver.text('.page')).includes(entry.contains), entry.route)
  return { route: entry.route, path, title: entry.title ?? null, marker: entry.marker ?? null }
}

module.exports = { entries, checkSimulatorEntry }
