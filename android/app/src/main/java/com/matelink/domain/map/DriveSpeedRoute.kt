package com.matelink.domain.map

import com.matelink.data.api.models.DrivePosition
import com.matelink.data.api.models.driveDistanceKm

internal enum class RouteSpeedBand(val argb: Long) {
    LOW(0xFF15803D), MEDIUM(0xFFD97706), HIGH(0xFFDC2626), UNKNOWN(0xFF64748B)
}

internal data class DriveSpeedSegment(
    val points: List<Pair<Double, Double>>, val band: RouteSpeedBand
)

/** Each observed edge uses the mean of its two measured speeds, in km/h. */
internal fun driveSpeedRouteSegments(
    positions: List<DrivePosition>, lengthUnit: String?, startDate: String?, endDate: String?
): List<DriveSpeedSegment> = buildList {
    observedDrivePositionSegments(positions, startDate, endDate).forEach { observed ->
        var points = mutableListOf<Pair<Double, Double>>()
        var currentBand: RouteSpeedBand? = null
        observed.zipWithNext().forEach { (first, second) ->
            val from = requireNotNull(first.latitude) to requireNotNull(first.longitude)
            val to = requireNotNull(second.latitude) to requireNotNull(second.longitude)
            if (from != to) {
                val firstSpeed = driveDistanceKm(first.speed, lengthUnit)
                val secondSpeed = driveDistanceKm(second.speed, lengthUnit)
                val mean = if (firstSpeed != null && secondSpeed != null) firstSpeed / 2 + secondSpeed / 2 else null
                val band = when {
                    mean == null -> RouteSpeedBand.UNKNOWN
                    mean < 60 -> RouteSpeedBand.LOW
                    mean < 120 -> RouteSpeedBand.MEDIUM
                    else -> RouteSpeedBand.HIGH
                }
                if (band != currentBand) {
                    currentBand?.let { add(DriveSpeedSegment(points.toList(), it)) }
                    points = mutableListOf(from)
                    currentBand = band
                }
                points.add(to)
            }
        }
        currentBand?.let { add(DriveSpeedSegment(points.toList(), it)) }
    }
}
