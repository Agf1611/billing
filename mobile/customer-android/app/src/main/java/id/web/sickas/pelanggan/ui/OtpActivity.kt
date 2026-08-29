package id.web.sickas.pelanggan.ui

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import id.web.sickas.pelanggan.PushBridge
import id.web.sickas.pelanggan.R
import id.web.sickas.pelanggan.data.ApiClient
import id.web.sickas.pelanggan.data.AppSession
import id.web.sickas.pelanggan.data.OtpVerifyRequest
import kotlinx.coroutines.launch

class OtpActivity : AppCompatActivity() {
    private lateinit var session: AppSession
    private lateinit var loginId: String
    private lateinit var otpInput: EditText
    private lateinit var verifyButton: View

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        session = AppSession(this)
        loginId = intent.getStringExtra(EXTRA_LOGIN_ID).orEmpty()
        if (loginId.isBlank()) {
            finish()
            return
        }
        setContentView(R.layout.activity_otp)
        otpInput = findViewById(R.id.otpInput)
        verifyButton = findViewById(R.id.verifyOtpButton)
        val phoneHint = intent.getStringExtra(EXTRA_PHONE_HINT).orEmpty()
        findViewById<TextView>(R.id.otpHint).text = "Masukkan kode yang dikirim ke WhatsApp $phoneHint"
        verifyButton.setOnClickListener { verifyOtp() }
    }

    private fun verifyOtp() {
        val otp = otpInput.text?.toString()?.trim().orEmpty()
        if (otp.length != 6) {
            otpInput.error = "Masukkan 6 angka"
            return
        }
        verifyButton.isEnabled = false
        lifecycleScope.launch {
            try {
                val result = ApiClient.api(this@OtpActivity).verifyOtp(
                    OtpVerifyRequest(
                        login_id = loginId,
                        otp = otp,
                        device_id = session.deviceId(),
                        device_name = "${Build.MANUFACTURER} ${Build.MODEL}".trim()
                    )
                )
                if (!result.ok || result.data == null || result.data.token.isBlank()) {
                    throw IllegalStateException(result.error ?: "Kode OTP tidak dapat diverifikasi.")
                }
                session.saveLogin(result.data.token, result.data.customer)
                PushBridge.identify(result.data.customer)
                startActivity(Intent(this@OtpActivity, MainActivity::class.java))
                finishAffinity()
            } catch (error: Exception) {
                Toast.makeText(this@OtpActivity, error.message ?: "Verifikasi gagal.", Toast.LENGTH_LONG).show()
            } finally {
                verifyButton.isEnabled = true
            }
        }
    }

    companion object {
        const val EXTRA_LOGIN_ID = "login_id"
        const val EXTRA_PHONE_HINT = "phone_hint"
    }
}
