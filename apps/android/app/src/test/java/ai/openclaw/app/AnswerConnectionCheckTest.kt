package ai.openclaw.app

import ai.openclaw.app.chat.ChatActiveRunPresentation
import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@OptIn(ExperimentalCoroutinesApi::class)
class AnswerConnectionCheckTest {
  @Test
  fun connectionIsCheckedOnlyWhileAnAnswerRunsOnScreen() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val prefs = SecurePrefs(app, app.getSharedPreferences("answer-check", Context.MODE_PRIVATE)).apply { setManualTls(false) }
      val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.Live, initialForeground = false, initialReconnectSuppressed = true)
      val gateway = NodeRuntimeGatewayTestFixture(runtime)
      val clock = TestCoroutineScheduler()
      val visible = ReflectionHelpers.getField<MutableStateFlow<Boolean>>(runtime, "_isForeground")
      val runs = ReflectionHelpers.getField<MutableStateFlow<ChatActiveRunPresentation>>(runtime.chat, "selectedActiveRunPresentationState")

      fun checks() = gateway.requests.count { it.method == "health.ping" }

      suspend fun assertChecksEveryFiveSeconds(
        name: String,
        expected: Int,
      ) = repeat(4) {
        val before = checks()
        clock.advanceTimeBy(5_000)
        clock.runCurrent()
        gateway.await { checks() >= before + expected }
        gateway.awaitWire()
        assertEquals(name, before + expected, checks())
      }

      gateway.connect(methods = setOf("health.ping"))
      val watch = CoroutineScope(StandardTestDispatcher(clock)).launch { runtime.checkConnectionWhileAnswerRuns() }
      try {
        visible.value = true
        assertChecksEveryFiveSeconds("idle", 0)
        runs.value = ChatActiveRunPresentation(count = 1)
        assertChecksEveryFiveSeconds("answer on screen", 1)
        visible.value = false
        assertChecksEveryFiveSeconds("in the background", 0)
      } finally {
        watch.cancel()
        clock.runCurrent()
        gateway.close()
      }
    }
}
