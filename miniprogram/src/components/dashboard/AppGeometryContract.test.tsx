import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Image: 'image' }))
import { DashboardVehicleArt } from './DashboardParts'
import { APP_DISPLAY_CONTRACT } from '../../domain/app_display_contract'
import { readFileSync } from 'node:fs'
it.each([320, 375, 430])('keeps the 3:2 image frame responsive at %ipx', width => {
  let tree!: TestRenderer.ReactTestRenderer
  act(() => { tree = TestRenderer.create(<div style={{ width }}><DashboardVehicleArt car={{ model: 'Y' }}
    imageSrc="/synthetic-vehicle.png" imageLoading={false} imageError={false} onRetryImage={() => {}} /></div>) })
  expect(tree.root.findByProps({ className: 'dashboard-vehicle-frame' })).toBeDefined()
  expect(tree.root.findByProps({ className: 'dashboard-vehicle-image' })).toBeDefined()
  expect(readFileSync('src/pages/vehicle/index.scss', 'utf8')).toMatch(/dashboard-vehicle-frame\s*\{[^}]*padding-top:66\.6667%/)
  expect(APP_DISPLAY_CONTRACT.vehicleHeroHeight).toBe(170)
  act(() => tree.unmount())
})
