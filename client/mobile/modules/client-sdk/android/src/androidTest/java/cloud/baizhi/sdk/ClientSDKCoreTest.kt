package cloud.baizhi.sdk

import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.util.UUID

class ClientSDKCoreTest {
  @Test fun integrationUsesEmbeddedWasmAndRejectsClosedHandle() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val path = File(context.cacheDir, "sdk-test-${UUID.randomUUID()}.db")
    val handle = Core.open(path.path)
    assertTrue(handle != 0L)
    fun dispatch(frame: JSONObject): JSONArray = JSONArray(String(Core.dispatch(handle, frame.toString().toByteArray()), Charsets.UTF_8))
    fun call(id: Long, op: String, args: JSONObject): JSONArray = dispatch(JSONObject().put("t", "call").put("id", id).put("op", op).put("args", args))
    try {
      val started = call(1, "integrations.start", JSONObject().put("serverId", "test").put("serverUrl", "https://chat.test").put("userId", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
      assertEquals("reply", started.getJSONObject(0).getString("t"))
      val requested = call(2, "integrations.documents.open", JSONObject().put("integrationId", "magicdoc").put("resourceId", "document-1"))
      val io = requested.getJSONObject(0)
      assertEquals("integration", io.getString("op"))
      assertEquals("/documents/workspace", io.getJSONObject("args").getString("path"))
      val config = JSONObject().put("url", "https://docs.test/studio/").put("origins", JSONArray().put("https://docs.test")).put("identity_origin", "https://chat.test").put("integrations", JSONArray().put("magicdoc"))
      val reply = dispatch(JSONObject().put("t", "done").put("id", io.getLong("id")).put("value", config)).getJSONObject(0)
      assertEquals("https://docs.test/studio/docs/document-1", reply.getJSONObject("value").getString("url"))
      assertFalse(reply.toString().contains("Authorization"))
      // Native control commands execute the same embedded Rust state machine.
      // An unconfigured service must finish without native login or media.
      var frames = call(3, "integrations.meetings.control.start", JSONObject())
      val queue = java.util.ArrayDeque<JSONObject>()
      for (i in 0 until frames.length()) queue.add(frames.getJSONObject(i))
      var completed = false
      var reads = 0
      while (!queue.isEmpty()) {
        val frame = queue.removeFirst()
        when (frame.getString("t")) {
          "io" -> {
            assertEquals("integration", frame.getString("op"))
            assertEquals("/rtc/launch", frame.getJSONObject("args").getString("path"))
            reads++
            assertTrue(reads <= 2)
            frames = dispatch(JSONObject().put("t", "done").put("id", frame.getLong("id")).put("value", JSONObject().put("enabled", false).put("url", "")))
            for (i in 0 until frames.length()) queue.add(frames.getJSONObject(i))
          }
          "reply" -> {
            assertEquals(3L, frame.getLong("id"))
            assertFalse(frame.getJSONObject("value").getBoolean("enabled"))
            assertFalse(frame.getJSONObject("value").getBoolean("moduleEnabled"))
            completed = true
          }
        }
      }
      assertTrue(completed)
      val stop = call(4, "integrations.meetings.control.stop", JSONObject()).getJSONObject(0)
      assertEquals("meeting_media", stop.getString("op"))
      assertEquals("disconnect", stop.getJSONObject("args").getString("op"))
      val stopped = dispatch(JSONObject().put("t", "done").put("id", stop.getLong("id")).put("value", JSONObject.NULL))
      assertEquals(4L, stopped.getJSONObject(0).getLong("id"))
    } finally {
      Core.close(handle)
      path.delete()
    }
    assertEquals("fatal", JSONArray(String(Core.dispatch(handle, "{}".toByteArray()), Charsets.UTF_8)).getJSONObject(0).getString("t"))
  }
}
