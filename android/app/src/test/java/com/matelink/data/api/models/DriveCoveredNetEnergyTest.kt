package com.matelink.data.api.models

import com.squareup.moshi.Moshi
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class DriveCoveredNetEnergyTest {
    private val moshi = Moshi.Builder().build()
    private val start = "2026-10-14T00:00:00Z"
    private val end = "2026-10-14T00:01:00Z"

    private fun receipt(
        source: String = "telemetry_mqtt",
        method: String = "pack_power_integral",
        point: String = "battery_terminal",
        value: String = "-0.125",
        unit: String = "kWh",
        metricSource: String = source,
        from: String = start,
        to: String = end,
        seconds: String = "30.0",
        ratio: String = "0.5",
        extra: String = ""
    ): String = """{
        "drive_id":64,"start_date":"$start","end_date":"$end","source":"$source",
        "source_id":"record-64","odometer_details":{"odometer_distance":2.0},
        "covered_net_energy":{"value_kwh":$value,"unit":"$unit","source":"$metricSource",
        "method":"$method","measurement_point":"$point","start_date":"$from","end_date":"$to",
        "coverage_seconds":$seconds,"coverage_ratio":$ratio}$extra
    }""".trimIndent()

    private fun list(json: String): DriveData =
        requireNotNull(moshi.adapter(DriveData::class.java).fromJson(json)).copy(lengthUnit = "km")

    private fun detail(json: String): DriveDetail =
        requireNotNull(moshi.adapter(DriveDetail::class.java).fromJson(json)).copy(lengthUnit = "km")

    private fun assertRejected(json: String) {
        assertNull(list(json).verifiedCoveredNetEnergy())
        assertNull(detail(json).verifiedCoveredNetEnergy())
    }

    @Test fun parsesSignedAndZeroCoveredEnergyWithoutPromotingItToWholeTrip() {
        for (value in listOf("-0.125", "0.0", "0.25")) {
            val json = receipt(value = value,
                from = "2026-10-14T08:00:00+08:00", to = "2026-10-14T08:01:00+08:00")
            val data = list(json)
            val detail = detail(json)
            assertEquals(value.toDouble(), data.verifiedCoveredNetEnergy()!!.valueKwh!!, 0.0)
            assertEquals(value.toDouble(), detail.verifiedCoveredNetEnergy()!!.valueKwh!!, 0.0)
            assertEquals(30.0, data.coveredNetEnergy!!.coverageSeconds!!, 0.0)
            assertNull(data.netEnergyKwh)
            assertNull(data.efficiencyWhKm)
            assertNull(detail.netEnergyKwh)
        }
        val archive = receipt(source = "teslamate_archive", method = "drive_power_integral", point = "drive_power")
        assertNotNull(list(archive).verifiedCoveredNetEnergy())
        assertNotNull(detail(archive).verifiedCoveredNetEnergy())
    }

    @Test fun rejectsDifferentSourceWindowMethodOrUnit() {
        listOf(
            receipt(metricSource = "teslamate_archive"),
            receipt(from = "2026-10-14T00:00:01Z"),
            receipt(to = "2026-10-14T00:01:01Z"),
            receipt(from = "invalid"),
            receipt(method = "drive_power_integral", point = "drive_power"),
            receipt(point = "drive_power"),
            receipt(unit = "Wh"),
            receipt(extra = ",\"source_record_id\":\"different-record\"")
        ).forEach(::assertRejected)
    }

    @Test fun requiresPositiveConsistentCoverageBelowWholeTripThreshold() {
        val justBelow = receipt(seconds = "50.94", ratio = "0.849")
        assertNotNull(list(justBelow).verifiedCoveredNetEnergy())
        assertNotNull(detail(justBelow).verifiedCoveredNetEnergy())
        listOf(
            receipt(seconds = "51.0", ratio = "0.85"),
            receipt(seconds = "60.0", ratio = "1.0"),
            receipt(seconds = "0.0", ratio = "0.0"),
            receipt(seconds = "-1.0", ratio = "-0.0166667"),
            receipt(seconds = "30.0", ratio = "0.4"),
            receipt(value = "null"), receipt(seconds = "null"), receipt(ratio = "null")
        ).forEach(::assertRejected)
        val data = list(receipt())
        val detail = detail(receipt())
        assertNull(data.copy(coveredNetEnergy = data.coveredNetEnergy!!.copy(valueKwh = Double.NaN)).verifiedCoveredNetEnergy())
        assertNull(detail.copy(coveredNetEnergy = detail.coveredNetEnergy!!.copy(valueKwh = Double.POSITIVE_INFINITY)).verifiedCoveredNetEnergy())
    }

    @Test fun wholeTripAndExplicitRevocationTakePrecedenceOverCoveredSubset() {
        val qualified = ",\"energy_contract\":{\"version\":1,\"net_energy\":{" +
            "\"value_kwh\":1.0,\"unit\":\"kWh\",\"source\":\"telemetry_mqtt\"," +
            "\"method\":\"api_reported_net\",\"measurement_point\":\"reported_net\"," +
            "\"quality\":\"reported\",\"start_date\":\"$start\",\"end_date\":\"$end\"}}"
        assertRejected(receipt(extra = qualified))
        val revoked = ",\"energy_contract\":{\"version\":1,\"net_energy\":{" +
            "\"unit\":\"kWh\",\"source\":\"telemetry_mqtt\",\"quality\":\"unknown\"," +
            "\"reason\":\"explicitly_revoked\"}}"
        assertRejected(receipt(extra = revoked))
        val neutral = revoked.replace("explicitly_revoked", "no_verified_driving_net_energy")
        assertNotNull(list(receipt(extra = neutral)).verifiedCoveredNetEnergy())
        assertNotNull(detail(receipt(extra = neutral)).verifiedCoveredNetEnergy())
    }
}
