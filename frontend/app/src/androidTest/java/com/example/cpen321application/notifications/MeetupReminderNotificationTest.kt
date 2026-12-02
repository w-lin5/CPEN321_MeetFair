package com.example.cpen321application.notifications

import android.app.NotificationManager
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import com.example.cpen321application.model.Meetup
import com.example.cpen321application.model.MeetupStatus
import com.example.cpen321application.model.PlaceCandidate
import org.junit.Assert.*
import org.junit.Test

class MeetupReminderNotificationTest {
    @Test fun systemNotificationHasMeetupContentAndCanBeCancelled() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        if (Build.VERSION.SDK_INT >= 33) {
            ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(
                "pm grant ${context.packageName} android.permission.POST_NOTIFICATIONS")).use { it.readBytes() }
        }
        val reminders = MeetupReminders(context)
        val id = "notification-instrumentation-test"
        val meetup = Meetup(id, "group", "organizer", "Reminder test", "2030-01-01T12:00:00Z",
            MeetupStatus.FINALIZED, emptyList(), PlaceCandidate("place", "Cafe", "", 49.0, -123.0))
        val manager = context.getSystemService(NotificationManager::class.java)
        assertTrue("MeetFair notifications must be enabled for this test", manager.areNotificationsEnabled())
        try {
            reminders.show(meetup)
            // Both posting and cancellation are processed asynchronously by Android.
            awaitNotificationState("Meetup reminder was not posted") {
                manager.activeNotifications.any { it.tag == id }
            }
            val posted = manager.activeNotifications.single { it.tag == id }.notification
            assertEquals("Time for Reminder test", posted.extras.getString("android.title"))
            assertTrue(posted.extras.getCharSequence("android.bigText").toString().contains("I am leaving"))
            assertNotNull(posted.contentIntent)
            reminders.cancel(id)
            awaitNotificationState("Meetup reminder was not removed") {
                manager.activeNotifications.none { it.tag == id }
            }
        } finally { reminders.cancel(id) }
    }

    private fun awaitNotificationState(message: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 3_000
        while (!condition() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
        assertTrue(message, condition())
    }
}
