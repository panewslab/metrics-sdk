package com.panewslab.metrics

import android.app.Activity
import android.app.Application
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.io.IOException
import java.net.URL
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/** Start once in Application.onCreate, in the main app process. */
class Metrics private constructor(
    private val application: Application,
    private val endpoint: URL,
    private val diagnostics: Boolean,
    test: Boolean,
    private val userId: (() -> String?)?,
    private val sign: IdentitySigner?,
    private var source: String
) : Application.ActivityLifecycleCallbacks {
    companion object {
        private val clients = mutableMapOf<String, Metrics>()
        // Closing an installation and opening its replacement must run in order.
        private val serial = ScheduledThreadPoolExecutor(1).apply {
            removeOnCancelPolicy = true
            setKeepAliveTime(30, TimeUnit.SECONDS)
            allowCoreThreadTimeOut(true)
        }

        @JvmStatic
        @JvmOverloads
        fun start(
            application: Application,
            endpoint: String,
            diagnostics: Boolean = false,
            source: String = "direct",
            userId: (() -> String?)? = null
        ): Metrics = start(application, endpoint, diagnostics, null, source, null, userId)

        @JvmStatic
        fun start(
            application: Application,
            endpoint: String,
            diagnostics: Boolean = false,
            test: Boolean?,
            source: String = "direct",
            userId: (() -> String?)? = null
        ): Metrics = start(application, endpoint, diagnostics, test, source, null, userId)

        @JvmStatic
        @JvmOverloads
        fun start(
            application: Application,
            endpoint: String,
            diagnostics: Boolean = false,
            test: Boolean? = null,
            source: String = "direct",
            sign: IdentitySigner?,
            userId: (() -> String?)? = null
        ): Metrics {
            val url = URL(endpoint)
            require(url.protocol == "https" && url.host.isNotEmpty() && url.userInfo == null && url.query == null && url.ref == null)
            val id = url.path.substringAfterLast('/')
            require(UUID.fromString(id).toString().equals(id, ignoreCase = true))
            return synchronized(clients) {
                clients[endpoint]?.apply { if (test != null) setTestMode(test) }
                    ?: Metrics(application, url, diagnostics, test ?: false, userId, sign, source).also { clients[endpoint] = it }
            }
        }
    }

    private val network = Executors.newSingleThreadExecutor()
    private val sender = Sender(endpoint)
    private lateinit var folder: File
    private lateinit var installationId: String
    private lateinit var session: Session
    private lateinit var outbox: Outbox
    private var crashes: Crashes? = null
    private var heartbeat: ScheduledFuture<*>? = null
    private var renewal: ScheduledFuture<*>? = null
    @Volatile private var signing: String? = null
    private var started = 0
    @Volatile private var stopped = false

    init {
        serial.execute { write { initialize(test) } }
        application.registerActivityLifecycleCallbacks(this)
    }

    @Suppress("DEPRECATION")
    private fun initialize(test: Boolean) {
        val host = endpoint.host + "-" + (endpoint.port.takeIf { it >= 0 } ?: endpoint.defaultPort)
        folder = File(application.noBackupFilesDir, "metrics/$host/" + endpoint.path.substringAfterLast('/'))
        folder.mkdirs()
        installationId = installation(folder)
        outbox = Outbox(folder, serial, network, sender::post)
        if (diagnostics) {
            val monitor = Crashes(application, folder)
            write { monitor.recover(outbox) }
            if (monitor.install()) crashes = monitor
        } else File(folder, "run").delete()
        val pkg = application.packageManager.getPackageInfo(application.packageName, 0)
        val build = if (Build.VERSION.SDK_INT >= 28) pkg.longVersionCode else pkg.versionCode.toLong()
        val tablet = application.resources.configuration.smallestScreenWidthDp >= 600
        val environment = JSONObject()
            .put("sdk_version", "1.20.0")
            .put("app_version", pkg.versionName?.takeIf(scalar::matches))
            .put("app_build", build.toString())
            .put("os", "Android")
            .put("os_version", Build.VERSION.RELEASE.takeIf(idPattern::matches))
            .put("architecture", Build.SUPPORTED_ABIS.firstOrNull()?.takeIf(idPattern::matches))
            .put("device_type", if (tablet) "tablet" else "mobile")
            .put("diagnostics", crashes != null)
        val language = Locale.getDefault().toLanguageTag().takeIf { it.length in 2..24 } ?: "und"
        session = Session(
            installationId, environment, language,
            emit = { headers, event -> write { outbox.append(headers, event) } },
            remember = { crashes?.update(it) },
            test = test,
            renewable = sign != null,
            scheduleRenewal = ::scheduleRenewal
        )
        session.start()
        outbox.flush()
    }

    private fun now() = Time(System.currentTimeMillis(), SystemClock.elapsedRealtime())

    private inline fun write(action: () -> Unit) {
        try { action() } catch (_: IOException) {
            Log.w("Metrics", "Unable to persist analytics on this device")
        }
    }

    private fun capture(action: (Time) -> Unit) {
        val time = now()
        synchronized(clients) {
            if (!stopped) serial.execute {
                if (::session.isInitialized && !stopped) action(time)
            }
        }
    }

    /** Change environment without replacing the endpoint or the crash monitor. */
    fun setTestMode(enabled: Boolean) = capture { session.setTestMode(enabled, it) }

    /** Provides the per-install ID for a server-signed identity. */
    fun deviceId(callback: (String) -> Unit) {
        capture { Handler(Looper.getMainLooper()).post { if (!stopped) callback(installationId) } }
    }

    fun identify(id: String?) = capture { session.identify(id, null, it) }
    fun identify() = identify(userId?.invoke())
    fun identify(proof: IdentityProof) = capture { session.identify(proof.id, proof, it) }

    @JvmOverloads
    fun screen(id: String, label: String? = null, type: String = "screen", refs: Map<String, Resource> = emptyMap()) {
        val next = Screen(Resource(type, id, label), refs.toMap())
        capture {
            session.screen(next, it)
            schedule()
        }
    }

    fun endScreen() = capture {
        heartbeat?.cancel(false)
        session.screen(null, it)
    }

    @JvmOverloads
    fun track(name: String, properties: Map<String, Any> = emptyMap(), resource: Resource? = null,
              refs: Map<String, Resource> = emptyMap()) {
        val values = properties.toMap()
        val targets = refs.toMap()
        capture { session.track(name, values, resource, targets, it) }
    }

    /** Only structured locations are sent. Code must be a stable public identifier. */
    @JvmOverloads
    fun captureException(error: Throwable, code: String? = null) {
        capture { session.capture(throwableInfo(error, "handled", code), it) }
    }

    fun flush() = capture { outbox.flush() }

    private fun scheduleRenewal(next: Renewal?) {
        renewal?.cancel(false)
        renewal = next?.let {
            serial.schedule({ session.renew(now()) }, it.delay, TimeUnit.MILLISECONDS)
        }
        if (signing == next?.request) return
        signing = next?.request
        val request = next?.request ?: return
        val signer = sign ?: return
        Handler(Looper.getMainLooper()).post {
            if (!stopped && signing == request) {
                val complete: (IdentityProof?) -> Unit = { proof ->
                    capture { session.signed(request, proof, it) }
                }
                try { signer.sign(installationId, complete) } catch (_: Exception) { complete(null) }
            }
        }
    }

    private fun schedule() {
        heartbeat?.cancel(false)
        if (!session.visibleScreen) return
        var initial = true
        heartbeat = serial.scheduleWithFixedDelay({
            session.progress(now(), if (initial) "initial" else "heartbeat")
            initial = false
        }, 1500, 30_000, TimeUnit.MILLISECONDS)
    }

    override fun onActivityStarted(activity: Activity) {
        if (++started != 1) return
        val account = userId?.invoke()
        capture {
            if (userId != null) session.identify(account, null, it)
            session.foreground(it, source)
            source = "direct"
            schedule()
        }
    }

    override fun onActivityStopped(activity: Activity) {
        if (--started != 0) return
        capture {
            heartbeat?.cancel(false)
            session.background(it)
            outbox.flush()
        }
    }

    override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit

    /** With forget=true also remove the installation ID and unsent packets. */
    @JvmOverloads
    fun stop(forget: Boolean = false) {
        synchronized(clients) {
            if (stopped) return
            stopped = true
            application.unregisterActivityLifecycleCallbacks(this)
            sender.close()
            serial.execute {
                heartbeat?.cancel(false)
                renewal?.cancel(false)
                crashes?.close()
                if (::outbox.isInitialized) outbox.close()
                if (forget) folder.deleteRecursively()
            }
            clients.remove(endpoint.toExternalForm())
        }
    }
}
