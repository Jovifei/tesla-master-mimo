import { describe, expect, it } from 'vitest'
import { speedColoredRoute, ROUTE_SPEED_BANDS, UNKNOWN_ROUTE_SPEED_COLOR } from './drive_route'
import { mapCoordinate } from './map_coordinate'

const point = (speedKmh: number | null, longitude = 116.4) => ({ latitude: 39.9, longitude, speedKmh })

describe('speed-colored drive route', () => {
  it.each([
    [0, 0], [29.999, 0], [30, 1], [59.999, 1],
    [60, 2], [89.999, 2], [90, 3], [130, 3],
  ])('colors a measured %s km/h edge in band %s', (speed, band) => {
    const route = speedColoredRoute([point(speed), point(speed, 116.41)])
    expect(route.polylines[0].color).toBe(ROUTE_SPEED_BANDS[band].color)
    expect(route.polylines[0].points).toEqual([mapCoordinate(39.9, 116.4), mapCoordinate(39.9, 116.41)])
  })

  it('uses the neighboring speeds and shares the endpoint at a color change', () => {
    const route = speedColoredRoute([point(0), point(0, 116.41), point(80, 116.42), point(100, 116.43)])
    expect(route.polylines.map(line => line.color)).toEqual(ROUTE_SPEED_BANDS.filter((_, index) => index !== 2).map(band => band.color))
    expect(route.polylines[0].points[route.polylines[0].points.length - 1]).toEqual(route.polylines[1].points[0])
    expect(route.polylines[1].points[route.polylines[1].points.length - 1]).toEqual(route.polylines[2].points[0])
  })

  it.each([null, NaN, Infinity, -1])('preserves unknown speed %s without treating it as zero', speed => {
    expect(speedColoredRoute([point(40), point(speed, 116.41), point(40, 116.42)]).polylines)
      .toEqual([{ points: [mapCoordinate(39.9, 116.4), mapCoordinate(39.9, 116.41), mapCoordinate(39.9, 116.42)], color: UNKNOWN_ROUTE_SPEED_COLOR, width: 4 }])
  })

  it.each([
    { latitude: null, longitude: 116.4, speedKmh: 20 },
    { latitude: NaN, longitude: 116.4, speedKmh: 20 },
    { latitude: 91, longitude: 116.4, speedKmh: 20 },
    { latitude: 0, longitude: 0, speedKmh: 20 },
  ])('breaks matching colors at an invalid coordinate', invalid => {
    const route = speedColoredRoute([point(20), point(20, 116.41), invalid, point(20, 116.42), point(20, 116.43)])
    expect(route.polylines.map(line => line.points.length)).toEqual([2, 2])
    expect(route.allValidPoints).toHaveLength(4)
  })

  it('merges adjacent matching edges and leaves isolated points unconnected', () => {
    expect(speedColoredRoute([point(20), point(20, 116.41), point(20, 116.42)]).polylines).toHaveLength(1)
    expect(speedColoredRoute([point(20)]).polylines).toEqual([])
    expect(speedColoredRoute([])).toEqual({ allValidPoints: [], polylines: [] })
  })
})
