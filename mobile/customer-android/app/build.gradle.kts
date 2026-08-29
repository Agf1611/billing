plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val oneSignalAppId = providers.gradleProperty("ONESIGNAL_APP_ID")
    .orElse("e36131b3-8012-4ade-baec-f73c7034ada2")
    .get()

android {
    namespace = "id.web.sickas.pelanggan"
    compileSdk = 35

    defaultConfig {
        applicationId = "id.web.sickas.pelanggan"
        minSdk = 23
        targetSdk = 35
        versionCode = 5
        versionName = "1.2.2"

        buildConfigField("String", "ONESIGNAL_APP_ID", "\"$oneSignalAppId\"")
    }

    buildFeatures {
        buildConfig = true
        viewBinding = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.10.0")
    implementation("androidx.fragment:fragment-ktx:1.8.6")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.8.7")
    implementation("androidx.security:security-crypto:1.1.0-alpha06")
    implementation("androidx.browser:browser:1.8.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("com.squareup.retrofit2:retrofit:2.11.0")
    implementation("com.squareup.retrofit2:converter-gson:2.11.0")
    implementation("com.squareup.okhttp3:logging-interceptor:4.12.0")
    implementation("com.onesignal:OneSignal:[5.6.1, 5.9.99]")
}
