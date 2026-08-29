package id.web.sickas.pelanggan.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.google.android.material.button.MaterialButton
import id.web.sickas.pelanggan.BuildConfig
import id.web.sickas.pelanggan.PushBridge
import id.web.sickas.pelanggan.R
import id.web.sickas.pelanggan.data.ApiClient
import id.web.sickas.pelanggan.data.AppSession
import kotlinx.coroutines.launch
import retrofit2.HttpException

class MainActivity : AppCompatActivity() {
    private lateinit var session: AppSession
    private lateinit var webView: WebView
    private lateinit var loadingBar: View
    private lateinit var errorPanel: View
    private lateinit var errorText: TextView
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var bridgeRetries = 0
    private var isCreatingBridge = false
    private var isLoggingOut = false

    private val fileChooserLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = fileChooserCallback ?: return@registerForActivityResult
        callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
        fileChooserCallback = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        session = AppSession(this)
        if (!session.isLoggedIn()) {
            openLogin()
            return
        }

        setContentView(R.layout.activity_main)
        webView = findViewById(R.id.portalWebView)
        loadingBar = findViewById(R.id.loadingBar)
        errorPanel = findViewById(R.id.errorPanel)
        errorText = findViewById(R.id.errorText)
        findViewById<MaterialButton>(R.id.retryButton).setOnClickListener { loadPortal() }

        configureWebView()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    errorPanel.visibility == View.VISIBLE -> loadPortal()
                    webView.canGoBack() -> webView.goBack()
                    else -> moveTaskToBack(true)
                }
            }
        })
        loadPortal()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }
        webView.setBackgroundColor(getColor(R.color.mss_surface))
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            loadsImagesAutomatically = true
            useWideViewPort = true
            loadWithOverviewMode = false
            builtInZoomControls = false
            displayZoomControls = false
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            mediaPlaybackRequiresUserGesture = true
            userAgentString = "$userAgentString MSSCustomerApp/${BuildConfig.VERSION_NAME}"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) safeBrowsingEnabled = true
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                loadingBar.visibility = if (newProgress in 0..99) View.VISIBLE else View.GONE
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                if (filePathCallback == null || fileChooserParams == null) return false
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback
                return try {
                    fileChooserLauncher.launch(fileChooserParams.createIntent())
                    true
                } catch (_: Exception) {
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = null
                    false
                }
            }
        }
        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                if (isNativeLogoutUrl(url)) completeNativeLogout()
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (isNativeLogoutUrl(url)) return
                if (isCustomerLoginUrl(url) && session.isLoggedIn() && bridgeRetries < 2) {
                    bridgeRetries += 1
                    loadPortal()
                    return
                }
                if (!isCustomerLoginUrl(url)) bridgeRetries = 0
                showPortal()
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                if (isInternalUri(uri)) return false
                openExternal(uri)
                return true
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) showError(error?.description?.toString().orEmpty())
            }
        }
        webView.setDownloadListener { url, _, _, _, _ ->
            runCatching { openExternal(Uri.parse(url)) }
        }
    }

    private fun loadPortal() {
        if (isCreatingBridge || isLoggingOut) return
        isCreatingBridge = true
        loadingBar.visibility = View.VISIBLE
        errorPanel.visibility = View.GONE
        lifecycleScope.launch {
            try {
                val response = ApiClient.api(this@MainActivity).createWebSession()
                val data = response.data
                if (!response.ok || data == null || data.url.isBlank()) {
                    throw IllegalStateException(response.error ?: "Portal belum dapat dibuka.")
                }
                PushBridge.identify(data.customer)
                webView.visibility = View.VISIBLE
                webView.loadUrl(data.url)
            } catch (error: Exception) {
                if (error is HttpException && error.code() == 401) {
                    session.clearLogin()
                    PushBridge.logout()
                    openLogin()
                } else {
                    showError(error.message.orEmpty())
                }
            } finally {
                isCreatingBridge = false
            }
        }
    }

    private fun showPortal() {
        errorPanel.visibility = View.GONE
        webView.visibility = View.VISIBLE
        loadingBar.visibility = View.GONE
    }

    private fun showError(message: String) {
        webView.visibility = View.GONE
        loadingBar.visibility = View.GONE
        errorText.text = message.ifBlank { "Periksa koneksi internet lalu coba lagi." }
        errorPanel.visibility = View.VISIBLE
    }

    private fun isInternalUri(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme == "about" || scheme == "javascript") return true
        if (scheme != "http" && scheme != "https") return false
        val baseHost = Uri.parse(session.baseUrl()).host.orEmpty()
        return uri.host.equals(baseHost, ignoreCase = true)
    }

    private fun isCustomerLoginUrl(url: String?): Boolean {
        val uri = runCatching { Uri.parse(url.orEmpty()) }.getOrNull() ?: return false
        return uri.path?.trimEnd('/') == "/customer/login"
    }

    private fun isNativeLogoutUrl(url: String?): Boolean {
        val uri = runCatching { Uri.parse(url.orEmpty()) }.getOrNull() ?: return false
        return isCustomerLoginUrl(url) && uri.getQueryParameter("native_logout") == "1"
    }

    private fun openExternal(uri: Uri) {
        try {
            val intent = if (uri.scheme == "intent") Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
            else Intent(Intent.ACTION_VIEW, uri)
            startActivity(intent)
        } catch (_: Exception) {
            showError("Tautan tidak dapat dibuka di perangkat ini.")
        }
    }

    private fun completeNativeLogout() {
        if (isLoggingOut) return
        isLoggingOut = true
        webView.stopLoading()
        lifecycleScope.launch {
            runCatching { ApiClient.api(this@MainActivity).logout() }
            CookieManager.getInstance().removeAllCookies {
                CookieManager.getInstance().flush()
                session.clearLogin()
                PushBridge.logout()
                openLogin()
            }
        }
    }

    private fun openLogin() {
        startActivity(Intent(this, LoginActivity::class.java))
        finish()
    }

    override fun onDestroy() {
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        if (::webView.isInitialized) {
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }
}
