package com.matelink.ui.screens.dashboard

import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import org.junit.Assert.*
import org.junit.Test

class VehicleObservationTimeTest {
    private fun format(raw: String, zone: String): String? {
        val timeZone = TimeZone.getTimeZone(zone)
        return formatVehicleObservationTime(raw,
            SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).apply { this.timeZone = timeZone },
            SimpleDateFormat("HH:mm", Locale.ROOT).apply { this.timeZone = timeZone })
    }
    @Test fun realReportedUtcReceiptCrossesToTodayInDeviceTime() {
        assertEquals("2026-11-28 01:47", format("2026-11-27T17:47:02Z", "Asia/Shanghai"))
    }
    @Test fun formatterHonorsTheRequestedDeviceZoneWithoutGlobalChanges() {
        assertEquals("2026-11-27 17:47", format("2026-11-27T17:47:02Z", "UTC"))
        assertEquals("2026-11-27 09:47", format("2026-11-27T17:47:02Z", "America/Los_Angeles"))
    }
    @Test fun invalidObservationDoesNotEscapeAsRawText() {
        assertNull(format("private-token-not-a-time", "Asia/Shanghai"))
    }
}
