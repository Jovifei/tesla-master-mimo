package com.matelink.notification

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.matelink.MainActivity
import com.matelink.R
import com.matelink.data.local.CompletedChargeEvent
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class CompletedChargeNotificationManager @Inject constructor(@ApplicationContext private val context: Context) {
    fun show(event: CompletedChargeEvent): Boolean = post(listOf(event))

    internal fun showBatch(events: List<CompletedChargeEvent>): Boolean {
        if (events.isEmpty()) return false
        val first = events.first()
        require(events.all { it.kind == "charge" && it.carId == first.carId &&
            it.remoteCarId == first.remoteCarId && it.scopeKey == first.scopeKey })
        return post(events)
    }

    private fun post(events: List<CompletedChargeEvent>): Boolean {
        val event = events.first()
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
        val manager = context.getSystemService(NotificationManager::class.java)
        val channel = "completed_charge_updates"
        manager.createNotificationChannel(NotificationChannel(channel, context.getString(R.string.completed_charge_title), NotificationManager.IMPORTANCE_DEFAULT))
        if (manager.getNotificationChannel(channel)?.importance == NotificationManager.IMPORTANCE_NONE) return false
        val id = if (events.size == 1) 0x50000000 or ((event.carId.toLong()*1000003 + event.chargeId) and 0x0fffffff).toInt()
            else events.map { it.copy(systemConsumed = false, appConsumed = false) }.sortedBy { it.chargeId }.hashCode()
        // Open the app; the scoped persistent event controls access to its detail.
        val intent = Intent(context, MainActivity::class.java).apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP }
        return runCatching {
            val notification = NotificationCompat.Builder(context, channel)
                .setSmallIcon(R.drawable.ic_notification).setContentTitle(context.getString(R.string.completed_charge_title))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setContentText(if (events.size == 1) context.getString(R.string.completed_charge_body)
                    else context.getString(R.string.completed_charges_batch_body, events.size))
                .setOnlyAlertOnce(true).setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(context,id,intent,PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)).build()
            if (events.size == 1) NotificationManagerCompat.from(context).notify(id, notification)
            else NotificationManagerCompat.from(context).notify("completed_charge_batch", id, notification)
            true
        }.getOrDefault(false)
    }
}
