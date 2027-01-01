# Munora on Android

Munora ships as one codebase (`app/`) that runs as a Windows desktop app
(Electron) and as a native Android app (Capacitor). The same React UI runs in
both; only the storage and HTTP layers differ, and both are handled
automatically.

## What "100% local" means here

- All financial data is stored **on the device**, in a single JSON file in the
  app's private storage (`munora-data.json` via Capacitor Filesystem). No
  account, no server, no cloud sync.
- The previous save is kept beside it as `munora-data.json.bak`. A save writes
  the new file first and swaps it in afterwards, a damaged file is never copied
  over the backup and is kept under another name, and a save that was cut off is
  finished the next time the app starts. Settings, Your data, Erase all data
  removes all of these files and everything cached from the market-data feeds.
- The app works **fully offline**. Every page, chart, import, and calculation is
  local. The network is used only for public market data (prices for holdings and
  the markets strip, mutual-fund NAVs, exchange rates, World Bank indicators), the
  release check if you turn it on, and the AI provider you set up with your own
  key. On mobile these go through the native HTTP stack (`CapacitorHttp`), so
  there are no browser CORS limits.
- Android does not back the app up to the cloud or copy it to a new phone: the
  manifest sets `allowBackup="false"` and `res/xml/data_extraction_rules.xml`
  excludes everything from both. To move, use Settings, Your data, Download all
  my data on the old phone and Restore from a file on the new one. The download
  is saved to `Documents/Munora/`, where the Files app shows it.

## Prerequisites

- Node 20+ and the repo installed: `cd app && npm install`
- Android: Android Studio (SDK + platform tools) and JDK 21.

## Android

The Android project already exists at `app/android` (created with `npx cap add
android`) and is branded with the Munora icon and splash.

```bash
cd app
npm run cap:android      # builds the web bundle, syncs, and opens Android Studio
```

Then in Android Studio press Run to install on a device/emulator, or build an
APK/AAB from Build, Build Bundle(s) / APK(s).

Command-line debug APK (no Android Studio UI):

```bash
cd app && npm run build && npx cap sync android
cd android && ./gradlew assembleDebug
# output: android/app/build/outputs/apk/debug/app-debug.apk
```

Release build (signed): `./gradlew assembleRelease` (APK) or `bundleRelease` (AAB
for the Play Store). Signing reads `android/key.properties`, which points at the
release keystore; both are git-ignored and must be kept, because an update only
installs over a copy signed with the same key. Without that file the build falls
back to debug signing. See [RELEASING.md](RELEASING.md).

The APK's version comes from `app/package.json`, so there is nothing to edit in
`build.gradle` for a release.

## Updating the app after code changes

```bash
npm run cap:sync     # rebuild web + copy into android/
```

Then rebuild in Android Studio. During development you can also point the
native app at the Vite dev server by setting `server.url` in
`capacitor.config.ts`, but the default (bundled `dist/`) is what keeps it offline.

## Branding assets

`npm run mobile:assets` regenerates Android launcher icons and splash screens
from `build/icon.svg`. Source images land in `app/assets/`.

## Changing your AI API key on mobile

Settings, AI model for import: pick a provider, tap Auto-pick best to choose a
model, paste your key (show/hide with the eye, Clear to remove), then Test. Keys
are stored only in the on-device data file.
