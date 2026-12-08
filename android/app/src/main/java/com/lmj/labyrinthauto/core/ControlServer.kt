package com.lmj.labyrinthauto.core

import android.content.Context
import android.util.Log
import com.lmj.labyrinthauto.service.AutoForegroundService
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.URLDecoder
import kotlin.concurrent.thread

/**
 * ★本机只读控制接口（2026-12-07，配套 PC 端 `labyrinth_monitor/`）。
 *
 * 设计（详见 `labyrinth_monitor/docs/design.md`）：
 *  - **只绑 127.0.0.1**，PC 通过 `adb forward tcp:8799 tcp:8799` 访问；不开公网、不需要新权限；
 *  - 默认只读：`/health` `/snapshot` `/events` `/config`；
 *  - 写操作只有白名单：`PUT /config`（跑动中拒绝）、`POST /cmd`（目前只允许 stop）；
 *  - **关掉开关 = 不创建任何 socket**，跑批行为与没有这个功能时完全一致。
 *
 * 为什么不用 Ktor/NanoHTTPD：APK 现在不到 2MB，为四个端点引框架不划算；
 * 这里只处理"一行请求行 + 头 + 可选 JSON body"，够用且没有依赖。
 */
object ControlServer {

    private const val TAG = "LabAuto"
    private const val PROTOCOL = 1
    private const val MAX_HEADER_BYTES = 8 * 1024

    @Volatile
    private var server: ServerSocket? = null

    @Volatile
    private var appCtx: Context? = null

    @Volatile
    private var token: String = ""

    @Volatile
    var port: Int = 0
        private set

    /** 最近一次启动失败的原因（null = 正常）。UI/日志用得上，别静默失败。 */
    @Volatile
    var lastError: String? = null
        private set

    fun isRunning(): Boolean = server != null

    /**
     * 启动（幂等）。失败只记日志并置 [lastError]，**绝不抛出** —— 端口被占用不能影响跑批。
     * @return 是否处于运行状态
     */
    @Synchronized
    fun start(context: Context, port: Int, token: String = ""): Boolean {
        if (server != null) return true
        if (port !in 1024..65535) {
            lastError = "端口非法：$port"
            return false
        }
        return runCatching {
            // ★绑死 IPv4 回环：adb forward 的 `tcp:8799` 打的是设备 127.0.0.1，
            //   用 getLoopbackAddress() 在部分系统上会落到 ::1，forward 就连不上。
            val addr = InetAddress.getByName("127.0.0.1")
            val ss = ServerSocket()
            ss.reuseAddress = true
            ss.bind(InetSocketAddress(addr, port), 8)
            appCtx = context.applicationContext
            this.token = token
            this.port = port
            server = ss
            lastError = null
            thread(name = "lmj-control", isDaemon = true) { acceptLoop(ss) }
            AppState.addLog("PC 连接已开启：本机 127.0.0.1:$port（adb forward tcp:$port tcp:$port）")
            true
        }.getOrElse {
            lastError = it.message ?: it.javaClass.simpleName
            server = null
            AppState.addLog("PC 连接启动失败（$port）：$lastError —— 不影响运行")
            false
        }
    }

    @Synchronized
    fun stop() {
        val s = server ?: return
        server = null
        runCatching { s.close() }
        AppState.addLog("PC 连接已关闭")
    }

    private fun acceptLoop(ss: ServerSocket) {
        while (server === ss) {
            val socket = try {
                ss.accept()
            } catch (_: SocketException) {
                break   // close() 打断 accept，正常退出
            } catch (e: Exception) {
                Log.w(TAG, "control accept 异常：${e.message}")
                continue
            }
            thread(name = "lmj-control-conn", isDaemon = true) { handle(socket) }
        }
    }

    // ───────────────────────── HTTP 最小实现 ─────────────────────────

    private class Request(
        val method: String,
        val path: String,
        val query: Map<String, String>,
        val headers: Map<String, String>,
        val body: String,
    )

    private fun handle(socket: Socket) {
        socket.use { s ->
            runCatching {
                s.soTimeout = 5000
                val input = s.getInputStream()
                val output = s.getOutputStream()
                val req = parse(input) ?: return@runCatching
                route(req, output)
            }.onFailure {
                Log.w(TAG, "control 处理失败：${it.message}")
            }
        }
    }

    private fun parse(input: InputStream): Request? {
        val head = ByteArrayOutputStream()
        var matched = 0
        val tail = byteArrayOf('\r'.code.toByte(), '\n'.code.toByte(), '\r'.code.toByte(), '\n'.code.toByte())
        while (matched < 4) {
            val b = input.read()
            if (b < 0) return null
            head.write(b)
            matched = if (b.toByte() == tail[matched]) matched + 1 else if (b == '\r'.code) 1 else 0
            if (head.size() > MAX_HEADER_BYTES) return null
        }
        val lines = head.toString("ISO-8859-1").split("\r\n").filter { it.isNotEmpty() }
        if (lines.isEmpty()) return null
        val parts = lines[0].split(' ')
        if (parts.size < 2) return null
        val method = parts[0].uppercase()
        val target = parts[1]
        val path = target.substringBefore('?')
        val query = parseQuery(target.substringAfter('?', ""))
        val headers = LinkedHashMap<String, String>()
        for (i in 1 until lines.size) {
            val idx = lines[i].indexOf(':')
            if (idx <= 0) continue
            headers[lines[i].substring(0, idx).trim().lowercase()] = lines[i].substring(idx + 1).trim()
        }
        val len = headers["content-length"]?.toIntOrNull() ?: 0
        val body = if (len > 0) {
            val buf = ByteArray(len)
            var read = 0
            while (read < len) {
                val n = input.read(buf, read, len - read)
                if (n < 0) break
                read += n
            }
            String(buf, 0, read, Charsets.UTF_8)
        } else ""
        return Request(method, path, query, headers, body)
    }

    private fun parseQuery(q: String): Map<String, String> {
        if (q.isBlank()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (part in q.split('&')) {
            val k = part.substringBefore('=')
            val v = part.substringAfter('=', "")
            if (k.isNotBlank()) out[decode(k)] = decode(v)
        }
        return out
    }

    private fun decode(s: String): String = runCatching { URLDecoder.decode(s, "UTF-8") }.getOrDefault(s)

    private fun route(req: Request, output: OutputStream) {
        val ctx = appCtx ?: run {
            respond(output, 500, err("internal", "服务未初始化"))
            return
        }
        if (token.isNotBlank() && req.headers["x-lmj-token"] != token) {
            respond(output, 401, err("unauthorized", "缺少或错误的 X-LMJ-Token"))
            return
        }
        when {
            req.method == "GET" && req.path == "/health" -> respond(output, 200, health(ctx))
            req.method == "GET" && req.path == "/snapshot" -> respond(output, 200, RunTelemetry.snapshot(ctx))
            req.method == "GET" && req.path == "/events" -> {
                val since = req.query["since"]?.toLongOrNull() ?: 0L
                val limit = (req.query["limit"]?.toIntOrNull() ?: 200).coerceIn(1, 500)
                respond(output, 200, events(since, limit))
            }
            req.method == "GET" && req.path == "/config" -> respond(output, 200, RunTelemetry.configSnapshot(ctx))
            req.method == "PUT" && req.path == "/config" -> handleConfigPut(ctx, req, output)
            req.method == "POST" && req.path == "/cmd" -> handleCmd(ctx, req, output)
            else -> respond(output, 404, err("not_found", "未知路径：${req.method} ${req.path}"))
        }
    }

    private fun health(ctx: Context): JSONObject = JSONObject()
        .put("protocol", PROTOCOL)
        .put("ok", true)
        .put("versionName", com.lmj.labyrinthauto.BuildConfig.VERSION_NAME)
        .put("versionCode", com.lmj.labyrinthauto.BuildConfig.VERSION_CODE)
        .put("running", AppState.running.value)
        .put("port", port)
        .put("ts", System.currentTimeMillis())

    private fun events(since: Long, limit: Int): JSONObject {
        val page = RunTelemetry.logSince(since, limit)
        val arr = JSONArray()
        for (e in page.entries) {
            arr.put(JSONObject().put("seq", e.seq).put("ts", e.ts).put("line", e.line))
        }
        return JSONObject()
            .put("protocol", PROTOCOL)
            .put("seq", page.latest)
            .put("gap", page.gap)
            .put("events", arr)
    }

    /**
     * 写配置：**跑动中一律拒绝**（避免下一局读到半新半旧的一套参数）。
     * 只接受白名单字段，未知字段忽略（不报错，避免 PC 因版本差异整包失败）。
     */
    private fun handleConfigPut(ctx: Context, req: Request, output: OutputStream) {
        if (AppState.running.value) {
            respond(output, 409, err("busy", "正在运行，配置只在空闲时可写"))
            return
        }
        val current = RunTelemetry.configSnapshot(ctx)
        val body = runCatching { JSONObject(req.body) }.getOrNull()
            ?: run {
                respond(output, 400, err("bad_request", "body 不是 JSON"))
                return
            }
        val revision = body.optString("revision", "")
        if (revision.isNotEmpty() && revision != current.optString("revision")) {
            respond(
                output, 409,
                err("conflict", "revision 不一致（当前 ${current.optString("revision")}）"),
            )
            return
        }
        val c = body.optJSONObject("config") ?: run {
            respond(output, 400, err("bad_request", "缺少 config"))
            return
        }
        val cfg = com.lmj.labyrinthauto.reroll.RerollSettings.loadConfig(ctx).copy(
            difficulty = c.optInt("difficulty", current.optJSONObject("config")!!.optInt("difficulty"))
                .coerceIn(1, 5),
            guildId = c.optInt("guildId", current.optJSONObject("config")!!.optInt("guildId"))
                .coerceIn(1, com.lmj.labyrinthauto.reroll.RerollSettings.GUILD_MAX),
            judgeMode = c.optInt("judgeMode", current.optJSONObject("config")!!.optInt("judgeMode"))
                .coerceIn(0, 1),
            eventValue = c.optInt("eventValue", current.optJSONObject("config")!!.optInt("eventValue"))
                .coerceIn(0, 1000),
            maxValueGap = c.optInt("maxValueGap", current.optJSONObject("config")!!.optInt("maxValueGap"))
                .coerceIn(0, 1000),
            bossArea3 = c.optJSONArray("bossArea3")?.let(::toIntSet)
                ?: com.lmj.labyrinthauto.reroll.RerollSettings.loadConfig(ctx).bossArea3,
            bossArea5 = c.optJSONArray("bossArea5")?.let(::toIntSet)
                ?: com.lmj.labyrinthauto.reroll.RerollSettings.loadConfig(ctx).bossArea5,
        )
        com.lmj.labyrinthauto.reroll.RerollSettings.saveConfig(ctx, cfg)
        if (c.has("rerollMode")) {
            com.lmj.labyrinthauto.reroll.RerollSettings.saveRerollMode(
                ctx,
                c.optInt("rerollMode").coerceIn(0, 1),
            )
        }
        if (c.has("scoreChaseOn")) {
            com.lmj.labyrinthauto.reroll.RerollSettings.saveScoreChaseOn(ctx, c.optBoolean("scoreChaseOn"))
        }
        if (c.has("scoreChaseArea3SOn")) {
            com.lmj.labyrinthauto.reroll.RerollSettings.saveScoreChaseArea3SOn(
                ctx, c.optBoolean("scoreChaseArea3SOn"),
            )
        }
        if (c.has("scoreChaseArea3SMin")) {
            com.lmj.labyrinthauto.reroll.RerollSettings.saveScoreChaseArea3SMin(
                ctx, c.optInt("scoreChaseArea3SMin").coerceIn(40, 70),
            )
        }
        if (c.has("scoreChaseCeilingOn")) {
            com.lmj.labyrinthauto.reroll.RerollSettings.saveScoreChaseCeilingOn(
                ctx, c.optBoolean("scoreChaseCeilingOn"),
            )
        }
        val names = c.names()
        val keys = if (names == null) emptyList() else (0 until names.length()).mapNotNull { names.optString(it) }
        AppState.addLog("PC 端写入配置：${keys.joinToString(",")}")
        respond(output, 200, RunTelemetry.configSnapshot(ctx))
    }

    private fun toIntSet(arr: JSONArray): Set<Int> {
        val out = LinkedHashSet<Int>()
        for (i in 0 until arr.length()) out.add(arr.optInt(i))
        return out
    }

    /** 命令白名单（v1）：只允许停止。重启游戏/重进迷宫等 v2 再加，且必须先有幂等与结果查询。 */
    private fun handleCmd(ctx: Context, req: Request, output: OutputStream) {
        val body = runCatching { JSONObject(req.body) }.getOrNull()
        if (body == null) {
            respond(output, 400, err("bad_request", "body 不是 JSON"))
            return
        }
        when (val op = body.optString("op")) {
            "ping" -> respond(output, 200, JSONObject().put("protocol", PROTOCOL).put("accepted", true))
            "stop" -> {
                AutoForegroundService.send(ctx, AutoForegroundService.ACTION_STOP)
                AppState.addLog("PC 端下发停止")
                respond(output, 200, JSONObject().put("protocol", PROTOCOL).put("accepted", true))
            }
            else -> respond(output, 400, err("bad_request", "不支持的 op：$op"))
        }
    }

    private fun err(code: String, message: String): JSONObject = JSONObject()
        .put("protocol", PROTOCOL)
        .put("error", JSONObject().put("code", code).put("message", message))

    private fun respond(output: OutputStream, code: Int, json: JSONObject) {
        val body = json.toString().toByteArray(Charsets.UTF_8)
        val head = buildString {
            append("HTTP/1.1 ").append(code).append(' ').append(statusText(code)).append("\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ").append(body.size).append("\r\n")
            append("Cache-Control: no-store\r\n")
            append("Connection: close\r\n\r\n")
        }
        runCatching {
            output.write(head.toByteArray(Charsets.US_ASCII))
            output.write(body)
            output.flush()
        }
    }

    private fun statusText(code: Int): String = when (code) {
        200 -> "OK"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        404 -> "Not Found"
        409 -> "Conflict"
        else -> "Internal Server Error"
    }
}
