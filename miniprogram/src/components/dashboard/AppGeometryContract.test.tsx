import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Image: 'image' }))
vi.mock('@tarojs/taro', () => ({ default: { showModal: vi.fn() } }))
import { DashboardHero, DashboardVehicleArt } from './DashboardParts'
import type { Car, CarStatus } from '../../services/types'
import { APP_DISPLAY_CONTRACT } from '../../domain/app_display_contract'
it.each([320, 375, 430])('uses App logical geometry at %ipx without width-dependent rpx scaling', width => {
  let tree!: TestRenderer.ReactTestRenderer
  act(() => { tree = TestRenderer.create(<div style={{ width }}><DashboardVehicleArt car={{ model: 'Y' }}
    imageSrc="/synthetic-vehicle.png" imageLoading={false} imageError={false} onRetryImage={() => {}} /></div>) })
  expect(tree.root.findByProps({ className: 'dashboard-vehicle-art' }).props.style.height).toBe('170px')
  expect(tree.root.findByProps({ className: 'dashboard-vehicle-image' }).props.style).toBe('height:160px')
  expect(APP_DISPLAY_CONTRACT.vehicleHeroHeight).toBe(170)
  act(() => tree.unmount())
})

it('opens battery health and range through separate native buttons without bubbling', () => {
  const battery = vi.fn(), range = vi.fn(), stopPropagation = vi.fn()
  const tree = TestRenderer.create(<DashboardHero car={{ model: 'Y', capacityKwh: 61 } as Car}
    status={{ batteryLevel: 72, ratedRange: 297 } as CarStatus}
    imageSrc="/synthetic-vehicle.png" imageLoading={false} imageError={false}
    onRetryImage={() => {}} onOpenBattery={battery} onOpenRange={range} />)
  const healthButton = tree.root.findByProps({ ariaLabel: '查看电池健康' })
  expect(healthButton.type).toBe('button')
  expect(healthButton.findByProps({ className: 'dashboard-capacity-value' }).children.join('')).toContain('61 kWh')
  act(() => healthButton.props.onClick({ stopPropagation }))
  expect(battery).toHaveBeenCalledTimes(1)
  expect(range).not.toHaveBeenCalled()
  act(() => tree.root.findByProps({ ariaLabel: '续航 297 km' }).props.onClick({ stopPropagation }))
  expect(range).toHaveBeenCalledTimes(1)
  expect(battery).toHaveBeenCalledTimes(1)
  expect(stopPropagation).toHaveBeenCalledTimes(2)
  act(() => tree.unmount())
})
