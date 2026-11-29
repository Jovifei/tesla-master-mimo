package com.matelink.ui.screens.map

import android.os.Bundle
import android.util.Log
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.amap.api.maps.AMap
import com.amap.api.maps.CameraUpdateFactory
import com.amap.api.maps.MapView
import com.amap.api.maps.MapsInitializer
import com.amap.api.maps.model.LatLng
import com.amap.api.maps.model.LatLngBounds
import com.amap.api.maps.model.MarkerOptions
import com.amap.api.maps.model.PolylineOptions
import com.matelink.data.repository.AmapCoordinateTransformer
import com.matelink.data.repository.CoordinateSystem

data class AmapMapMarker(
    val latitude: Double,
    val longitude: Double,
    val title: String = ""
)

private data class AmapMapContent(
    val center: Pair<Double, Double>?,
    val markers: List<AmapMapMarker>,
    val polylinePoints: List<Pair<Double, Double>>,
    val polylineSegments: List<List<Pair<Double, Double>>>,
    val polylineColor: Int,
    val segmentColors: List<Int>,
    val zoom: Float,
    val polylineDotted: Boolean = false
)

private class AmapMapHandle {
    var view: MapView? = null
    var map: AMap? = null
    var loaded: Boolean = false
    var content: AmapMapContent? = null
    var renderedContent: AmapMapContent? = null
}

@Composable
fun AmapMapView(
    apiKey: String,
    latitude: Double?,
    longitude: Double?,
    markerTitle: String,
    onLoading: () -> Unit,
    onLoaded: () -> Unit,
    onFailure: () -> Unit
) {
    val coordinate = AmapCoordinateTransformer.normalize(latitude, longitude)
    AmapNativeMapView(
        apiKey = apiKey,
        center = coordinate?.let { it.latitude to it.longitude },
        markers = coordinate?.let { listOf(AmapMapMarker(it.latitude, it.longitude, markerTitle)) }.orEmpty(),
        sourceCoordinateSystem = CoordinateSystem.GCJ02,
        zoom = 14f,
        onLoading = onLoading,
        onLoaded = onLoaded,
        onFailure = onFailure
    )
}

/** Lifecycle-safe native AMap renderer shared by point, route, and multi-marker pages. */
@Composable
fun AmapNativeMapView(
    apiKey: String,
    modifier: Modifier = Modifier,
    center: Pair<Double, Double>? = null,
    markers: List<AmapMapMarker> = emptyList(),
    polylinePoints: List<Pair<Double, Double>> = emptyList(),
    polylineColor: Color = Color(0xFF0891B2),
    zoom: Float = 15f,
    sourceCoordinateSystem: CoordinateSystem = CoordinateSystem.WGS84,
    onLoading: () -> Unit = {},
    onLoaded: () -> Unit = {},
    onFailure: () -> Unit = {},
    polylineSegments: List<List<Pair<Double, Double>>>? = null,
    polylineDotted: Boolean = false,
    segmentColors: List<Color> = emptyList()
) {
    val context = LocalContext.current
    val savedState = rememberSaveable { Bundle() }
    val lifecycleOwner = LocalLifecycleOwner.current
    val handle = remember { AmapMapHandle() }
    val validCenter = center?.let { AmapCoordinateTransformer.normalize(it.first, it.second, sourceCoordinateSystem) }
        ?.let { it.latitude to it.longitude }
    val validMarkers = markers.mapNotNull { marker ->
        AmapCoordinateTransformer.normalize(marker.latitude, marker.longitude, sourceCoordinateSystem)
            ?.let { marker.copy(latitude = it.latitude, longitude = it.longitude) }
    }
    val validPolyline = polylinePoints.mapNotNull { point ->
        AmapCoordinateTransformer.normalize(point.first, point.second, sourceCoordinateSystem)
            ?.let { it.latitude to it.longitude }
    }
    val validSegments = polylineSegments?.map { segment -> segment.mapNotNull { point ->
        AmapCoordinateTransformer.normalize(point.first, point.second, sourceCoordinateSystem)
            ?.let { it.latitude to it.longitude }
    } } ?: listOf(validPolyline)

    handle.content = AmapMapContent(
        center = validCenter,
        markers = validMarkers,
        polylinePoints = validPolyline,
        polylineSegments = validSegments,
        polylineColor = polylineColor.toArgb(),
        segmentColors = segmentColors.map { it.toArgb() },
        zoom = zoom,
        polylineDotted = polylineDotted
    )

    DisposableEffect(lifecycleOwner) {
        val observer = object : DefaultLifecycleObserver {
            override fun onResume(owner: LifecycleOwner) { handle.view?.onResume() }
            override fun onPause(owner: LifecycleOwner) {
                handle.view?.onPause()
                handle.view?.onSaveInstanceState(savedState)
            }
            override fun onDestroy(owner: LifecycleOwner) { destroyMap(handle) }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            destroyMap(handle)
        }
    }

    AndroidView(
        modifier = modifier,
        factory = {
            try {
                onLoading()
                MapsInitializer.updatePrivacyShow(context, true, true)
                MapsInitializer.updatePrivacyAgree(context, true)
                MapsInitializer.setApiKey(apiKey)
                MapsInitializer.setProtocol(2)
                AmapSdkGate.wasInitialized = true
                MapView(context).also { view ->
                    handle.view = view
                    view.onCreate(savedState)
                    view.onResume()
                    handle.map = view.map.apply {
                        uiSettings.isZoomControlsEnabled = true
                        setOnMapLoadedListener {
                            handle.loaded = true
                            if (renderMapContent(handle)) onLoaded() else onFailure()
                        }
                    }
                }
            } catch (error: Exception) {
                Log.e("AmapNativeMapView", "AMap initialization failed: ${error.javaClass.simpleName}")
                onFailure()
                android.widget.FrameLayout(context)
            }
        },
        update = {
            if (handle.loaded && !renderMapContent(handle)) onFailure()
        }
    )
}

private fun renderMapContent(handle: AmapMapHandle): Boolean {
    val map = handle.map ?: return false
    val content = handle.content ?: return false
    if (content == handle.renderedContent) return true
    try {
        val cameraPoints = (
            content.polylineSegments.flatten() + content.markers.map { it.latitude to it.longitude }
        ).distinct()
        if (cameraPoints.isEmpty() && content.center == null) return false
        map.clear()
        content.markers.forEach { marker ->
            map.addMarker(
                MarkerOptions()
                    .position(LatLng(marker.latitude, marker.longitude))
                    .title(marker.title)
            )
        }
        content.polylineSegments.forEachIndexed { index, segment ->
            if (segment.size < 2) return@forEachIndexed
            map.addPolyline(
                PolylineOptions()
                    .addAll(segment.map { LatLng(it.first, it.second) })
                    .color(content.segmentColors.getOrElse(index) { content.polylineColor })
                    .width(18f)
                    .setDottedLine(content.polylineDotted)
                    .lineJoinType(PolylineOptions.LineJoinType.LineJoinRound)
                    .lineCapType(PolylineOptions.LineCapType.LineCapRound)
            )
        }

        // Move immediately to initial point so camera never defaults to Beijing Tiananmen
        val firstPoint = cameraPoints.firstOrNull() ?: content.center
        if (firstPoint != null) {
            map.moveCamera(CameraUpdateFactory.newLatLngZoom(LatLng(firstPoint.first, firstPoint.second), content.zoom))
        }

        if (cameraPoints.size >= 2) {
            val builder = LatLngBounds.Builder()
            cameraPoints.forEach { builder.include(LatLng(it.first, it.second)) }
            val bounds = builder.build()
            val view = handle.view
            if (view != null && view.width > 0 && view.height > 0) {
                try {
                    map.animateCamera(CameraUpdateFactory.newLatLngBounds(bounds, 72))
                } catch (_: Exception) {}
            } else {
                view?.post {
                    try {
                        handle.map?.animateCamera(CameraUpdateFactory.newLatLngBounds(bounds, 72))
                    } catch (_: Exception) {}
                }
            }
        }
        handle.renderedContent = content
        return true
    } catch (error: Exception) {
        Log.e("AmapNativeMapView", "AMap rendering failed: ${error.javaClass.simpleName}")
        return false
    }
}

private fun destroyMap(handle: AmapMapHandle) {
    handle.loaded = false
    handle.renderedContent = null
    handle.map = null
    try {
        handle.view?.onPause()
        handle.view?.onDestroy()
    } catch (_: Exception) {}
    handle.view = null
}
