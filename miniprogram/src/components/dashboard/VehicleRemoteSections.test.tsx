import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import VehicleRemoteSections, { type VehicleRemoteSectionsProps } from './VehicleRemoteSections'
import type { CarStatus, ChargingSite } from '../../services/types'
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Input: 'input', Slider: 'slider', Image: 'image' }))
vi.mock('@tarojs/taro', () => ({ default: { showModal: vi.fn() } }))
const site: ChargingSite = { name: '合成真实来源站点', type: 'supercharger', latitude: 30, longitude: 120, distance_km: 1, available_stalls: 3, total_stalls: 4, site_closed: false, price_text: '1.2/度', parking_policy: '免费停车' }
const base: VehicleRemoteSectionsProps = { carId: 7, status: {} as CarStatus, onExecuteCommand: async () => {}, busyCommand: null, commandOutcome: null, onDismissOutcome() {}, nearbySites: null, nearbySource: null, nearbyLoading: false, nearbyError: false, onLoadNearby() {}, places: null, placesLoading: false, placesError: false, onLoadPlaces() {}, onCreatePlace: async () => {}, onDeletePlace: async () => {}, showControlCard: false, showPlaces: false }
function mount(overrides: Partial<VehicleRemoteSectionsProps>) { return TestRenderer.create(<VehicleRemoteSections {...base} {...overrides} />) }
function text(node: TestRenderer.ReactTestRenderer) { return node.root.findAllByType('text' as React.ElementType).flatMap(n => n.children).join(' ') }
it('keeps last obtained sites visible after an update fails without presenting old availability as live', async () => {
 const tree = mount({ nearbySites: [site], nearbySource: 'fleet_api', nearbyError: true })
 expect(text(tree)).toContain(site.name)
 expect(text(tree)).not.toContain('空闲')
 expect(text(tree)).not.toContain('1.0 km')
 expect(tree.root.findAllByProps({ ariaLabel: '查看附近充电说明' })).toHaveLength(0)
})
it('shows a retry action when no previous sites exist', async () => {
 const retry = vi.fn(), tree = mount({ nearbyError: true, onLoadNearby: retry })
 expect(text(tree)).toContain('附近充电站加载失败')
 await act(async () => { tree.root.findByProps({ className: 'nearby-error' }).findByType('button' as React.ElementType).props.onClick() })
 expect(retry).toHaveBeenCalledOnce()
})
it('shows cached site identity but hides transient price, closure, distance and availability', () => {
 const tree = mount({ nearbySites: [{ ...site, site_closed: true }], nearbySource: 'cache' })
 expect(text(tree)).toContain(site.name)
 expect(text(tree)).not.toContain('空闲')
 expect(text(tree)).not.toContain('已关闭')
 expect(text(tree)).not.toContain('1.0 km')
})
it('labels historical reference results without claiming current distance, availability or price', () => {
 const reference = { kind: 'last_observed_location' as const, scope: { origin: 'https://api.example.test', userId: 'a', carId: 7, stableId: 'uid7' }, latitude: 30, longitude: 120, unit: 'WGS84' as const,
  observed_at: new Date(Date.now() - 3600000).toISOString(), source: 'telemetry_mqtt' as const, time_basis: 'collector_received_at' as const, quality: 'last_observed' as const }
 const tree = mount({ nearbySites: [{ ...site, site_closed: true }], nearbySource: 'amap', nearbyMeta: { source: 'amap', location_reference: reference } })
 expect(text(tree)).toContain('上次位置附近充电')
 for (const hidden of ['空闲', '已关闭', '1.0 km', '1.2/度', '免费停车']) expect(text(tree)).not.toContain(hidden)
 expect(text(tree)).not.toContain(reference.observed_at)
})
it('keeps cloud-cache station identity with an explicit title and no current-only fields', () => {
 const tree = mount({ nearbySites: [site], nearbySource: 'cache', nearbyMeta: { source: 'cache', cache_kind: 'cloud', fetched_at: null } })
 expect(text(tree)).toContain('云端缓存充电站')
 expect(text(tree)).toContain(site.name)
 expect(text(tree)).not.toContain('上次位置附近充电')
 for (const hidden of ['空闲', '1.0 km', '1.2/度', '免费停车']) expect(text(tree)).not.toContain(hidden)
})
