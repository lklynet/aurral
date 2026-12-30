# Aurral for Android

A prototype. It runs the whole Aurral server on the phone and shows the web app in a WebView, the way Aurral Desktop does in Electron. The web app talks to it through the same `window.aurralDesktop` bridge (`lib/desktop.ts`), with `platform: "android"`.

## Build

Needs Linux x64, JDK 21, and the Android SDK with `platforms;android-36` and an NDK.

```sh
JAVA_HOME=… ANDROID_HOME=~/Android/Sdk node android/scripts/build.ts
```

The APK lands in `android/release/`. It runs on arm64 phones with Android 10 or later.

## How it fits together

- Android only runs programs that ship as native libraries, so Node, Python, FFmpeg and yt-dlp are `lib*.so` files. `ServerFiles` links them to their usual names. Everything else is in `runtime.zip`, unpacked on first start.
- Node and Python come from Termux. FFmpeg, better-sqlite3 and bcrypt are built with the NDK. sharp uses its WebAssembly build.
- `LocalServer` runs the server on `127.0.0.1:2875`.
- `BackgroundService` is Desktop's tray. Android pauses apps nobody is looking at, so it keeps the server running, and starts it after a restart when asked to.
- `SignIn` opens the browser as a tab over the app and waits for it on a loopback address, like Desktop.
- `TextPainter` draws the titles on generated playlist covers, because sharp's WebAssembly build has no text engine. The server asks for each line over a private socket (`AURRAL_TEXT_SOCKET`).
- `PlaybackService` keeps the web player alive with the screen off and owns the lock screen controls.

## Releases

`android.yml` builds the APK for every nightly and stable release, and `desktop-publish.yml` attaches it next to the Desktop builds. `Updates` finds it there through the GitHub API and hands it to Android's installer.

Android only updates an app signed with the same key, so losing the key means everyone has to reinstall and set up again. The key is in the `ANDROID_KEYSTORE` and `ANDROID_KEYSTORE_PASSWORD` secrets, and the build checks its certificate against `signing-certificate.sha256`. Builds without `ANDROID_KEYSTORE` use your own debug key.

## Not done yet

- Updating yt-dlp without updating the app.
- Soulseek.
