package com.panewslab.metrics

import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo
import android.os.Build
import android.os.Process
import java.io.File
import java.io.IOException
import org.json.JSONArray
import org.json.JSONObject

internal class Crashes(
    private val application: Application,
    private val folder: File
) : Thread.UncaughtExceptionHandler {
    private val previous = Thread.getDefaultUncaughtExceptionHandler()
    private val marker = File(folder, "run")
    private val id = uuid()
    private val launched = System.currentTimeMillis()
    @Volatile private var snapshot: Snapshot? = null

    fun install(): Boolean {
        if (previous == null) return false
        Thread.setDefaultUncaughtExceptionHandler(this)
        return true
    }

    fun update(current: Snapshot) {
        snapshot = current
        if (Build.VERSION.SDK_INT < 30) return
        val record = JSONObject()
            .put("id", id)
            .put("pid", Process.myPid())
            .put("launched", launched)
            .put("headers", current.headers)
            .put("view", current.view)
            .put("resource", current.resource?.json())
        try {
            marker.store(record.toString().toByteArray())
        } catch (_: IOException) {
            // Never recover a later process exit with an earlier session's context.
            marker.delete()
        }
    }

    override fun uncaughtException(thread: Thread, error: Throwable) {
        try {
            val current = snapshot ?: return
            val time = System.currentTimeMillis()
            val event = current.failure(time, throwableInfo(error, "uncaught"), id)
            val file = File(folder, "${time + 30 * 86_400_000L}-$id.packet")
            file.store(packet(current.headers, event.toString()), sync = true)
        } catch (_: Throwable) {
            // A failing crash write may never replace the original exception.
        } finally {
            previous?.uncaughtException(thread, error)
        }
    }

    fun close() {
        snapshot = null
        if (Thread.getDefaultUncaughtExceptionHandler() === this) {
            Thread.setDefaultUncaughtExceptionHandler(previous)
        }
        marker.delete()
    }

    fun recover(outbox: Outbox) {
        if (Build.VERSION.SDK_INT < 30 || !marker.exists()) return
        val saved = JSONObject(marker.readText())
        val manager = application.getSystemService(ActivityManager::class.java) ?: return
        val pid = saved.getInt("pid")
        val exit = manager.getHistoricalProcessExitReasons(null, pid, 8).firstOrNull {
            it.pid == pid && it.timestamp in saved.getLong("launched")..launched
        } ?: return
        val oldId = saved.getString("id")
        if (folder.listFiles()?.any { it.name.endsWith("-$oldId.packet") } == true) return
        val mechanism = when (exit.reason) {
            ApplicationExitInfo.REASON_ANR -> "anr"
            ApplicationExitInfo.REASON_CRASH_NATIVE -> "native"
            ApplicationExitInfo.REASON_CRASH -> "uncaught"
            else -> return
        }
        val name = when (mechanism) {
            "anr" -> "ApplicationNotResponding"
            "native" -> "NativeCrash"
            else -> "ProcessCrash"
        }
        val info = JSONObject().put("mechanism", mechanism).put("name", name)
        val frames = try {
            when {
                mechanism == "native" && Build.VERSION.SDK_INT >= 31 ->
                    exit.traceInputStream?.use { nativeFrames(it, info) }
                mechanism == "anr" -> exit.traceInputStream?.use { mainFrames(it) }
                else -> null
            }
        } catch (_: IOException) { null }
        info.put("frames", frames ?: JSONArray())
        val resource = saved.optJSONObject("resource")?.let {
            Resource(it.getString("type"), it.getString("id"), it.optString("label").ifEmpty { null })
        }
        val context = Snapshot(saved.getString("headers"), saved.optString("view").ifEmpty { null }, resource)
        outbox.append(context.headers, context.failure(exit.timestamp, info, oldId))
    }
}
