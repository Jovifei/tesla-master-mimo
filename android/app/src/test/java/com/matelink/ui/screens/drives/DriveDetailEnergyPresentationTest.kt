package com.matelink.ui.screens.drives

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DriveDetailEnergyPresentationTest {

    @Test
    fun apiEnergyKeepsPersistedValueAndZeroCoverage() {
        val presentation = presentDriveDetailEnergy(12.5, 150.0, "api", 0L, 0.0)

        assertEquals(12.5, presentation.energyKwh ?: error("energy missing"), 0.0001)
        assertEquals(DriveDetailEnergySource.API, presentation.source)
        assertEquals(0L, presentation.coverageSeconds)
        assertEquals(0.0, presentation.coverageRatio ?: error("coverage missing"), 0.0001)
    }

    @Test
    fun powerSamplesKeepPartialCoverage() {
        val presentation = presentDriveDetailEnergy(8.0, 160.0, "power_samples", 180L, 0.45)

        assertEquals(DriveDetailEnergySource.POWER_SAMPLES, presentation.source)
        assertEquals(180L, presentation.coverageSeconds)
        assertEquals(0.45, presentation.coverageRatio ?: error("coverage missing"), 0.0001)
        assertNull(presentation.efficiencyWhKm)
    }

    @Test
    fun powerSamplesKeepFullCoverage() {
        val presentation = presentDriveDetailEnergy(8.0, 160.0, "power_samples", 360L, 1.0)

        assertEquals(1.0, presentation.coverageRatio ?: error("coverage missing"), 0.0001)
    }

    @Test
    fun missingSourceMakesZeroEnergyUnavailable() {
        val presentation = presentDriveDetailEnergy(0.0, 0.0, null, 0L, 0.0)

        assertNull(presentation.energyKwh)
        assertNull(presentation.source)
        assertNull(presentation.coverageRatio)
    }

    @Test
    fun missingSourceMakesPresentEnergyUnavailable() {
        val presentation = presentDriveDetailEnergy(8.0, 160.0, null, 180L, 0.5)

        assertNull(presentation.energyKwh)
        assertNull(presentation.source)
    }

    @Test
    fun invalidEnergyIsUnavailable() {
        listOf(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY).forEach { energyKwh ->
            val presentation = presentDriveDetailEnergy(energyKwh, 160.0, "api", 0L, 0.0)

            assertNull(presentation.energyKwh)
            assertNull(presentation.source)
        }
    }

    @Test
    fun validNegativeRecoveryEnergyStaysAvailable() {
        val value = presentDriveDetailEnergy(-1.0, -100.0, "api", 0L, 0.0)
        assertEquals(-1.0, value.energyKwh!!, 0.0)
        assertEquals(DriveDetailEnergySource.API, value.source)
    }

    @Test
    fun sourcedZeroEnergyStaysAvailable() {
        val presentation = presentDriveDetailEnergy(0.0, 0.0, "api", 0L, 0.0)

        assertEquals(0.0, presentation.energyKwh ?: error("energy missing"), 0.0001)
        assertEquals(DriveDetailEnergySource.API, presentation.source)
    }

    @Test
    fun invalidCoverageDoesNotBecomeCompleteCoverage() {
        listOf(-0.1, 1.1, Double.NaN, Double.POSITIVE_INFINITY).forEach { coverageRatio ->
            val presentation = presentDriveDetailEnergy(8.0, 160.0, "power_samples", 180L, coverageRatio)

            assertNull(presentation.coverageRatio)
        }
    }

    @Test
    fun presentationIsDeterministic() {
        assertEquals(
            presentDriveDetailEnergy(8.0, 160.0, "power_samples", 180L, 0.45),
            presentDriveDetailEnergy(8.0, 160.0, "power_samples", 180L, 0.45)
        )
    }
    @Test fun lowCoverageRequiresValidatedSameWindowFillEvidence() {
        val start = "2026-12-08T12:06:02.960409Z"
        val end = "2026-12-08T12:15:45.699190Z"
        val metric = com.matelink.data.api.models.EnergyMetric(
            valueKwh = 0.52324, method = "pack_power_integral", measurementPoint = "battery_terminal",
            source = "telemetry_mqtt", sourceField = "PackVoltage*PackCurrent", quality = "estimated",
            reason = "calibrated_pack_power_estimate", startDate = start, endDate = end,
            observedStartAt = "2026-12-08T12:06:03.001002045Z", timeBasis = "collector_received_at",
            coverageKind = "time", coverageSeconds = 481.67863811400053, coverageRatio = 0.8265772826847447,
            gapFillMethod = "last_valid_sample", gapFillSeconds = 101.019549841,
            calibrationBasis = "same_vehicle_charge_counter_soc", calibrationSampleCount = 232,
            currentPolarity = "positive_current_charging")
        fun present(e: com.matelink.data.api.models.EnergyMetric?, value: Double = 0.52324,
            from: String? = start, to: String? = end) = presentDriveDetailEnergy(value, 172.68646,
            "power_samples", 481L, metric.coverageRatio, e, from, to)
        assertEquals(0.52324, present(metric).energyKwh!!, 1e-9)
        org.junit.Assert.assertTrue(present(metric).isEstimated)
        assertNull(present(null).energyKwh)
        assertNull(present(metric, value = 0.6).energyKwh)
        assertNull(present(metric, from = null).energyKwh)
        assertNull(present(metric, from = "2026-12-08T12:06:03Z").energyKwh)
        assertNull(present(metric, to = "2026-12-08T12:15:46Z").energyKwh)
        assertNull(present(metric.copy(gapFillMethod = "unknown")).energyKwh)
        assertNull(present(metric.copy(gapFillSeconds = 200.0)).energyKwh)
        assertNull(present(metric.copy(source = "teslamate_archive")).energyKwh)
    }
}
