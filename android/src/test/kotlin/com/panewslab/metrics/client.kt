package com.panewslab.metrics

import java.nio.file.Files
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ClientTest {
    @Test fun foregroundTimeAndAccountChanges() {
        val rows = mutableListOf<Pair<JSONObject, JSONObject>>()
        val session = Session(uuid(), JSONObject(), "en", { h, e -> rows.add(JSONObject(h) to e) }, {})
        fun at(ms: Long) = Time(1_700_000_000_000L + ms, ms)
        session.foreground(at(0), "push")
        val screen = Screen(Resource("screen", "detail", "Details"), mapOf("order" to Resource("order", "42", "private")))
        session.screen(screen, at(10))
        session.identify("alice", null, at(40))
        session.background(at(110))
        session.foreground(at(10_110))
        session.identify(null, null, at(10_130))
        session.background(at(10_200))
        session.foreground(at(1_810_201))

        val starts = rows.filter { it.second.getString("event") == "app.started" }
        assertEquals(3, starts.map { it.first.getString("session_id") }.toSet().size)
        assertEquals(listOf("push", "resume", "direct"), starts.map { it.first.getString("source") })
        val opening = rows.first { it.second.getString("event") == "screen.opened" }
        assertFalse(opening.first.has("actor_id"))
        assertFalse(opening.second.getJSONObject("refs").getJSONObject("order").has("label"))
        val end = rows.single { it.second.optJSONObject("properties")?.optBoolean("terminal") == true }
        assertEquals("alice", end.first.getString("actor_id"))
        assertEquals(120, end.second.getJSONObject("properties").getInt("visible_ms"))
        assertEquals(opening.second.getString("view_id"), end.second.getString("view_id"))
        assertFalse(starts.last().first.has("actor_id"))

        session.setTestMode(true, at(1_810_211))
        session.setTestMode(true, at(1_810_212))
        val boundary = rows.takeLast(3)
        assertEquals(listOf("view.progress", "app.started", "screen.opened"), boundary.map { it.second.getString("event") })
        assertEquals(listOf(false, true, true), boundary.map { it.first.optBoolean("test") })
        assertNotEquals(boundary.first().first.getString("session_id"), boundary.last().first.getString("session_id"))
    }

    @Test fun retryAfterRestartKeepsIdsAndIsolatesCrashes() {
        val folder = Files.createTempDirectory("outbox").toFile()
        val capture = Executors.newSingleThreadScheduledExecutor()
        val attempts = LinkedBlockingQueue<ByteArray>()
        val now = System.currentTimeMillis()
        val headers = JSONObject().put("schema", 1).put("session_id", uuid()).toString()
        val incident = Snapshot(JSONObject(headers).put("test", true).toString(), uuid(), Resource("screen", "detail"))
        val details = throwableInfo(IllegalStateException("private input"), "uncaught")
        fun consume() = attempts.poll(5, TimeUnit.SECONDS)!!
        fun open(status: Int) = Outbox(folder, capture, Executors.newSingleThreadExecutor(), { attempts.add(it); status })
        val first = open(503)
        try {
            capture.submit {
                first.append(headers, event("app.started", now))
                first.append(headers, event("screen.opened", now))
                first.append(incident.headers, incident.failure(now, details))
                first.flush()
            }.get()
            val sent = consume()
            assertEquals(2, JSONObject(String(sent)).getJSONArray("events").length())
            capture.submit { first.close() }.get()
            val second = open(202)
            try {
                capture.submit { second.flush() }.get()
                assertArrayEquals(sent, consume())
                val packet = JSONObject(String(consume()))
                assertTrue(packet.getBoolean("test"))
                val events = packet.getJSONArray("events")
                assertEquals(1, events.length())
                val crash = events.getJSONObject(0)
                assertEquals("diagnostic.crash", crash.getString("event"))
                assertEquals(incident.view, crash.getString("view_id"))
                assertTrue(crash.getJSONObject("diagnostic").getJSONArray("frames").length() in 1..32)
                assertFalse(crash.toString().contains("private input"))
            } finally {
                capture.submit { second.close() }.get()
            }
        } finally {
            first.close()
            capture.shutdownNow()
            folder.deleteRecursively()
        }
    }
}
