package ai.openclaw.app.chat

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@OptIn(ExperimentalCoroutinesApi::class)
class ChatControllerReceivedHistoryTest {
  private val chat = "agent:main:one"
  private val other = "agent:main:two"

  private inner class Gateway(
    val namesKnownMessages: Boolean = true,
  ) {
    val messages = mutableMapOf(chat to listOf("a", "b"), other to listOf("x"))
    val sentInFull = mutableListOf<List<String>>()
    var wrongPosition = false

    fun history(raw: String): String {
      val request = chatControllerTestJson.parseToJsonElement(raw).jsonObject
      val listed = request["knownState"]?.jsonObject?.getValue("messages")
      val known = listed?.jsonArray?.map { it.jsonPrimitive.content }
      check(known == null || namesKnownMessages)
      val ids = messages.getValue(request.getValue("sessionKey").jsonPrimitive.content)
      sentInFull += ids.filter { known == null || it !in known }
      val rows =
        ids.map { id ->
          val position = known?.indexOf(id) ?: -1
          if (position < 0) """{"role":"assistant","content":"$id","__openclaw":{"id":"${id.first()}"}}""" else "${if (wrongPosition) 99 else position}"
        }
      val revision = if (known == null) "" else ""","stateRevision":{"messages":[${ids.joinToString(",") { "\"$it\"" }}]}"""
      return """{"sessionId":"physical","messages":[${rows.joinToString(",")}]$revision}"""
    }
  }

  private fun TestScope.open(gateway: Gateway): ChatController {
    val controller =
      backgroundScope.createChatController(gatewayAdvertisesCapability = { it == "chat-history-known-messages" && gateway.namesKnownMessages }) { method, raw ->
        if (method == "chat.history") gateway.history(requireNotNull(raw)) else emptyChatGatewayResponse(method)
      }
    after { controller.load(chat) }
    return controller
  }

  private fun TestScope.after(action: () -> Unit) {
    action()
    runCurrent()
  }

  private fun ChatController.newMessage() = handleGatewayEvent("sessions.changed", """{"sessionKey":"$chat","agentId":"main","phase":"message"}""")

  private fun ChatController.shown() = messages.value.map { it.content.single().text }

  @Test
  fun receivedMessagesAreNotSentAgain() =
    runTest {
      val gateway = Gateway()
      val controller = open(gateway)
      assertEquals(listOf(listOf("a", "b")), gateway.sentInFull.distinct())

      gateway.messages[chat] = listOf("a", "b2", "c")
      gateway.sentInFull.clear()
      after { controller.newMessage() }
      assertEquals(listOf(listOf("b2", "c")), gateway.sentInFull)
      assertEquals(listOf("a", "b2", "c"), controller.shown())

      after { controller.load(other) }
      assertEquals(listOf("x"), controller.shown())
      for ((name, action) in listOf<Pair<String, () -> Unit>>(
        "reopened" to { controller.load(chat) },
        "reconnected" to {
          controller.onDisconnected("test")
          controller.refresh()
        },
      )) {
        gateway.sentInFull.clear()
        after(action)
        assertEquals(name, emptyList<String>(), gateway.sentInFull.also { check(it.isNotEmpty()) }.flatten())
        assertEquals(name, listOf("a", "b2", "c"), controller.shown())
      }
      gateway.sentInFull.clear()
      controller.clearGatewayCache("gateway") {}
      after { controller.newMessage() }
      assertEquals("after signing out", listOf("a", "b2", "c"), gateway.sentInFull.first())
    }

  @Test
  fun messagesAddedToAnOpenChatAreNotSentAgain() =
    runTest {
      val asked = mutableListOf<String>()
      val controller =
        backgroundScope.createChatController(gatewayAdvertisesCapability = { it == "chat-history-known-messages" }) { method, raw ->
          if (method != "chat.history") return@createChatController emptyChatGatewayResponse(method)
          val request = chatControllerTestJson.parseToJsonElement(requireNotNull(raw)).jsonObject
          val known = request.getValue("knownState").jsonObject.getValue("messages") as JsonArray
          if ("cursor" in request) {
            """{"kind":"delta","messages":[{"sessionKey":"$chat","agentId":"main","message":{"role":"assistant","content":"b","__openclaw":{"id":"b"}}}],"deltaCursor":"d2","sessionInfo":{"sessionId":"physical","activeLeafEntryId":"b"},"stateRevision":{"messages":["vb"]}}"""
          } else if (request.getValue("sessionKey").jsonPrimitive.content == other) {
            """{"sessionId":"other","messages":[]}"""
          } else if (known.isEmpty()) {
            """{"sessionId":"physical","messages":[{"role":"assistant","content":"a","__openclaw":{"id":"a"}}],"deltaCursor":"d1","stateRevision":{"messages":["va"]}}"""
          } else {
            asked += known.toString()
            """{"sessionId":"physical","messages":[${known.indices.joinToString()}],"deltaCursor":"d1","stateRevision":{"messages":$known}}"""
          }
        }
      after { controller.load(chat) }
      after { controller.newMessage() }
      assertEquals(listOf("a", "b"), controller.shown())

      asked.clear()
      after { controller.load(other) }
      after { controller.load(chat) }
      assertEquals("""["va","vb"]""", asked.first())
      assertEquals(listOf("a", "b"), controller.shown())
    }

  @Test
  fun unknownPositionLoadsTheWholePage() =
    runTest {
      val gateway = Gateway()
      val controller = open(gateway)
      gateway.wrongPosition = true
      for (sent in listOf(listOf(emptyList(), listOf("a", "b")), listOf(listOf("a", "b")))) {
        gateway.sentInFull.clear()
        after { controller.newMessage() }
        assertEquals(sent, gateway.sentInFull)
        assertEquals(listOf("a", "b"), controller.shown())
      }
    }

  @Test
  fun olderGatewayGetsThePlainRequest() =
    runTest {
      val gateway = Gateway(namesKnownMessages = false)
      val controller = open(gateway)
      after { controller.newMessage() }
      assertEquals(setOf(listOf("a", "b")), gateway.sentInFull.toSet())
      assertEquals(listOf("a", "b"), controller.shown())
    }
}
