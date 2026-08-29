package id.web.sickas.pelanggan.ui

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import id.web.sickas.pelanggan.R
import id.web.sickas.pelanggan.data.ApiClient
import id.web.sickas.pelanggan.data.AppSession
import id.web.sickas.pelanggan.data.OtpRequest
import kotlinx.coroutines.launch

class LoginActivity : AppCompatActivity() {
    private lateinit var session: AppSession
    private lateinit var loginInput: EditText
    private lateinit var requestButton: View
    private lateinit var subtitle: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        session = AppSession(this)
        if (session.isLoggedIn()) {
            openMain()
            return
        }
        setContentView(R.layout.activity_login)
        loginInput = findViewById(R.id.loginIdInput)
        requestButton = findViewById(R.id.requestOtpButton)
        subtitle = findViewById(R.id.loginSubtitle)
        findViewById<View>(R.id.serverSettingsLink).setOnClickListener { showServerEditor() }
        requestButton.setOnClickListener { requestOtp() }
        loadBrand()
    }

    private fun loadBrand() {
        lifecycleScope.launch {
            try {
                val result = ApiClient.api(this@LoginActivity).getConfig()
                if (result.ok && result.data != null) {
                    subtitle.text = "Masuk ke ${result.data.companyName} untuk melihat layanan dan tagihan Anda"
                }
            } catch (_: Exception) {
                subtitle.text = "Pastikan alamat server dan koneksi internet tersedia"
            }
        }
    }

    private fun requestOtp() {
        val loginId = loginInput.text?.toString()?.trim().orEmpty()
        if (loginId.isBlank()) {
            loginInput.error = "Isi ID pelanggan atau nomor WhatsApp"
            return
        }
        requestButton.isEnabled = false
        lifecycleScope.launch {
            try {
                val result = ApiClient.api(this@LoginActivity).requestOtp(OtpRequest(loginId, session.deviceId()))
                if (!result.ok || result.data == null) throw IllegalStateException(result.error ?: "Kode OTP gagal dikirim.")
                startActivity(Intent(this@LoginActivity, OtpActivity::class.java).apply {
                    putExtra(OtpActivity.EXTRA_LOGIN_ID, loginId)
                    putExtra(OtpActivity.EXTRA_PHONE_HINT, result.data.phoneHint)
                })
            } catch (error: Exception) {
                Toast.makeText(this@LoginActivity, error.message ?: "Tidak dapat menghubungi server.", Toast.LENGTH_LONG).show()
            } finally {
                requestButton.isEnabled = true
            }
        }
    }

    private fun showServerEditor() {
        val input = EditText(this).apply {
            setText(session.baseUrl())
            hint = "https://pay.sickas.web.id/"
            setSingleLine(true)
            setPadding(48, 20, 48, 20)
        }
        AlertDialog.Builder(this)
            .setTitle("Alamat Server")
            .setView(input)
            .setNegativeButton("Batal", null)
            .setPositiveButton("Simpan") { _, _ ->
                val value = input.text?.toString()?.trim().orEmpty()
                if (value.isNotBlank()) {
                    session.setBaseUrl(value)
                    loadBrand()
                }
            }
            .show()
    }

    private fun openMain() {
        startActivity(Intent(this, MainActivity::class.java))
        finish()
    }
}
