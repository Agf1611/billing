package id.web.sickas.pelanggan

import id.web.sickas.pelanggan.data.CustomerProfile
import com.onesignal.OneSignal
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

object PushBridge {
    fun identify(customer: CustomerProfile) {
        if (BuildConfig.ONESIGNAL_APP_ID.isBlank() || customer.id <= 0) return
        try {
            OneSignal.login("customer-${customer.id}")
            OneSignal.User.addTag("role", "customer")
            OneSignal.User.addTag("customer_code", customer.customerCode)
            CoroutineScope(Dispatchers.Main.immediate).launch {
                runCatching { OneSignal.Notifications.requestPermission(false) }
            }
        } catch (_: Exception) {
            // Push must not block invoice or support access when a device has no Play Services.
        }
    }

    fun logout() {
        if (BuildConfig.ONESIGNAL_APP_ID.isBlank()) return
        try { OneSignal.logout() } catch (_: Exception) { }
    }
}
