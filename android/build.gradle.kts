plugins {
    id("com.android.application") version "9.5.3"
}

android {
    namespace = "org.aurral.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "org.aurral.android"
        minSdk = 29
        targetSdk = 36
        // Android only installs a higher number over a lower one, across both channels. Minutes always rise.
        versionCode = (System.currentTimeMillis() / 60_000).toInt()
        versionName = System.getenv("AURRAL_VERSION") ?: "0.0.0-dev"
        val releases = System.getenv("AURRAL_RELEASES_URL")
            ?: "https://api.github.com/repos/lklynet/aurral/releases"
        buildConfigField("String", "RELEASES", "\"$releases\"")
        ndk { abiFilters += "arm64-v8a" }
    }

    val keystore = System.getenv("ANDROID_KEYSTORE")
    if (!keystore.isNullOrEmpty()) {
        signingConfigs.create("release") {
            storeFile = file(keystore)
            storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            keyAlias = "aurral"
            keyPassword = storePassword
        }
        buildTypes.getByName("release") { signingConfig = signingConfigs.getByName("release") }
    }

    buildFeatures { buildConfig = true }

    // scripts/build.ts stages the server, its programs and the web app here.
    sourceSets["main"].jniLibs.directories += "stage/generated/jniLibs"
    sourceSets["main"].assets.directories += "stage/generated/assets"
    androidResources { noCompress += "zip" }

    // The programs are run by path, so they have to be unpacked at install.
    packaging {
        jniLibs {
            useLegacyPackaging = true
            keepDebugSymbols += "**/*.so"
        }
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.18.0")
}
