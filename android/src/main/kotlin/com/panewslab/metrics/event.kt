package com.panewslab.metrics

import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal val namePattern = Regex("[A-Za-z][A-Za-z0-9_.-]{0,63}")
internal val idPattern = Regex("""[\p{L}\p{N}_.:-]{1,128}""")
internal val scalar = Regex("""[^\\/?#&@=\p{Cc}]{1,128}""")
private val title = Regex("""[^\p{Cc}]{1,256}""")
private val exception = Regex("""[a-zA-Z_$][a-zA-Z0-9_.$:-]{0,127}""")
internal val fileName = Regex("""[a-zA-Z0-9_$-][a-zA-Z0-9_.$+-]{0,127}""")
internal val symbolName = Regex("""[a-zA-Z0-9_$~<>][a-zA-Z0-9_$+~<>.:-]{0,159}""")
internal fun uuid() = UUID.randomUUID().toString()

/** Use a stable business ID. Only pass labels suitable for public display. */
data class Resource(val type: String, val id: String, val label: String? = null) {
    internal fun json(primary: Boolean = true): JSONObject? {
        if (!type.matches(namePattern) || !id.matches(idPattern)) return null
        return JSONObject().put("type", type).put("id", id).apply {
            if (primary && label != null && label.matches(title)) put("label", label)
        }
    }
}

private val signaturePattern = Regex("[A-Za-z0-9_-]{86}")

/** The signature is issued by your backend for this installation and source. */
data class IdentityProof(val id: String, val expires: Long, val signature: String) {
    internal val valid get() = id.matches(idPattern) && expires > 0 && signature.matches(signaturePattern)
    internal fun json(): JSONObject = JSONObject().put("id", id).put("expires", expires).put("signature", signature)
}

internal fun dimensions(values: Map<String, Any>): JSONObject? {
    if (values.size > 24) return null
    val result = JSONObject()
    for ((key, value) in values) {
        if (!key.matches(namePattern)) return null
        when (value) {
            is String -> if (!value.matches(scalar)) return null
            is Number -> if (value.toDouble() !in -1e12..1e12) return null
            is Boolean -> Unit
            else -> return null
        }
        result.put(key, value)
    }
    return result
}

internal data class Screen(val resource: Resource, val refs: Map<String, Resource>)

internal fun event(
    name: String,
    at: Long,
    view: String? = null,
    resource: Resource? = null,
    properties: JSONObject? = null,
    refs: Map<String, Resource> = emptyMap(),
    diagnostic: JSONObject? = null,
    id: String = uuid()
): JSONObject {
    val value = JSONObject().put("event_id", id).put("event", name).put("at", at)
    view?.let { value.put("view_id", it) }
    resource?.json()?.let { value.put("resource", it) }
    properties?.let { value.put("properties", it) }
    diagnostic?.let { value.put("diagnostic", it) }
    if (refs.isNotEmpty()) {
        val related = JSONObject()
        for ((key, target) in refs) {
            if (related.length() == 12) break
            if (key.matches(namePattern)) target.json(false)?.let { related.put(key, it) }
        }
        if (related.length() > 0) value.put("refs", related)
    }
    return value
}

internal fun throwableInfo(error: Throwable, mechanism: String, code: String? = null): JSONObject {
    val frames = JSONArray()
    for (frame in error.stackTrace.take(32)) {
        val symbol = frame.className + "." + frame.methodName
        val file = frame.fileName
        val row = JSONObject()
        if (symbol.matches(symbolName)) row.put("symbol", symbol)
        if (file != null && file.matches(fileName)) row.put("file", file)
        if (row.length() == 0) continue
        if (frame.lineNumber > 0) row.put("line", frame.lineNumber)
        frames.put(row)
    }
    val name = error.javaClass.name.takeIf { it.matches(exception) } ?: "Throwable"
    return JSONObject().put("mechanism", mechanism).put("name", name).put("frames", frames).apply {
        if (code != null && code.matches(namePattern)) put("code", code)
    }
}
