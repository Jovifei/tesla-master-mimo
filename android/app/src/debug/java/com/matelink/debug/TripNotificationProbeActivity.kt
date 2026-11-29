package com.matelink.debug

import android.app.Notification
import android.app.NotificationManager
import android.os.Bundle
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import com.matelink.BuildConfig
import com.matelink.R
import com.matelink.data.local.CompletionJournalCodec
import com.matelink.data.local.CompletionReceipt
import com.matelink.data.local.entity.DriveSummary
import com.matelink.data.sync.deliverPendingDriveBatch
import com.matelink.notification.TripNotificationManager
import com.matelink.notification.tripNotificationId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant

private const val PROBE_PACKAGE = "com.matelink.test.mock.charge261126"
private const val PROBE_CAR_ID = -52861947
private const val SINGLE_DRIVE_ID = 24

/** Exercises Android delivery with an in-memory journal and synthetic data only. */
class TripNotificationProbeActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (packageName != PROBE_PACKAGE || !BuildConfig.JOURVOLT_MOCK_LOGIN) {
            finish()
            return
        }
        val output = TextView(this).apply {
            textSize = 18f
            setPadding(32, 72, 32, 32)
            text = "MateLink 合成通知验收进行中"
        }
        setContentView(output)
        lifecycleScope.launch {
            output.text = try {
                verifyDelivery()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: IllegalStateException) {
                "FAIL\n${failure.message}"
            }
        }
    }

    private suspend fun verifyDelivery(): String {
        val system = getSystemService(NotificationManager::class.java)
        val notifier = TripNotificationManager(this)
        val batchId = tripNotificationId(PROBE_CAR_ID, 0)
        val singleId = tripNotificationId(PROBE_CAR_ID, SINGLE_DRIVE_ID)
        val ownedIds = setOf(batchId, singleId)
        fun activeProbeCards() = system.activeNotifications.filter { it.id in ownedIds }
        check(activeProbeCards().isEmpty()) { "合成通知 ID 已占用" }

        val scope = "device-notification-probe"
        val start = "2026-10-07T01:00:00Z"
        val end = "2026-10-07T01:05:00Z"
        val now = Instant.parse("2026-10-07T01:10:00Z").toEpochMilli()
        val baseline = Instant.parse("2026-10-07T00:00:00Z").toEpochMilli()
        val codec = CompletionJournalCodec
        var journal = codec.record(null, PROBE_CAR_ID, 1, "drive", scope, emptyList(), baseline)
        fun record(ids: IntRange) {
            journal = codec.record(journal, PROBE_CAR_ID, 1, "drive", scope,
                ids.map { CompletionReceipt(it, start, end, "telemetry_mqtt") }, now)
        }
        fun summary(id: Int) = DriveSummary(
            driveId = id, carId = PROBE_CAR_ID, startDate = start, endDate = end, durationMin = 5,
            startAddress = "Fixture A", endAddress = "Fixture B", distance = 1.0,
            speedMax = 30, speedAvg = 12, powerMax = 0, powerMin = 0,
            startBatteryLevel = 80, endBatteryLevel = 79, outsideTempAvg = null,
            insideTempAvg = null, energyConsumed = null, efficiency = null
        )
        fun pendingCount() = codec.decode(journal, now).events.count { !it.systemConsumed }
        val postedSizes = mutableListOf<Int>()
        suspend fun deliver() {
            deliverPendingDriveBatch(codec.decode(journal, now).events, { true },
                { summary(it.chargeId) },
                { batch ->
                    notifier.showCompletedDrives(PROBE_CAR_ID, batch.map { it.second }).also { posted ->
                        if (posted) postedSizes.add(batch.size)
                    }
                },
                { delivered -> journal = codec.consumeBatch(journal, delivered, true, now) }
            )
        }
        suspend fun awaitCards(expectedIds: Set<Int>) {
            repeat(30) {
                if (activeProbeCards().map { it.id }.toSet() == expectedIds) return
                delay(100)
            }
            error("Android 活动通知数量或 ID 不符")
        }

        try {
            record(1..23)
            check(pendingCount() == 23) { "合成批次准备失败" }
            deliver()
            check(postedSizes == listOf(23) && pendingCount() == 0) { "批次发送或确认失败，检查测试包通知设置" }
            awaitCards(setOf(batchId))
            val batch = activeProbeCards().single()
            val batchText = batch.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()
            check(batchText == getString(R.string.completed_drives_batch_body, 23)) { "Android 批次通知文案不符" }

            repeat(2) { deliver() }
            check(postedSizes == listOf(23) && activeProbeCards().single().postTime == batch.postTime) {
                "重放已确认批次后重复发送"
            }

            record(SINGLE_DRIVE_ID..SINGLE_DRIVE_ID)
            deliver()
            awaitCards(ownedIds)
            val single = activeProbeCards().single { it.id == singleId }
            val singleText = single.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()
            check(singleText == getString(R.string.completed_drive_body) && postedSizes == listOf(23, 1) && pendingCount() == 0) {
                "新增单条通知发送或文案不符"
            }
            return "PASS\n合成历史行程 23 条 → Android 系统通知 1 条\n重复投递 2 次 → 新增 0 条\n新增行程 1 条 → 单条系统通知 1 条"
        } finally {
            ownedIds.forEach(system::cancel)
        }
    }
}
