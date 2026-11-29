package com.matelink.ui.screens.drives

import com.matelink.data.api.models.DriveData
import com.matelink.ui.components.HistoryDateGroup
import java.time.LocalDate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DrivesSelectedDayTest {
    private val older = LocalDate.of(2026, 10, 31)
    private val newer = LocalDate.of(2026, 11, 1)
    private val newest = LocalDate.of(2026, 11, 2)
    private val drive = DriveHistoryItem.Drive(DriveData(driveId = 1))
    private val parked = DriveHistoryItem.Parked(
        olderDrive = DriveData(driveId = 1), newerDrive = DriveData(driveId = 2),
        startDate = "2026-11-01T00:00:00Z", endDate = "2026-11-02T00:00:00Z",
        durationMin = 60, location = null
    )
    private val groups: List<HistoryDateGroup<DriveHistoryItem>> = listOf(
        HistoryDateGroup(newest, newest.toString(), listOf(parked)),
        HistoryDateGroup(older, older.toString(), listOf(drive)),
        HistoryDateGroup(newer, newer.toString(), listOf(drive))
    )

    @Test fun defaultsToLatestDriveEvenWhenNewerDayOnlyHasParking() {
        assertEquals(newer.toString(), selectedDriveHistoryDay(groups, null))
    }

    @Test fun selectedEmptyDayStaysSelectedAndMissingChoiceFallsBack() {
        val empty = LocalDate.of(2026, 10, 30)
        val withEmpty = groups + HistoryDateGroup<DriveHistoryItem>(empty, empty.toString(), emptyList())
        assertEquals(empty.toString(), selectedDriveHistoryDay(withEmpty, empty.toString()))
        assertEquals(newer.toString(), selectedDriveHistoryDay(groups, "2025-01-01"))
    }

    @Test fun undatedDriveIsReachableAndEmptyHistoryHasNoSelection() {
        val undated = HistoryDateGroup<DriveHistoryItem>(null, "unknown_0", listOf(drive))
        assertEquals("unknown_0", selectedDriveHistoryDay(listOf(undated), null))
        assertNull(selectedDriveHistoryDay(emptyList(), null))
    }

    @Test fun dailyChartsKeepMissingDatesSeparateFromRealZero() {
        val missing = DriveChartData("missing", 1, null, null, null, 11)
        val zero = DriveChartData("zero", 1, 0.0, 0, 0, 12)
        for (type in listOf(DrivesChartType.TIME, DrivesChartType.DISTANCE, DrivesChartType.TOP_SPEED)) {
            val daily = drivesChartRows(listOf(missing, zero), type, null, "次", "分钟", "不可用", true)
            assertEquals(listOf(11L, 12L), daily.map { it.first.sortKey })
            assertFalse(daily[0].second.hasValue)
            assertEquals("不可用", daily[0].second.displayValue)
            assertTrue(daily[1].second.hasValue)
            assertEquals(0.0, daily[1].second.value, 0.0)
            val aggregate = drivesChartRows(listOf(missing, zero), type, null, "次", "分钟", "不可用", false)
            assertEquals(listOf(12L), aggregate.map { it.first.sortKey })
        }
        val noDrives = missing.copy(count = 0)
        val count = drivesChartRows(listOf(noDrives), DrivesChartType.COUNT, null, "次", "分钟", "不可用", true)
        assertTrue(count.single().second.hasValue)
        assertEquals(0.0, count.single().second.value, 0.0)
    }
}
