package com.matelink.ui.screens.updates

import android.app.Application
import android.content.Context
import com.matelink.data.api.models.CarData
import com.matelink.data.api.models.CarStatus
import com.matelink.data.api.models.CarVersions
import com.matelink.data.local.HistoryConnectionSource
import com.matelink.data.local.HistoryReadScope
import com.matelink.data.local.VehicleContext
import com.matelink.data.local.VehicleContextStore
import com.matelink.data.local.VehicleStatusStore
import com.squareup.moshi.Moshi
import java.time.Instant
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, application = Application::class, sdk = [28])
class SoftwareObservationScopeTest {
    private val app: Application get() = RuntimeEnvironment.getApplication()
    private val scope = HistoryReadScope(HistoryConnectionSource.CLOUD, "cloud", "fixture-account", "https://fixture.invalid")
    private val contexts get() = VehicleContextStore(app)
    private val store get() = VehicleStatusStore(app, Moshi.Builder().build())

    @Before fun clear() {
        app.getSharedPreferences("vehicle_cached_status", Context.MODE_PRIVATE).edit().clear().commit()
        app.getSharedPreferences("vehicle_history_identity", Context.MODE_PRIVATE).edit().clear().commit()
    }

    private fun vehicle(uid: String = "fixture-uid") = contexts.resolveVerifiedHistoryCar(
        CarData(7, vehicleUid = uid), scope.accountNamespace, scope.source, scope.serverIdentity, scope.effectiveApiOrigin)

    private fun digest(vehicle: VehicleContext) = contexts.findVerifiedOriginCloudIdentityDigest(
        scope.accountNamespace!!, scope.effectiveApiOrigin, vehicle.remoteApiCarId, vehicle.localHistoryCarId)!!

    private fun opaque(vehicle: VehicleContext) = vehicle.copy(stableIdentity = contexts.originCloudRemoteOpaqueIdentity(
        scope.accountNamespace!!, scope.effectiveApiOrigin, vehicle.remoteApiCarId))

    @Test fun knownFirmwareSurvivesMissingUpdateFlagAndKeepsOriginalObservationTime() {
        val vehicle = vehicle()
        store.saveStatus(scope, vehicle, CarStatus(carVersions = CarVersions(version = "2026.44.2 abc123")),
            "2026-10-21T14:30:00Z")
        val observation = readCachedSoftwareObservation(scope, opaque(vehicle), digest(vehicle), store)!!
        assertEquals("2026.44.2", observation.version)
        assertNull(observation.updateAvailable)
        assertEquals(Instant.parse("2026-10-21T14:30:00Z"), observation.observedAt)
    }

    @Test fun knownNegativeUpdateFlagSurvivesUnknownFirmwareAndUnknownTime() {
        val vehicle = vehicle()
        store.saveStatus(scope, vehicle, CarStatus(carVersions = CarVersions(updateAvailable = false)))
        val observation = readCachedSoftwareObservation(scope, opaque(vehicle), digest(vehicle), store)!!
        assertNull(observation.version)
        assertFalse(observation.updateAvailable!!)
        assertNull(observation.observedAt)
    }

    @Test fun availableUpdateFlagDoesNotInventAFirmwareVersion() {
        val vehicle = vehicle()
        store.saveStatus(scope, vehicle, CarStatus(carVersions = CarVersions(updateAvailable = true)))
        val observation = readCachedSoftwareObservation(scope, opaque(vehicle), digest(vehicle), store)!!
        assertNull(observation.version)
        assertEquals(true, observation.updateAvailable)
    }

    @Test fun cloudReceiptRequiresVerifiedDigestAndCannotCrossAccountOriginVehicleOrSource() {
        val vehicle = vehicle()
        store.saveStatus(scope, vehicle, CarStatus(carVersions = CarVersions(version = "2026.44.2")))
        val opaque = opaque(vehicle)
        val digest = digest(vehicle)
        assertNull(readCachedSoftwareObservation(scope, opaque, null, store))
        assertNull(readCachedSoftwareObservation(scope, opaque, "0".repeat(64), store))
        assertNull(readCachedSoftwareObservation(scope.copy(accountNamespace = "other-account"), opaque, digest, store))
        assertNull(readCachedSoftwareObservation(scope.copy(effectiveApiOrigin = "https://other.invalid"), opaque, digest, store))
        assertNull(readCachedSoftwareObservation(scope, opaque.copy(localHistoryCarId = vehicle.localHistoryCarId - 1), digest, store))
        assertNull(readCachedSoftwareObservation(scope.copy(source = HistoryConnectionSource.SELF_HOSTED), opaque, digest, store))
        val rebound = vehicle("other-fixture-uid")
        assertNull(readCachedSoftwareObservation(scope, opaque(rebound), digest(rebound), store))
    }

    @Test fun receiptWithNoSoftwareFieldsDoesNotInventValues() {
        val vehicle = vehicle()
        store.saveStatus(scope, vehicle, CarStatus())
        val observation = readCachedSoftwareObservation(scope, opaque(vehicle), digest(vehicle), store)!!
        assertNull(observation.version)
        assertNull(observation.updateAvailable)
        assertNull(observation.observedAt)
    }
}
