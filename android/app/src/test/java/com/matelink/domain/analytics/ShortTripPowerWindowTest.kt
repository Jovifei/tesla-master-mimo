package com.matelink.domain.analytics

import org.junit.Assert.*
import org.junit.Test

class ShortTripPowerWindowTest {
    private val start = "2026-11-29T00:00:00Z"
    private val end = "2026-11-29T00:00:30Z"
    private val power = listOf(DrivePowerSample(start, 12.0), DrivePowerSample(end, 12.0))

    @Test fun invalidTimestampCannotBecomeWholeTripEnergyWhenSocIsUnchanged() {
        val result = DriveEnergyResolver.resolve(null, 1.0, power + DrivePowerSample(null, 5.0),
            durationSeconds = 30, startDate = start, endDate = end, startSoc = 50, endSoc = 50)
        assertNull(result.energyKwh)
        assertEquals(DriveEnergySource.UNAVAILABLE, result.source)
        assertEquals(0.1, result.observedEnergyKwh!!, 1e-12)
    }

    @Test fun durationAloneCannotBindObservedPowerToTheTripWindow() {
        val result = DriveEnergyResolver.resolve(null, 1.0, power, durationSeconds = 30,
            startSoc = 50, endSoc = 50)
        assertNull(result.energyKwh)
        assertEquals(DriveEnergySource.UNAVAILABLE, result.source)
        assertEquals(0.1, result.observedEnergyKwh!!, 1e-12)
    }

    @Test fun validBoundedEightyFivePercentShortTripEstimateRemainsAvailable() {
        val samples = power + DrivePowerSample("2026-11-29T00:00:51Z", 12.0)
        val result = DriveEnergyResolver.resolve(null, 1.0, samples, durationSeconds = 60,
            startDate = start, endDate = "2026-11-29T00:01:00Z", startSoc = 50, endSoc = 50)
        assertEquals(0.17, result.energyKwh!!, 1e-12)
        assertEquals("power_integral_short_trip", result.qualityReason)
    }
}
