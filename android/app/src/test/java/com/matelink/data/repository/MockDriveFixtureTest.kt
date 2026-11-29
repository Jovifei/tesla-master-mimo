package com.matelink.data.repository

import com.matelink.BuildConfig
import com.matelink.data.api.models.DriveDetailData
import com.matelink.data.api.models.DrivesData
import com.matelink.data.api.models.receivedDrive
import com.matelink.data.api.models.receivedDrives
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

class MockDriveFixtureTest {
    @Test fun listRefreshAndDetailKeepTheSameQualifiedRecord() {
        val anchor = Instant.parse("2026-11-27T00:06:20Z")
        val units = MockDataProvider.getUnits()
        val original = DrivesData(MockDataProvider.getDrives(anchor), units = units).receivedDrives()
        assertEquals(original, DrivesData(MockDataProvider.getDrives(anchor), units = units).receivedDrives())
        assertEquals(anchor.minusSeconds(120 * 60L).toString(), original[0].startDate)
        assertNotEquals(original[0].startDate, original[1].startDate)
        for (drive in original) {
            val detail = requireNotNull(DriveDetailData(
                drive = MockDataProvider.getDriveDetail(drive.driveId, anchor), units = units
            ).receivedDrive())
            assertEquals(drive.startDate, detail.startDate)
            assertEquals(drive.endDate, detail.endDate)
            assertEquals(drive.startAddress, detail.startAddress)
            assertEquals(drive.endAddress, detail.endAddress)
            assertEquals(drive.distance, detail.distance)
            if (BuildConfig.JOURVOLT_MOCK_LOGIN) {
                assertNotNull(drive.efficiencyWhKm)
            } else {
                // Release never qualifies mock energy with an empty fixture source.
                assertNull(drive.efficiencyWhKm)
            }
            assertEquals(drive.netEnergyKwh, detail.netEnergyKwh)
        }
        assertNull(MockDataProvider.getDriveDetail(Int.MAX_VALUE, anchor))
    }
}
