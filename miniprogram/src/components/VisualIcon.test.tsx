import React from 'react'
import renderer from 'react-test-renderer'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'

vi.mock('@tarojs/components', () => ({ View: 'view', Image: 'image' }))
import VisualIcon, { type VisualIconName } from './VisualIcon'

const cases: [VisualIconName, string][] = [
  ['account', 'circle-user-round'], ['battery', 'battery'], ['chart', 'chart-no-axes-combined'],
  ['clock', 'rotate-ccw-clock'], ['cloud', 'cloud'], ['distance', 'map-pinned'],
  ['empty', 'info'], ['energy', 'zap'], ['info', 'info'], ['map', 'map'],
  ['money', 'circle-dollar-sign'], ['route', 'route'], ['settings', 'settings'],
  ['shield', 'shield-check'], ['speed', 'gauge'], ['timeline', 'chart-no-axes-column'],
  ['update', 'refresh-cw'], ['vehicle', 'car-front'], ['metricEnergy', 'zap'],
  ['metricDistance', 'navigation'], ['metricTime', 'clock-3'], ['metricSpeed', 'gauge'],
  ['metricCount', 'chart-no-axes-column'], ['metricDistanceSummary', 'navigation'],
  ['metricChargeCount', 'plug-zap'], ['metricChargeEnergy', 'battery-charging'],
  ['metricCost', 'circle-dollar-sign'], ['metricAvgCost', 'badge-dollar-sign'], ['chargeDc', 'zap'],
]

it.each(cases)('%s renders the correct local light and dark outline assets as decorative images', (name, asset) => {
  const tree = renderer.create(<VisualIcon name={name} />)
  const images = tree.root.findAllByType('image')
  expect(images).toHaveLength(2)
  expect(images[0].props.src).toContain(`/outline/light/${asset}.png`)
  expect(images[1].props.src).toContain(`/outline/dark/${asset}.png`)
  expect(images.map(image => image.props.className)).toEqual([
    'visual-outline-asset visual-outline-light', 'visual-outline-asset visual-outline-dark',
  ])
  for (const image of images) {
    expect(image.props.mode).toBe('aspectFit')
    expect(image.props['aria-hidden']).toBe('true')
  }
  expect(tree.root.findAllByType('text')).toHaveLength(0)
  tree.unmount()
})
it('provides 96px transparent local PNG variants for every used outline', () => {
  for (const asset of new Set(cases.map(([, name]) => name))) {
    for (const theme of ['light', 'dark']) {
      const png = readFileSync(resolve(process.cwd(), 'src/components/icons/outline', theme, `${asset}.png`))
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      expect([png.readUInt32BE(16), png.readUInt32BE(20), png[25]]).toEqual([96, 96, 6])
    }
  }
})
