package id.web.sickas.pelanggan

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import com.onesignal.OneSignal

class CustomerApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        createCustomerNotificationChannels()
        if (BuildConfig.ONESIGNAL_APP_ID.isNotBlank()) {
            OneSignal.initWithContext(this, BuildConfig.ONESIGNAL_APP_ID)
        }
    }

    private fun createCustomerNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val notificationManager = getSystemService(NotificationManager::class.java)
        val soundUri = Uri.parse("android.resource://$packageName/${R.raw.notif_sickas}")
        val audioAttributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()

        val preferences = getSharedPreferences(CHANNEL_PREFERENCES, MODE_PRIVATE)
        if (preferences.getInt(CHANNEL_VERSION_KEY, 0) < CHANNEL_VERSION) {
            notificationManager.deleteNotificationChannel(LEGACY_CUSTOMER_NOTIFICATION_CHANNEL_ID)
            notificationManager.deleteNotificationChannel(ONESIGNAL_FALLBACK_CHANNEL_ID)
            preferences.edit().putInt(CHANNEL_VERSION_KEY, CHANNEL_VERSION).apply()
        }

        notificationManager.createNotificationChannel(
            buildChannel(
                CUSTOMER_NOTIFICATION_CHANNEL_ID,
                "Notifikasi SICKAS",
                "Tagihan, pembayaran, pengumuman, dan informasi layanan pelanggan",
                soundUri,
                audioAttributes
            )
        )

        // OneSignal dashboard tests without an explicit category use this fallback ID.
        notificationManager.createNotificationChannel(
            buildChannel(
                ONESIGNAL_FALLBACK_CHANNEL_ID,
                "Notifikasi SICKAS",
                "Notifikasi umum aplikasi pelanggan SICKAS",
                soundUri,
                audioAttributes
            )
        )
    }

    private fun buildChannel(
        id: String,
        name: String,
        channelDescription: String,
        soundUri: Uri,
        audioAttributes: AudioAttributes
    ): NotificationChannel {
        return NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH).apply {
            description = channelDescription
            enableVibration(true)
            setShowBadge(true)
            setSound(soundUri, audioAttributes)
        }
    }

    companion object {
        const val CUSTOMER_NOTIFICATION_CHANNEL_ID = "sickas_customer_alerts_v2"
        private const val LEGACY_CUSTOMER_NOTIFICATION_CHANNEL_ID = "sickas_customer_alerts_v1"
        private const val ONESIGNAL_FALLBACK_CHANNEL_ID = "fcm_fallback_notification_channel"
        private const val CHANNEL_PREFERENCES = "sickas_notification_channels"
        private const val CHANNEL_VERSION_KEY = "version"
        private const val CHANNEL_VERSION = 2
    }
}
