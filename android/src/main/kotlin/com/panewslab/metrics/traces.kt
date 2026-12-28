package com.panewslab.metrics

import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer
import org.json.JSONArray
import org.json.JSONObject

private fun InputStream.prefix(limit: Int): ByteBuffer {
    val bytes = ByteArray(limit)
    var pos = 0
    while (pos < limit) {
        val count = read(bytes, pos, limit - pos)
        if (count <= 0) break
        pos += count
    }
    return ByteBuffer.wrap(bytes, 0, pos)
}

internal fun mainFrames(input: InputStream): JSONArray {
    val frames = JSONArray()
    val trace = Charsets.UTF_8.decode(input.prefix(128 * 1024)).toString()
    val match = Regex("""\s*at ([\w.$<>]+)\(([\w.$-]+):(\d{1,9})\)""")
    val main = trace.lineSequence().dropWhile { !it.startsWith("\"main\"") }.drop(1)
    for (line in main.takeWhile { !it.startsWith("\"") }) {
        val (symbol, file, at) = match.matchEntire(line)?.destructured ?: continue
        if (symbolName.matches(symbol) && fileName.matches(file) && at.toInt() > 0) {
            frames.put(JSONObject().put("symbol", symbol).put("file", file).put("line", at.toInt()))
        }
        if (frames.length() == 32) break
    }
    return frames
}

// Read just the crashing thread in Android's debuggerd/proto/tombstone.proto.
// Neither register contents, process arguments nor log text leave the device.
private fun ByteBuffer.varint(): Long {
    var n = 0L
    for (shift in 0..63 step 7) {
        if (!hasRemaining()) break
        val byte = get().toInt()
        n = n or ((byte and 127).toLong() shl shift)
        if (byte >= 0) return n
    }
    throw IOException("Incomplete tombstone")
}

private fun ByteBuffer.fields(visit: (Int, Long, ByteBuffer?) -> Unit) {
    val data = duplicate()
    while (data.hasRemaining()) {
        val tag = data.varint().toInt()
        val key = tag ushr 3
        if (tag and 7 == 0) {
            visit(key, data.varint(), null)
            continue
        }
        val size = when (tag and 7) {
            1 -> 8
            2 -> data.varint().toInt()
            5 -> 4
            else -> throw IOException("Unsupported tombstone field")
        }
        if (size !in 0..data.remaining()) throw IOException("Incomplete tombstone")
        if (tag and 7 == 2) {
            val part = data.slice()
            part.limit(size)
            visit(key, 0, part)
        }
        data.position(data.position() + size)
    }
}

private fun ByteBuffer.text(limit: Int) = if (remaining() <= limit) Charsets.UTF_8.decode(this).toString() else ""

internal fun nativeFrames(input: InputStream, details: JSONObject): JSONArray {
    val data = input.prefix(2 * 1024 * 1024)
    var tid = -1L
    val frames = JSONArray()
    data.fields { field, value, part ->
        if (field == 6) tid = value
        if (field == 10) part?.fields { key, number, _ ->
            if (key == 1 && number in 1..127) details.put("code", "signal_$number")
        }
    }
    data.fields { field, _, entry ->
        if (field == 16 && entry != null) {
            var thread: ByteBuffer? = null
            var id = 0L
            entry.fields { key, number, part ->
                if (key == 1) id = number
                if (key == 2) thread = part
            }
            if (id == tid) thread?.fields { key, _, stack ->
                if (key == 4 && stack != null && frames.length() < 32) {
                    val frame = JSONObject()
                    var relative = 0L
                    stack.fields { index, n, bytes ->
                        when (index) {
                            1 -> relative = n
                            4 -> bytes?.text(160)?.takeIf(symbolName::matches)?.let { frame.put("symbol", it) }
                            6 -> bytes?.text(512)?.substringAfterLast('/')?.takeIf(fileName::matches)
                                ?.let { frame.put("file", it) }
                            8 -> bytes?.text(64)?.takeIf { it.matches(Regex("[a-fA-F0-9]{16,64}")) }
                                ?.let { frame.put("image", it) }
                        }
                    }
                    if (frame.has("image") && relative in 0..9_007_199_254_740_991L) frame.put("offset", relative)
                    if (frame.length() > 0) frames.put(frame)
                }
            }
        }
    }
    return frames
}
