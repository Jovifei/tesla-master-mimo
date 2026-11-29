package com.matelink.domain.map

import com.matelink.data.api.models.DrivePosition
import java.time.Instant
import org.junit.Assert.*
import org.junit.Test

class DriveSpeedRouteTest {
    private fun point(second: Int, speed: Double? = 0.0, latitude: Double? = 31.0 + second * 0.001) =
        DrivePosition(date = Instant.parse("2026-11-27T00:00:00Z").plusSeconds(second.toLong()).toString(),
            latitude = latitude, longitude = 121.0, speed = speed)
    private fun segments(points: List<DrivePosition>, unit: String? = "km") =
        driveSpeedRouteSegments(points, unit, null, null)

    @Test fun physicalSpeedBoundariesAndLegacyUnits() {
        for ((speed, band) in listOf(0.0 to RouteSpeedBand.LOW, 59.9 to RouteSpeedBand.LOW,
            60.0 to RouteSpeedBand.MEDIUM, 119.9 to RouteSpeedBand.MEDIUM, 120.0 to RouteSpeedBand.HIGH)) {
            assertEquals(band, segments(listOf(point(0, speed), point(1, speed))).single().band)
            assertEquals(band, segments(listOf(point(0, speed), point(1, speed)), null).single().band)
        }
        assertEquals(RouteSpeedBand.HIGH, segments(listOf(point(0, 80.0), point(1, 80.0)), "mi").single().band)
        assertEquals(RouteSpeedBand.UNKNOWN, segments(listOf(point(0, 50.0), point(1, 50.0)), "").single().band)
    }

    @Test fun adjacentMeansShareTheOriginalBoundaryAndSameBandsAreMerged() {
        val result = segments(listOf(point(0, 10.0), point(1, 10.0), point(2, 30.0), point(3, 210.0)))
        assertEquals(listOf(RouteSpeedBand.LOW, RouteSpeedBand.HIGH), result.map { it.band })
        assertEquals(3, result.first().points.size)
        assertEquals(result.first().points.last(), result.last().points.first())
        assertEquals(31.003 to 121.0, result.last().points.last())
    }

    @Test fun missingNegativeAndNonfiniteSpeedsNeverBecomeZero() {
        for (speed in listOf(null, -1.0, Double.NaN, Double.POSITIVE_INFINITY)) {
            assertEquals(RouteSpeedBand.UNKNOWN, segments(listOf(point(0, speed), point(1, 10.0))).single().band)
        }
    }

    @Test fun gapsInvalidGpsAndMissingClockNeverGetBridged() {
        for (middle in listOf(point(1, latitude = null), point(1, latitude = 99.0), point(1).copy(date = null))) {
            assertTrue(segments(listOf(point(0), middle, point(2))).isEmpty())
        }
        assertTrue(segments(listOf(point(0), point(120))).isEmpty())
        assertTrue(segments(listOf(point(0))).isEmpty())
        assertTrue(segments(listOf(point(0).copy(date = null), point(1).copy(date = null))).isEmpty())
    }

    @Test fun timeSortingReturnsAndStationarySamplesPreserveTheirOwnSpeed() {
        val a = point(0, 10.0)
        val b = point(10, 10.0)
        val pause = point(20, 130.0, b.latitude)
        val back = point(30, 130.0, a.latitude)
        val result = segments(listOf(back, pause, a, b))
        assertEquals(listOf(RouteSpeedBand.LOW, RouteSpeedBand.HIGH), result.map { it.band })
        assertEquals(result.first().points.first(), result.last().points.last())
    }

    @Test fun conflictingSameTimeSpeedIsUnknownAndWindowExcludesOtherRecords() {
        val result = segments(listOf(point(0, 10.0), point(0, 90.0), point(1, 10.0)))
        assertEquals(RouteSpeedBand.UNKNOWN, result.single().band)
        assertTrue(segments(listOf(point(0), point(0, latitude = 32.0), point(1))).isEmpty())
        val window = driveSpeedRouteSegments(listOf(point(0), point(1), point(2)), "km",
            point(1).date, point(2).date)
        assertEquals(31.001 to 121.0, window.single().points.first())
    }
}
