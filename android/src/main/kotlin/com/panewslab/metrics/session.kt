package com.panewslab.metrics

import org.json.JSONObject

internal data class Time(val at: Long, val elapsed: Long)

internal data class Snapshot(val headers: String, val view: String?, val resource: Resource?) {
    fun failure(at: Long, details: JSONObject, id: String = uuid()): JSONObject {
        val name = when (details.getString("mechanism")) {
            "uncaught", "native" -> "diagnostic.crash"
            "anr" -> "diagnostic.hang"
            else -> "diagnostic.error"
        }
        return event(name, at, view, resource, diagnostic = details, id = id)
    }
}

// Receives events in capture order, independently of upload scheduling.
internal class Session(
    private val install: String,
    private val environment: JSONObject,
    private val language: String,
    private val emit: (String, JSONObject) -> Unit,
    private val remember: (Snapshot) -> Unit,
    private var test: Boolean = false,
    private val renewable: Boolean = false,
    private val scheduleRenewal: (Renewal?) -> Unit = {}
) {
    private var session: String? = null
    private var account: Account? = null
    private var bound = false
    private var acquisition = "direct"
    private var paused: Long? = null
    private var active = false
    private var screen: Screen? = null
    private var view: String? = null
    private var start = 0L
    private var visible = 0L
    private var hasOpened = false
    private var headers = envelope()
    val visibleScreen: Boolean get() = active && view != null

    private fun envelope() = JSONObject().apply {
        put("schema", 1)
        if (test) put("test", true)
        put("device_id", install)
        put("client", "android")
        put("dimensions", environment)
        put("language", language)
        put("source", acquisition)
        session?.let { put("session_id", it) }
        account?.let {
            when {
                it.proof != null -> put("proof", it.proof?.json())
                it.issue != null -> put("identity_status", it.issue)
                else -> put("actor_id", it.id)
            }
        }
    }.toString()

    private fun snapshot() = Snapshot(headers, view, screen?.resource)
    private fun refresh() {
        headers = envelope()
        remember(snapshot())
    }

    fun foreground(time: Time, source: String = "direct") {
        if (active) return
        val fresh = session == null || paused?.let { time.elapsed - it >= 1_800_000 } == true
        active = true
        paused = null
        if (account != null) renew(time, notify = false)
        if (fresh) begin(time, source)
        else if (view == null) open(time)
        else start = time.elapsed
    }

    private fun begin(time: Time, source: String, resume: Boolean = false) {
        session = uuid()
        acquisition = source.takeIf { it.matches(idPattern) } ?: "direct"
        hasOpened = false
        view = null
        refresh()
        emit(headers, event("app.started", time.at))
        open(time, resume)
    }

    fun setTestMode(enabled: Boolean, time: Time) {
        if (test == enabled) return
        progress(time, "environment", true)
        test = enabled
        session = null
        view = null
        if (active) begin(time, "direct") else refresh()
    }

    fun identify(id: String?, assertion: IdentityProof?, time: Time) {
        val next = id?.takeIf { it.matches(idPattern) }
        val changed = account?.id != next
        if (!changed && assertion == null) return
        val switching = changed && account != null
        if (switching) {
            progress(time, if (next == null) "logout" else "switch", true)
            session = null
            view = null
        }
        if (changed) {
            account = next?.let { Account(it, renewable) }
            bound = false
        }
        if (assertion != null) account?.accept(assertion, time.at)
        renew(time, notify = !switching)
        if (switching && active) begin(time, "resume", resume = true)
    }

    fun signed(request: String, value: IdentityProof?, time: Time) {
        if (account?.accept(value, time.at, request) == true) renew(time)
    }

    fun renew(time: Time, notify: Boolean = true) {
        scheduleRenewal(if (active) account?.advance(time.at) else null)
        refresh()
        if (!bound && account != null && account?.issue == null) {
            bound = true
            if (active && notify) emit(headers, event("identity.bound", time.at, view, screen?.resource))
        }
    }

    fun screen(next: Screen?, time: Time) {
        if (next != null && (next.resource.type.length > 57 || next.resource.json() == null)) return
        progress(time, "navigate", true)
        screen = next
        view = null
        if (active && next != null) open(time) else remember(snapshot())
    }

    private fun open(time: Time, resume: Boolean = false) {
        val page = screen ?: return
        view = uuid()
        visible = 0
        start = time.elapsed
        remember(snapshot())
        val properties = JSONObject()
            .put("initial_visibility", "visible")
            .put("open_source", if (hasOpened) "internal" else acquisition)
        val name = if (resume) "view.resumed" else page.resource.type + ".opened"
        emit(headers, event(name, time.at, view, page.resource, properties, page.refs))
        hasOpened = true
    }

    fun background(time: Time) {
        if (!active) return
        progress(time, "hidden")
        paused = time.elapsed
        active = false
        account?.pause()
        scheduleRenewal(null)
    }

    fun progress(time: Time, reason: String, terminal: Boolean = false) {
        if (!active || view == null) return
        visible += (time.elapsed - start).coerceAtLeast(0)
        start = time.elapsed
        val properties = JSONObject().put("visible_ms", visible).put("reason", reason).put("terminal", terminal)
        emit(headers, event("view.progress", time.at, view, screen?.resource, properties))
    }

    fun track(name: String, properties: Map<String, Any>, resource: Resource?, refs: Map<String, Resource>, time: Time) {
        if (!name.matches(namePattern) || name.startsWith("diagnostic.") || name == "app.started") return
        val values = dimensions(properties) ?: return
        if (resource != null && resource.json() == null) return
        emit(headers, event(name, time.at, view, resource ?: screen?.resource, values, refs))
    }

    fun capture(details: JSONObject, time: Time) {
        emit(headers, snapshot().failure(time.at, details))
    }

    fun start() = remember(snapshot())
}
