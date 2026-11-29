package com.matelink.data.sync

import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import com.matelink.data.api.models.CarData
import com.matelink.data.local.CompletedChargeEvent
import com.matelink.data.local.CompletedChargeEventStore
import com.matelink.data.local.completionScopeKey
import com.matelink.notification.CompletedChargeNotificationManager
import com.matelink.data.api.TeslamateApi
import com.matelink.di.TeslamateApiFactory
import com.squareup.moshi.Moshi
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.Retrofit
import retrofit2.converter.moshi.MoshiConverterFactory
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.time.Instant
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Before
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, application = Application::class, sdk = [28])
class CompletionChargeNotificationRuntimeTest {
    @get:Rule val temp = TemporaryFolder()
    private var previousSecurity: SecurityManager? = null
    private val blockedConnects = AtomicInteger()

    @Before fun blockAllNetwork() {
        previousSecurity = System.getSecurityManager()
        System.setSecurityManager(object : SecurityManager() {
            override fun checkPermission(permission: java.security.Permission?) { previousSecurity?.checkPermission(permission) }
            override fun checkConnect(host: String?, port: Int) { blockedConnects.incrementAndGet(); throw SecurityException("offline test") }
            override fun checkConnect(host: String?, port: Int, context: Any?) { blockedConnects.incrementAndGet(); throw SecurityException("offline test") }
        })
    }

    @After fun restoreNetworkGuard() { System.setSecurityManager(previousSecurity) }

    @Test fun socketGuardBlocksConnectBeforeAnyFixtureSync() {
        try {
            val loopback = InetSocketAddress(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)), 9)
            Socket().use { it.connect(loopback, 100) }
            fail("offline test must reject every socket connection")
        } catch (_: SecurityException) { }
        assertTrue(blockedConnects.get() > 0)
    }

    @Test fun everyChangedScopeAndRequestOptionResolvesToOfflineFixture() = runBlocking(Dispatchers.IO) {
        socketGuardBlocksConnectBeforeAnyFixtureSync()
        blockedConnects.set(0)
        val fixture = HistoryResourceFixture(File(temp.root, "offline-fence.db"))
        try {
            fixture.initialize(cloud = true)
            val fake = java.lang.reflect.Proxy.newProxyInstance(TeslamateApi::class.java.classLoader,
                arrayOf(TeslamateApi::class.java)) { _, _, _ -> error("fixture API should not be called") } as TeslamateApi
            val cacheField = TeslamateApiFactory::class.java.getDeclaredField("apiCache").apply { isAccessible = true }
            cacheField.set(fixture.apiFactory, object : HashMap<Any, TeslamateApi>() {
                override fun get(key: Any): TeslamateApi = fake
            })
            assertSame(fake, fixture.apiFactory.create("https://synthetic.example"))
            fixture.sessions.save("new-synthetic-access", "new-synthetic-refresh", 3600, "changed-account")
            assertSame(fake, fixture.apiFactory.create("https://synthetic.example", requiredCloudMode = true, noRetry = true))
            fixture.modes.set(com.matelink.data.local.ConnectionMode.SELF_HOSTED)
            assertSame(fake, fixture.apiFactory.create("https://synthetic.example", requiredCloudMode = false))
            assertEquals(0, blockedConnects.get())
        } finally { fixture.close() }
    }

    @Test fun deniedChargeBatchIsRetainedThenRealSyncPostsOneAndAcknowledgesBoth() = runBlocking(Dispatchers.IO) {
        socketGuardBlocksConnectBeforeAnyFixtureSync()
        blockedConnects.set(0)
        val fixture = HistoryResourceFixture(File(temp.root, "charge-sync.db"))
        val manager = RuntimeEnvironment.getApplication().getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val shadow = shadowOf(manager)
        manager.cancelAll()
        shadow.setNotificationsEnabled(true)
        try {
            fixture.initialize(cloud = true)
            val rejectedHosts = AtomicInteger()
            val fakeRequests = AtomicInteger()
            val charges = AtomicReference("""{"data":{"charges":[]}}""")
            val client = OkHttpClient.Builder().addInterceptor { chain ->
                val request = chain.request()
                if (request.url.host != "synthetic.example") {
                    rejectedHosts.incrementAndGet()
                    throw IOException("non-fixture host rejected")
                }
                fakeRequests.incrementAndGet()
                val path = request.url.encodedPath
                val code = if (path.endsWith("/history-context")) 404 else 200
                val body = when {
                    path.endsWith("/charges") -> charges.get()
                    path.endsWith("/drives") -> """{"data":{"drives":[]}}"""
                    else -> """{"data":{"cars":[{"car_id":1,"vehicle_uid":"synthetic-vehicle-1"}]}}"""
                }
                Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(code).message("Synthetic")
                    .body(body.toResponseBody("application/json".toMediaType())).build()
            }.build()
            val offlineApi = Retrofit.Builder().baseUrl("https://synthetic.example/").client(client)
                .addConverterFactory(MoshiConverterFactory.create(Moshi.Builder().build())).build()
                .create(TeslamateApi::class.java)
            val cacheField = TeslamateApiFactory::class.java.getDeclaredField("apiCache").apply { isAccessible = true }
            cacheField.set(fixture.apiFactory, object : HashMap<Any, TeslamateApi>() {
                override fun get(key: Any): TeslamateApi = offlineApi
            })
            fixture.sessions.save("fixture-access", "fixture-refresh", 3600, "batch-${temp.root.name}")
            assertSame(offlineApi, fixture.apiFactory.create("https://synthetic.example"))
            assertSame(offlineApi, fixture.apiFactory.create("https://synthetic.example", requiredCloudMode = true, noRetry = true))
            val scope = fixture.vehicleContexts.captureReadScope()
            fixture.vehicleContexts.resolveVerifiedHistoryCar(CarData(1, vehicleUid = "synthetic-vehicle-1"), scope)
            val localId = fixture.localId(1)
            val key = completionScopeKey(scope, localId, 1)
            val store = CompletedChargeEventStore(fixture.context)
            fixture.repo.syncCar(1, summariesOnly = true)
            assertTrue(store.events(localId, key).first().isEmpty())
            delay(100)
            val end = Instant.now()
            val start = end.minusSeconds(60)
            charges.set("""
                {"data":{"charges":[
                {"charge_id":401,"start_date":"$start","end_date":"$end","source":"telemetry_mqtt","quality_state":"incomplete","quality_reason":"partial_or_missing_charge_counter"},
                {"charge_id":402,"start_date":"$start","end_date":"$end","source":"telemetry_mqtt","quality_state":"incomplete","quality_reason":"partial_or_missing_charge_counter"}]}}
            """)
            shadow.setNotificationsEnabled(false)
            fixture.repo.syncCar(1, summariesOnly = true)
            assertEquals(0, shadow.allNotifications.size)
            assertEquals(2, store.events(localId, key).first().count { !it.systemConsumed })
            shadow.setNotificationsEnabled(true)
            fixture.repo.syncCar(1, summariesOnly = true)
            assertEquals(1, shadow.allNotifications.size)
            assertTrue(shadow.allNotifications.single().extras.getCharSequence(Notification.EXTRA_TEXT).toString().contains("2"))
            assertEquals(2, store.events(localId, key).first().count { it.systemConsumed })
            val original = shadow.allNotifications.single()
            fixture.repo.syncCar(1, summariesOnly = true)
            assertEquals(1, shadow.allNotifications.size)
            assertSame(original, shadow.allNotifications.single())
            fixture.sessions.save("different-access", "different-refresh", 3600, "different-account")
            assertSame(offlineApi, fixture.apiFactory.create("https://synthetic.example", requiredCloudMode = true, noRetry = true))
            assertTrue(fakeRequests.get() > 0)
            assertEquals(0, rejectedHosts.get())
            assertEquals(0, blockedConnects.get())
        } finally {
            fixture.close()
            manager.cancelAll()
            shadow.setNotificationsEnabled(true)
        }
    }

    @Test fun singletonKeepsItsOriginalIdAndBatchUsesStableSeparateIdentity() {
        val context = RuntimeEnvironment.getApplication()
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val shadow = shadowOf(manager)
        manager.cancelAll()
        shadow.setNotificationsEnabled(true)
        val notifier = CompletedChargeNotificationManager(context)
        val one = CompletedChargeEvent(8, 1, 7, "2026-01-01T00:01:00Z", kind = "charge",
            source = "telemetry_mqtt", startDate = "2026-01-01T00:00:00Z", scopeKey = "synthetic")
        val two = one.copy(chargeId = 8)
        val three = one.copy(chargeId = 9)
        assertTrue(notifier.showBatch(listOf(one)))
        val id = 0x50000000 or ((one.carId.toLong() * 1000003 + one.chargeId) and 0x0fffffff).toInt()
        assertNotNull(shadow.getNotification(id))
        assertTrue(notifier.showBatch(listOf(one, two)))
        assertTrue(notifier.showBatch(listOf(two, one)))
        assertEquals(2, shadow.allNotifications.size)
        assertTrue(notifier.showBatch(listOf(one, three)))
        assertEquals(3, shadow.allNotifications.size)
        manager.cancelAll()
    }
}
