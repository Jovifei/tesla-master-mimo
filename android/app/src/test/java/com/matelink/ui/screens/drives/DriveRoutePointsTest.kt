package com.matelink.ui.screens.drives

import com.matelink.data.api.models.DrivePosition
import org.junit.Assert.assertEquals
import org.junit.Test

class DriveRoutePointsTest {
    @Test fun duplicateMissingAndInvalidCoordinatesCannotImplyAnAtoBRoute() {
        val points = usableDriveRoutePoints(listOf(
            DrivePosition(latitude = 30.30, longitude = 120.10),
            DrivePosition(latitude = 30.30, longitude = 120.10),
            DrivePosition(latitude = 0.0, longitude = 0.0),
            DrivePosition(latitude = null, longitude = 120.11),
            DrivePosition(latitude = 999.0, longitude = 120.11)
        ))
        assertEquals(listOf(30.30 to 120.10), points)
    }

    @Test fun twoDistinctValidPointsRemainAvailableForTheRealRoute() {
        val points = usableDriveRoutePoints(listOf(
            DrivePosition(latitude = 30.30, longitude = 120.10),
            DrivePosition(latitude = 30.31, longitude = 120.12)
        ))
        assertEquals(listOf(30.30 to 120.10, 30.31 to 120.12), points)
    }

    @Test fun renderedGeometryKeepsGapsAndTheTrueLastObservedEndpoint() {
        val points = listOf(0, 10, 120).map { second ->
            DrivePosition(date = java.time.Instant.parse("2026-11-27T00:00:00Z").plusSeconds(second.toLong()).toString(),
                latitude = 31.0 + second / 1000.0, longitude = 121.0, speed = 40.0)
        }
        val geometry = driveMapGeometry(points, null, null, null, null)
        assertEquals(listOf(2, 1), geometry.segments.map { it.size })
        assertEquals(31.12 to 121.0, geometry.segments.flatten().last())
        assertEquals(false, geometry.dotted)
    }

    @Test fun legacyUntimedGeometryIsDottedAndInvalidEndpointsAreRejected() {
        val points = listOf(DrivePosition(latitude = 31.0, longitude = 121.0),
            DrivePosition(latitude = 31.1, longitude = 121.1))
        val legacy = driveMapGeometry(points, null, null, null, null)
        assertEquals(true, legacy.dotted)
        assertEquals(2, legacy.segments.single().size)
        assertEquals(emptyList<List<Pair<Double, Double>>>(),
            driveMapGeometry(emptyList(), null, null, 99.0 to 121.0, 31.0 to 121.0).segments)
    }

    @Test fun isolatedObservationsCannotInventAtoBAndVerifiedBoundariesRemainDotted() {
        val points = listOf(0, 120).map { second ->
            DrivePosition(date = java.time.Instant.parse("2026-11-27T00:00:00Z").plusSeconds(second.toLong()).toString(),
                latitude = 31.0 + second / 1000.0, longitude = 121.0)
        }
        assertEquals(emptyList<List<Pair<Double, Double>>>(),
            driveMapGeometry(points.take(1), null, null, null, null).segments)
        assertEquals(emptyList<List<Pair<Double, Double>>>(),
            driveMapGeometry(points, null, null, null, null).segments)
        val endpoints = listOf(30.0 to 120.0, 30.1 to 120.1)
        val fallback = driveMapGeometry(points, null, null, endpoints.first(), endpoints.last())
        assertEquals(listOf(endpoints), fallback.segments)
        assertEquals(true, fallback.dotted)
        assertEquals(emptyList<List<Pair<Double, Double>>>(),
            driveMapGeometry(points, null, null, endpoints.first(), endpoints.first()).segments)
    }
}
