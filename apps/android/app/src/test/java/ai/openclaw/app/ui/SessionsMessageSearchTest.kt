package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import android.os.Looper
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.time.Duration
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
class SessionsMessageSearchTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun aWordFoundOnlyInAMessageListsItsChatUntilTheChatIsArchived() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val previousRuntime = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("message-search-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    var opened = 0
    val archived = AtomicBoolean()
    NativeStringResources.install(app)
    NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("en"))
    try {
      bindNodeRuntimeTestFixture(app, runtime)
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("message-search", model)
      model.enterScreenshotFixtureMode(AndroidScreenshotScene.Home)
      val original = ReflectionHelpers.getField<suspend (String, String?) -> String>(runtime.chat, "requestGateway")
      val request: suspend (String, String?) -> String = { method, params ->
        when {
          method == "sessions.search" && params.orEmpty().contains("\"ransom\"") -> {
            error("search timed out")
          }

          method == "sessions.search" && archived.get() -> {
            """{"results":[],"sessions":[]}"""
          }

          method == "sessions.search" -> {
            """{"archivedTranscriptsExcluded":3,"results":[{"sessionKey":"agent:main:photos","snippet":"safe from ransomware too"},
              {"sessionKey":"agent:main:named","snippet":"also in a message"}],
              "sessions":[{"key":"agent:main:photos","label":"Family photos","updatedAt":1},
              {"key":"agent:main:named","label":"About ransomware","updatedAt":1}]}"""
          }

          method == "sessions.list" && params.orEmpty().contains("ransom") -> {
            if (archived.get()) """{"sessions":[],"totalCount":0}""" else """{"sessions":[{"key":"agent:main:named","label":"About ransomware","updatedAt":1}],"totalCount":1}"""
          }

          else -> {
            original(method, params)
          }
        }
      }
      val boundRequest: suspend (String, String, String?) -> String = { _, method, params -> request(method, params) }
      ReflectionHelpers.setField(runtime.chat, "requestGateway", request)
      ReflectionHelpers.setField(runtime.chat, "requestGatewayForGateway", boundRequest)
      composeRule.setContent {
        if (mounted.value) {
          ClawDesignTheme { SessionsScreen(model, showSidebarButton = false, onOpenSidebar = {}, onOpenChat = { opened++ }) }
        }
      }

      fun awaitText(
        text: String,
        shown: Boolean = true,
      ) = composeRule.waitUntil("$text shown: $shown", 10_000) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
        composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() == shown
      }

      composeRule.onNode(hasSetTextAction()).performTextInput("ransom")
      awaitText("Some messages could not be searched yet. Try again shortly.")
      composeRule.onNodeWithText("About ransomware").assertExists()

      composeRule.onNode(hasSetTextAction()).performTextInput("ware")
      awaitText("Family photos")
      composeRule.onNodeWithText("About ransomware").assertExists()
      composeRule.onNodeWithText("also in a message").assertDoesNotExist()
      composeRule.onNodeWithText("safe from ransomware too").assertExists()
      composeRule.onNodeWithText("Some older chats were not searched.").assertExists()
      composeRule.onNodeWithText("Family photos").performClick()
      composeRule.runOnIdle { assertEquals(1, opened) }
      composeRule.waitUntil("chat selected", 10_000) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
        runtime.chat.sessionKey.value == "agent:main:photos"
      }

      archived.set(true)
      runtime.chat.handleGatewayEvent("sessions.changed", """{"reason":"archive","sessionKey":"agent:main:named"}""")
      awaitText("About ransomware", shown = false)
      awaitText("Family photos", shown = false)
      awaitText("No matching threads")
    } finally {
      try {
        composeRule.runOnIdle { mounted.value = false }
      } finally {
        models.clear()
        try {
          closeNodeRuntimeTestFixture(runtime)
        } finally {
          bindNodeRuntimeTestFixture(app, previousRuntime)
          NativeStringResources.setApplicationLocales(LocaleListCompat.getEmptyLocaleList())
        }
      }
    }
  }
}
