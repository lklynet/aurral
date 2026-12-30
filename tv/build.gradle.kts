plugins {
    id("com.android.application") version "9.5.3"
}

android {
    namespace = "org.aurral.tv"
    compileSdk = 36

    defaultConfig {
        applicationId = "org.aurral.tv"
        minSdk = 26
        targetSdk = 36
        // Android only installs a higher number over a lower one, across both channels. Minutes always rise.
        versionCode = (System.currentTimeMillis() / 60_000).toInt()
        versionName = System.getenv("AURRAL_VERSION") ?: "0.0.0-dev"
        val releases = System.getenv("AURRAL_RELEASES_URL")
            ?: "https://api.github.com/repos/lklynet/aurral/releases"
        buildConfigField("String", "RELEASES", "\"$releases\"")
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

    // scripts/build.ts puts the web app here.
    sourceSets["main"].assets.directories += "stage/assets"
}

dependencies {
    implementation("androidx.webkit:webkit:1.18.0")
}
