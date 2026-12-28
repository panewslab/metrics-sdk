package com.panewslab.metrics

import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ExecutorService
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import org.json.JSONObject

private const val day = 86_400_000L
private const val maxPackets = 256
private const val maxBytes = 48 * 1024

internal fun File.store(bytes: ByteArray, sync: Boolean = false) {
    val temp = File(parentFile, "$name.tmp")
    temp.outputStream().use {
        it.write(bytes)
        if (sync) it.fd.sync()
    }
    if (!temp.renameTo(this)) throw IOException("Metrics storage unavailable")
}

internal fun installation(folder: File): String {
    val file = File(folder, "installation")
    if (file.exists()) return file.readText()
    return uuid().also { file.store(it.toByteArray()) }
}

internal fun packet(headers: String, events: String): ByteArray =
    (headers.dropLast(1) + ",\"events\":[" + events + "]}").toByteArray()

internal class Sender(private val endpoint: URL) {
    @Volatile private var pending: HttpURLConnection? = null
    @Volatile private var closed = false

    fun post(bytes: ByteArray): Int {
        val request = endpoint.openConnection() as HttpURLConnection
        pending = request
        return try {
            if (closed) return 0
            request.apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 15_000
                instanceFollowRedirects = false
                useCaches = false
                doOutput = true
                setFixedLengthStreamingMode(bytes.size)
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("Cookie", "")
                outputStream.use { it.write(bytes) }
            }
            request.responseCode
        } finally {
            pending = null
            request.disconnect()
        }
    }

    fun close() {
        closed = true
        pending?.disconnect()
    }
}

// The serial capture executor owns the queue. The network only sees immutable packets.
internal class Outbox(
    private val folder: File,
    private val capture: ScheduledExecutorService,
    private val network: ExecutorService,
    private val post: (ByteArray) -> Int,
    private val now: () -> Long = System::currentTimeMillis
) {
    private var uploading: File? = null
    private var scheduled: ScheduledFuture<*>? = null
    private var stopped = false
    private var delay = 1L
    private val files = folder.listFiles().orEmpty().filter { it.extension == "packet" }.sorted().toMutableList()
    private var batch: File? = null
    private var headers = ""
    private var events = ""
    private var count = 0

    private fun schedule(seconds: Long) {
        if (uploading != null || scheduled != null || files.isEmpty()) return
        scheduled = capture.schedule({ drain() }, seconds, TimeUnit.SECONDS)
    }

    fun append(context: String, event: JSONObject) {
        val diagnostic = event.has("diagnostic")
        val json = event.toString()
        val single = packet(context, json)
        if (single.size > maxBytes) return
        if (!diagnostic && batch != null && count < 20 && headers == context) {
            val values = "$events,$json"
            val combined = packet(context, values)
            if (combined.size <= maxBytes) {
                batch!!.store(combined)
                events = values
                count++
                return
            }
        }
        val expires = event.getLong("at") + if (diagnostic) 30 * day else day
        val file = File(folder, "$expires-" + event.getString("event_id") + ".packet")
        file.store(single)
        batch = if (diagnostic) null else file
        headers = context
        events = json
        count = 1
        if (file !in files) files.add(file)
        while (files.size > maxPackets) {
            val old = files.asSequence().filter { it != uploading && it != file }.minBy { it.name }
            old.delete()
            files.remove(old)
        }
        schedule(1)
    }

    fun flush() {
        scheduled?.cancel(false)
        scheduled = null
        if (uploading == null) drain()
    }

    private fun drain() {
        scheduled = null
        while (files.isNotEmpty()) {
            val file = files.first()
            if (file == batch) batch = null
            if (file.name.substringBefore('-').toLong() <= now()) {
                file.delete()
                files.removeAt(0)
                continue
            }
            uploading = file
            network.execute {
                val status = try { post(file.readBytes()) } catch (_: IOException) { 0 }
                if (!capture.isShutdown) capture.execute { finish(file, status) }
            }
            return
        }
    }

    private fun finish(file: File, status: Int) {
        if (stopped) return
        uploading = null
        if (status in 200..299 || status in 400..499 && status != 408 && status != 429) {
            file.delete()
            files.remove(file)
            delay = 1
            drain()
        } else {
            schedule(delay)
            delay = (delay * 2).coerceAtMost(300)
        }
    }

    fun close() {
        stopped = true
        scheduled?.cancel(false)
        network.shutdownNow()
    }
}
