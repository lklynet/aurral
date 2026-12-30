package org.aurral.android

import android.app.Application

class AurralApp : Application() {
    val server by lazy { LocalServer(this) }
    val updates by lazy { Updates(this) }

    override fun onCreate() {
        super.onCreate()
        if (server.settings.getBoolean("runServer", false)) server.start()
    }
}
