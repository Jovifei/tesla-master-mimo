package com.matelink.domain.analytics

import com.matelink.data.api.models.*
import org.junit.Assert.*
import org.junit.Test

class PackGapFillContractTest {
    private val start = "2026-12-08T12:06:02.960409Z"
    private val end = "2026-12-08T12:15:45.699190Z"
    private fun metric() = EnergyMetric(
        valueKwh = 0.523240, method = "pack_power_integral", measurementPoint = "battery_terminal",
        source = "telemetry_mqtt", sourceField = "PackVoltage*PackCurrent", quality = "estimated",
        reason = "calibrated_pack_power_estimate", startDate = start, endDate = end,
        observedStartAt = "2026-12-08T12:06:03.001002045Z", timeBasis = "collector_received_at",
        coverageKind = "time", coverageSeconds = 481.67863811400053, coverageRatio = 0.8265772826847447,
        calibrationBasis = "same_vehicle_charge_counter_soc", calibrationSampleCount = 232,
        currentPolarity = "positive_current_charging"
    )

    @Test fun realSameTripGapFillEstimateSurvivesListDetailAndCache() {
        val raw = """{"value_kwh":0.52324,"method":"pack_power_integral","measurement_point":"battery_terminal","source":"telemetry_mqtt","source_field":"PackVoltage*PackCurrent","quality":"estimated","reason":"calibrated_pack_power_estimate","start_date":"$start","end_date":"$end","observed_start_at":"2026-12-08T12:06:03.001002045Z","time_basis":"collector_received_at","coverage_kind":"time","coverage_seconds":481.67863811400053,"coverage_ratio":0.8265772826847447,"calibration_basis":"same_vehicle_charge_counter_soc","calibration_sample_count":232,"current_polarity":"positive_current_charging","gap_fill_method":"last_valid_sample","gap_fill_seconds":101.019549841}"""
        val moshi = com.squareup.moshi.Moshi.Builder().add(com.squareup.moshi.kotlin.reflect.KotlinJsonAdapterFactory()).build()
        val evidence = moshi.adapter(EnergyMetric::class.java).fromJson(raw)!!
        val input = DriveData(7, startDate = start, endDate = end, source = "telemetry_mqtt",
            odometerDetails = DriveOdometerDetails(distance = 3.0300001439172775),
            energyContract = EnergyContract(netEnergy = evidence))
        val cached = HistorySummaryEvidenceCodec.decodeDrive(HistorySummaryEvidenceCodec.encode(input))!!
        assertEquals(0.523240, cached.netEnergyKwh!!, 1e-9)
        assertEquals(17.268646, cached.efficiencyWhKm!! / 10, 1e-5)
        val detail = cached.asCachedDetail().resolveDriveEnergy()
        assertEquals(0.523240, detail.estimate.energyKwh!!, 1e-9)
        assertEquals("estimated", detail.evidence.quality)
    }

    @Test fun lowMeasuredCoverageWithoutExplicitFillRemainsUnknown() {
        assertNull(metric().valueForWindow(start, end))
    }

    @Test fun invalidFillCannotQualifyEnergy() {
        val valid = metric().copy(gapFillMethod = "last_valid_sample", gapFillSeconds = 101.019549841)
        listOf(
            valid.copy(gapFillMethod = null), valid.copy(gapFillMethod = "other_trip"),
            valid.copy(gapFillSeconds = null), valid.copy(gapFillSeconds = 0.0),
            valid.copy(gapFillSeconds = -1.0), valid.copy(gapFillSeconds = Double.NaN),
            valid.copy(gapFillSeconds = Double.POSITIVE_INFINITY), valid.copy(gapFillSeconds = 200.0),
            valid.copy(observedStartAt = null), valid.copy(observedStartAt = "2026-12-08T12:06:00Z"),
            valid.copy(observedStartAt = end), valid.copy(observedStartAt = "2026-12-08T12:08:00Z"),
            valid.copy(coverageRatio = 0.9), valid.copy(coverageSeconds = 0.0),
            valid.copy(source = "teslamate_archive"), valid.copy(calibrationSampleCount = 0),
            valid.copy(currentPolarity = null), valid.copy(quality = "reported"),
            valid.copy(startDate = "2026-12-08T12:06:00Z")
        ).forEach { assertNull(it.toString(), it.valueForWindow(start, end)) }
    }

    @Test fun morningRealTripAndSignedEstimatesKeepActualCoverage() {
        val morningStart = "2026-12-08T00:21:56.438053Z"
        val morningEnd = "2026-12-08T00:38:27.442233Z"
        val morning = metric().copy(startDate = morningStart, endDate = morningEnd,
            valueKwh = 0.899263, observedStartAt = "2026-12-08T00:22:03.457984348Z",
            coverageSeconds = 770.9697607070001, coverageRatio = 0.7779682228050744,
            gapFillMethod = "last_valid_sample", gapFillSeconds = 213.01448794500004)
        assertEquals(0.899263, morning.valueForWindow(morningStart, morningEnd)!!, 1e-9)
        assertEquals(0.7779682228050744, morning.coverageRatio!!, 0.0)
        listOf(0.0, -0.5).forEach { value ->
            assertEquals(value, morning.copy(valueKwh = value).valueForWindow(morningStart, morningEnd)!!, 0.0)
        }
    }

    @Test fun consistentButUncoveredStartStillRequiresMinimumWindowCoverage() {
        val incomplete = metric().copy(observedStartAt = "2026-12-08T12:08:00Z",
            coverageSeconds = 200.0, coverageRatio = 200.0 / 582.738781,
            gapFillMethod = "last_valid_sample", gapFillSeconds = 265.699190)
        assertNull(incomplete.valueForWindow(start, end))
        val legacy = metric().copy(coverageRatio = 0.9, coverageSeconds = 582.738781 * 0.9)
        assertEquals(0.523240, legacy.valueForWindow(start, end)!!, 1e-9)
    }
}
