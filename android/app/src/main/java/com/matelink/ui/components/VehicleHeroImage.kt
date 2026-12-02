package com.matelink.ui.components

import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AddPhotoAlternate
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.platform.LocalUriHandler
import org.json.JSONArray
import androidx.compose.ui.unit.dp
import coil.compose.SubcomposeAsyncImage
import com.matelink.R
import com.matelink.domain.model.CarImageResolver
import java.io.File

@Composable
fun VehicleHeroImage(
    modifier: Modifier = Modifier,
    accent: Color = MaterialTheme.colorScheme.primary,
    model: String? = null,
    exteriorColor: String? = null,
    wheelType: String? = null,
    trimBadging: String? = null,
    customPhotoFile: File? = null,
    vehicleKey: String? = null,
    showroomVariant: String? = null,
    canSelectShowroom: Boolean = false,
    onShowroomVariantSelected: (String?) -> Unit = {},
    onPickPhotoRequested: () -> Unit = {},
    onResetPhotoRequested: () -> Unit = {}
) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val normalizedModel = remember(model) { CarImageResolver.normalizeShowroomModel(model) }
    val assetPath = remember(normalizedModel, exteriorColor, wheelType, trimBadging) {
        CarImageResolver.getAssetPath(normalizedModel, exteriorColor, wheelType, trimBadging)
    }
    val hasAsset = remember(assetPath) {
        try {
            context.assets.open(assetPath).close()
            true
        } catch (_: Exception) {
            false
        }
    }
    val imageSource = remember(hasAsset, assetPath, model, exteriorColor, wheelType, trimBadging) {
        if (hasAsset) {
            "file:///android_asset/$assetPath"
        } else {
            CarImageResolver.getCompositorUrl(normalizedModel, exteriorColor, wheelType, trimBadging)
        }
    }
    val showroomPath = remember(model, exteriorColor, wheelType, trimBadging, showroomVariant) {
        CarImageResolver.getShowroomAssetPath(model, exteriorColor, wheelType, trimBadging, showroomVariant)
    }
    val hasShowroom = remember(showroomPath) {
        try {
            context.assets.open(showroomPath).close()
            true
        } catch (_: Exception) {
            false
        }
    }
    val referencePath = showroomPath.replaceFirst("showroom/", "showroom-references/")
    val hasReference = remember(referencePath) {
        try {
            context.assets.open(referencePath).close()
            referencePath.isNotEmpty()
        } catch (_: Exception) {
            false
        }
    }
    val needsModelChoice = showroomVariant == null && showroomPath.isEmpty() &&
        normalizedModel in setOf("3", "Y", "S", "X")
    val variantKey = showroomPath.substringAfterLast('/').removeSuffix(".webp")
    val originalMatches = assetPath.substringAfterLast('/').startsWith("${variantKey}_")
    val originalSource = when {
        showroomVariant == "original" -> imageSource
        showroomVariant == null && !needsModelChoice && originalMatches -> imageSource
        else -> null
    }
    val referenceSource = if (hasReference) "file:///android_asset/$referencePath" else null
    var showReference by remember(vehicleKey, showroomPath) { mutableStateOf(false) }
    var forceShowroom by remember(vehicleKey, showroomPath, customPhotoFile) { mutableStateOf(false) }
    val showroomSource = when {
        showReference -> referenceSource
        hasShowroom -> "file:///android_asset/$showroomPath"
        referenceSource != null -> referenceSource
        else -> originalSource
    }
    val fallbackSource = when {
        !showReference && hasShowroom && referenceSource != null -> referenceSource
        else -> originalSource
    }
    var showMenu by remember { mutableStateOf(false) }
    var showModelPicker by remember { mutableStateOf(false) }
    var showCredits by remember { mutableStateOf(false) }
    var creditLinkError by remember { mutableStateOf(false) }
    val uriHandler = LocalUriHandler.current
    var showroomFailed by remember(showroomSource) { mutableStateOf(false) }
    var fallbackFailed by remember(showroomSource, fallbackSource) { mutableStateOf(false) }
    val showCustomPhoto = customPhotoFile?.exists() == true && showroomVariant == null &&
        !showReference && !forceShowroom

    if (showCredits) {
        val credits = remember {
            runCatching {
                context.assets.open("showroom-credits.json").bufferedReader(Charsets.UTF_8).use {
                    JSONArray(it.readText())
                }
            }.getOrNull()
        }
        val currentKey = showroomPath.substringAfterLast('/').removeSuffix(".webp")
        val entries = remember(credits, currentKey) {
            if (credits == null) emptyList() else (0 until credits.length())
                .mapNotNull { credits.optJSONObject(it) }
                .sortedBy { if (it.optString("key") == currentKey) 0 else 1 }
        }
        AlertDialog(
            onDismissRequest = { showCredits = false },
            title = { Text(stringResource(R.string.showroom_credits_title)) },
            text = {
                Column(Modifier.heightIn(max = 400.dp).verticalScroll(rememberScrollState())) {
                    if (entries.isEmpty()) {
                        Text(stringResource(R.string.showroom_credits_unavailable))
                    }
                    entries.forEach { entry ->
                        Text(entry.optString("name"), style = MaterialTheme.typography.titleSmall)
                        Text(
                            stringResource(
                                R.string.showroom_credit_details,
                                entry.optString("author"),
                                entry.optString("license"),
                                entry.optString("changes")
                            ),
                            style = MaterialTheme.typography.bodySmall
                        )
                        listOf(
                            R.string.showroom_credit_photo to entry.optString("url"),
                            R.string.showroom_credit_license to entry.optString("licenseUrl")
                        ).forEach { (label, url) ->
                            val parsed = android.net.Uri.parse(url)
                            if (parsed.scheme == "https" && !parsed.host.isNullOrBlank()) {
                                TextButton(onClick = {
                                    creditLinkError = runCatching { uriHandler.openUri(url) }.isFailure
                                }) {
                                    Text(stringResource(label))
                                }
                            }
                        }
                    }
                    if (creditLinkError) Text(stringResource(R.string.showroom_credit_open_failed))
                }
            },
            confirmButton = {
                TextButton(onClick = { showCredits = false }) { Text(stringResource(R.string.ok)) }
            }
        )
    }

    if (showModelPicker) {
        AlertDialog(
            onDismissRequest = { showModelPicker = false },
            title = { Text(stringResource(R.string.showroom_select_model)) },
            text = {
                Column(Modifier.heightIn(max = 400.dp).verticalScroll(rememberScrollState())) {
                    val choices = listOf(
                        "m3" to R.string.showroom_m3, "m3h" to R.string.showroom_m3h,
                        "m3hp" to R.string.showroom_m3hp, "my" to R.string.showroom_my,
                        "myjs" to R.string.showroom_myjs, "myj" to R.string.showroom_myj,
                        "myjp" to R.string.showroom_myjp, "myl" to R.string.showroom_myl,
                        "ms" to R.string.showroom_ms, "msr" to R.string.showroom_msr,
                        "mx" to R.string.showroom_mx, "mxr" to R.string.showroom_mxr,
                        "ct" to R.string.showroom_ct
                    )
                    choices.forEach { (variant, label) ->
                        TextButton(onClick = {
                            showModelPicker = false
                            onShowroomVariantSelected(variant)
                        }, modifier = Modifier.fillMaxWidth()) {
                            Text(stringResource(label))
                        }
                    }
                    TextButton(onClick = {
                        showModelPicker = false
                        onShowroomVariantSelected("original")
                    }, modifier = Modifier.fillMaxWidth()) {
                        Text(stringResource(R.string.showroom_original))
                    }
                    TextButton(onClick = {
                        showModelPicker = false
                        onShowroomVariantSelected(null)
                    }, modifier = Modifier.fillMaxWidth()) {
                        Text(stringResource(R.string.showroom_auto))
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { showModelPicker = false }) {
                    Text(stringResource(R.string.cancel))
                }
            }
        )
    }

    val variantLabel = when (variantKey) {
        "m3" -> R.string.showroom_m3
        "m3h" -> R.string.showroom_m3h
        "m3hp" -> R.string.showroom_m3hp
        "my" -> R.string.showroom_my
        "myjs" -> R.string.showroom_myjs
        "myj" -> R.string.showroom_myj
        "myjp" -> R.string.showroom_myjp
        "myl" -> R.string.showroom_myl
        "ms" -> R.string.showroom_ms
        "msr" -> R.string.showroom_msr
        "mx" -> R.string.showroom_mx
        "mxr" -> R.string.showroom_mxr
        "ct" -> R.string.showroom_ct
        else -> null
    }
    val modelName = when (normalizedModel) {
        "3", "Y", "S", "X" -> "Model $normalizedModel"
        "YL" -> "Model Y L"
        "CT", "CYBERTRUCK" -> "Cybertruck"
        else -> null
    }
    val displayName = variantLabel?.let { stringResource(it) } ?: modelName

    Column(modifier = modifier.fillMaxWidth()) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(200.dp),
            contentAlignment = Alignment.Center
        ) {
            Crossfade(
                targetState = customPhotoFile,
                animationSpec = tween(400),
                label = "vehicle_hero_image_crossfade"
            ) { photoFile ->
                if (photoFile != null && photoFile.exists() && showCustomPhoto) {
                    SubcomposeAsyncImage(
                        model = photoFile,
                        contentDescription = stringResource(R.string.vehicle),
                        contentScale = ContentScale.Crop,
                        modifier = Modifier
                            .fillMaxWidth(1f)
                            .height(160.dp)
                            .clip(RoundedCornerShape(16.dp))
                            .clickable(
                                indication = null,
                                interactionSource = remember { MutableInteractionSource() }
                            ) { showMenu = true },
                        loading = {
                            VehicleHeroGraphic(
                                accent = accent,
                                model = model,
                                exteriorColor = exteriorColor,
                                wheelType = wheelType,
                                trimBadging = trimBadging
                            )
                        },
                        error = {
                            VehicleHeroGraphic(
                                accent = accent,
                                model = model,
                                exteriorColor = exteriorColor,
                                wheelType = wheelType,
                                trimBadging = trimBadging
                            )
                        }
                    )
                } else if (showroomSource == null) {
                    Box(Modifier.fillMaxWidth().clickable { showMenu = true }) {
                        VehicleHeroGraphic(accent = accent, model = model)
                    }
                } else {
                    SubcomposeAsyncImage(
                        model = showroomSource,
                        onError = { showroomFailed = true },
                        contentDescription = stringResource(R.string.vehicle),
                        contentScale = ContentScale.Fit,
                        modifier = Modifier
                            .fillMaxWidth(1f)
                            .height(200.dp)
                            .clickable(
                                indication = null,
                                interactionSource = remember { MutableInteractionSource() }
                            ) { showMenu = true },
                        loading = {
                            VehicleHeroGraphic(
                                accent = accent,
                                model = model,
                                exteriorColor = exteriorColor,
                                wheelType = wheelType,
                                trimBadging = trimBadging
                            )
                        },
                        error = {
                            if (fallbackSource == null || fallbackSource == showroomSource) {
                                VehicleHeroGraphic(accent = accent, model = model)
                            } else {
                                SubcomposeAsyncImage(
                                    model = fallbackSource,
                                    onError = { fallbackFailed = true },
                                    contentDescription = stringResource(R.string.vehicle),
                                    contentScale = ContentScale.Fit,
                                    modifier = Modifier.fillMaxWidth().height(200.dp),
                                    error = { VehicleHeroGraphic(accent = accent, model = model) }
                                )
                            }
                        }
                    )
                }
            }

            if (needsModelChoice && canSelectShowroom && customPhotoFile?.exists() != true) {
                TextButton(
                    onClick = { showModelPicker = true },
                    modifier = Modifier.align(Alignment.BottomCenter)
                ) {
                    Text(stringResource(R.string.showroom_choose_generation))
                }
            }

            val showingReference = !showCustomPhoto && hasReference && (
                (showroomSource == referenceSource && !showroomFailed) ||
                    (showroomFailed && fallbackSource == referenceSource && !fallbackFailed)
                )
            val showingShowroom = !showCustomPhoto && hasShowroom && !showReference && !showroomFailed
            if (showingReference || showingShowroom) {
                Surface(
                    modifier = Modifier.align(Alignment.BottomStart).padding(start = 12.dp, bottom = 8.dp),
                    shape = RoundedCornerShape(6.dp),
                    color = MaterialTheme.colorScheme.surface.copy(alpha = 0.9f)
                ) {
                    Text(
                        text = stringResource(
                            if (showingReference) R.string.showroom_reference_label else R.string.showroom_sample_label
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp)
                    )
                }
            }

            // Action icon in corner to prompt custom vehicle photo replacement
            Box(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(end = 12.dp, bottom = 4.dp)
            ) {
                Surface(
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.85f),
                    shadowElevation = 2.dp,
                    modifier = Modifier.size(34.dp)
                ) {
                    IconButton(
                        onClick = { showMenu = true },
                        modifier = Modifier.size(34.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Default.CameraAlt,
                            contentDescription = stringResource(R.string.edit_vehicle_photo),
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }

                DropdownMenu(
                    expanded = showMenu,
                    onDismissRequest = { showMenu = false }
                ) {
                    if (canSelectShowroom) {
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.showroom_select_model)) },
                            onClick = {
                                showMenu = false
                                showModelPicker = true
                            }
                        )
                    }
                    if (showroomPath.isNotEmpty()) {
                        DropdownMenuItem(
                            text = {
                                Text(stringResource(if (showReference) R.string.showroom_back_to_render else R.string.showroom_view_reference))
                            },
                            onClick = {
                                showMenu = false
                                if (showReference) forceShowroom = true
                                showReference = !showReference
                            }
                        )
                    }
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.showroom_credits_title)) },
                        onClick = {
                            showMenu = false
                            creditLinkError = false
                            showCredits = true
                        }
                    )
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.action_choose_custom_photo)) },
                        onClick = {
                            showMenu = false
                            onPickPhotoRequested()
                        },
                        leadingIcon = {
                            Icon(
                                imageVector = Icons.Default.AddPhotoAlternate,
                                contentDescription = null
                            )
                        }
                    )
                    if (customPhotoFile != null && customPhotoFile.exists()) {
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.action_restore_default_photo)) },
                            onClick = {
                                showMenu = false
                                onResetPhotoRequested()
                            }
                        )
                    }
                }
            }
        }
        if (displayName != null) {
            Text(
                text = displayName,
                style = MaterialTheme.typography.labelMedium,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth().padding(top = 4.dp)
            )
        }
    }
}
