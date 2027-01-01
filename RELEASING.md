# Shipping a new version of Munora

How a new build reaches users, and why their data survives it.

---

## The short version

1. Bump the version in `app/package.json`. The Windows installer and the Android APK
   both take their version from there.
2. Build the Windows installer and the Android APK.
3. Publish a GitHub release tagged `v<version>` with both files attached.
4. Users press **Check now** in Settings, or get told on launch if they opted in, and
   download the installer. They install it over the old one and everything is still
   there.

---

## Why user data survives an upgrade

This is the part worth being confident about.

**Desktop.** The data file lives in the operating system's user-data directory, keyed on
the product name:

```
%APPDATA%\Munora\munora-data.json      (plus munora-data.json.bak)
```

That is **not** inside the installed program, so replacing the program leaves it alone.
Installing 0.2.0 over 0.1.0 keeps every account, transaction, goal and setting. API keys
and passwords inside that file are encrypted with the Windows account, and stay readable
to the same user after the upgrade.

Two things would break that, so do not change them casually:

- `build.productName` in `app/package.json` (currently `Munora`) decides the folder
  name. Rename it and the new version looks at an empty folder.
- `build.appId` (`com.munora.app`) identifies the app to Windows for
  install/upgrade. Keep it stable so a new version replaces the old one instead of
  installing alongside it.

**Android.** Installing a newer APK with the same `appId` and a **matching signing key**
upgrades in place and keeps the app's private storage. A debug-signed APK cannot upgrade
a release-signed install (and vice versa): Android refuses the install.

Release signing is set up: a git-ignored keystore under `app/android/app/`, with its path
and credentials recorded in `app/android/key.properties`. Both are git-ignored. **Back them up somewhere safe and
never change them.** Every future release must be signed with this same keystore, or
existing users cannot update in place (they would have to uninstall, which erases their
on-device data). If you ever lose it, that is unrecoverable for installed users. To build
a signed APK, `./gradlew assembleRelease` (the Gradle config picks up `key.properties`
automatically; without it, builds fall back to debug signing).

Android never copies the data file anywhere on its own: the app is excluded from cloud
backup and from phone-to-phone transfer (`allowBackup="false"` plus
`res/xml/data_extraction_rules.xml`). A new phone is set up with **Download all my data**
on the old one and **Restore from a file** on the new one. On Android the download is
written to `Documents/Munora/`, where the Files app shows it.

**Schema changes.** If the store shape changes, raise `CURRENT_SCHEMA` in
`app/src/lib/migrate.ts` and add the upgrade step. `migrate()` runs on load and on every
restore, so old files and old backups are brought forward automatically.

---

## Cutting a release

### 1. Version

```bash
cd app
npm version 0.2.0 --no-git-tag-version
```

The renderer reads this at build time (`__APP_VERSION__`), so Settings shows it and the
update check compares against it. The Android build reads the same file: `versionName` is
the version and `versionCode` is derived from it (0.2.3 becomes 203, 1.4.0 becomes 10400),
so the code rises with every release without anyone editing `build.gradle`.

### 2. Sanity checks

```bash
cd app
npm run typecheck
npm test                  # unit tests, once in each of three time zones
npm run check:feeds       # one real request to every market-data feed (needs a connection)
npm run smoke:electron    # builds, then boots the real app in a throwaway data folder
npm run journey           # builds, then uses the real app the way a person would
npm audit --omit=dev      # should report 0 vulnerabilities
```

`check:feeds` exists because the price, fund and exchange-rate feeds belong to other
people. If one changes its reply or goes away, this says which before users find out.
`smoke:electron` checks that the window is sandboxed, that the content security policy
is in force, that keys and passwords reach the disk encrypted, that a damaged data file
falls back to its backup copy, that the outbound-request proxy refuses anything but
plain web addresses, that the app's own file server answers for one host and for
nothing outside the bundle, and that the window cannot be taken to another address.
`journey` starts the app four times. On one empty data folder it picks "Start with my
own data", which has to open Quick setup, types an account, then opens the folder again
and erases everything through Settings: no data file may be left, and nothing of the
app in the page's own storage. On a second folder it picks the demo household, opens
every page, enters an account and a recurring investment on Quick setup, adds a
transaction, closes the window inside the save delay and reads the data file to confirm
all of it was written. It then starts the app again, finds the transaction in the list,
and checks that a second copy started on the same data steps aside without writing.

The phone's storage code cannot be run without a phone, so `npm test` runs it against an
in-memory folder that behaves the way the file plugin's Android library does
(`tests/fakes/capacitor-filesystem.ts`): a save cut off at any step, a damaged file, a
fresh start and an erase. That proves the logic. It does not replace opening the APK on
a device before a release.

`npm audit --omit=dev` looks only at what ships: the mail library the desktop app loads
at run time. Everything else is bundled by the build, so it sits in `devDependencies`
and stays out of the installer. Advisories that remain in a full `npm audit` are in
the tools that build the installer.

### 3. Build the artefacts

Windows installer (NSIS), written to `app/release/`:

```bash
cd app
npm run dist
```

Android APK:

```bash
cd app
npm run build
npx cap sync android
cd android && ./gradlew assembleDebug      # or assembleRelease when signing
```

### 4. Publish

Either attach the files to a release by hand at
`https://github.com/<owner>/<repo>/releases/new`, or let electron-builder do it:

```bash
cd app
set GH_TOKEN=<a token with repo scope>
npm run release
```

Requirements for the in-app check to find it:

- The tag is the version, conventionally `v0.2.0`. A leading `v` is fine, the app strips it.
- The release is **published**, not a draft. Drafts are invisible to the API.
- The Windows installer ends in `.exe` (or `.msi`) and the Android build in `.apk`, so
  the app can offer the right one. If neither is present it links to the release page
  instead of guessing.

Write the release notes for users, not for git: they are shown verbatim in Settings.

---

## What the in-app check does

Set **Settings → Updates → Release repository** to `owner/repo`.

- **Check now** requests `https://api.github.com/repos/<owner>/<repo>/releases/latest`
  and nothing else. No financial data is sent. It is off by default; automatic checking
  on launch is opt-in.
- If the release tag is newer than the running version, the app shows the notes and a
  download button for the matching installer, plus a **Skip this version** option.
- Public repositories need no token. GitHub rate-limits unauthenticated requests per IP,
  which a once-per-launch check will not come close to.

The app does **not** silently download or self-install. That needs code signing to avoid
Windows SmartScreen warnings, and silent replacement of a finance app is a bigger promise
than is warranted here. `electron-updater` can be added later; the `publish` config in
`package.json` already points at GitHub, so the feed would be in the right place.

---

## Moving a user between machines

Upgrades keep data automatically, but moving computers does not. In **Settings → Your
data**:

- **Download all my data** writes a single JSON file containing every account,
  transaction, category, person, property, goal and rule, wrapped in a header recording
  the app version, schema version, date and item counts. It leaves out the AI key,
  mailbox password and statement passwords, because a backup file travels.
- **Moving to a new machine?** offers the same download **including** those secrets, for
  a one-step move. Delete the file once the new machine is set up.
- **Restore from a file** reads either form, migrates old schemas, shows what is in the
  file, and asks before replacing anything.

The same file moves data between desktop and mobile in either direction.

---

## Release checklist

- [ ] Version bumped in `app/package.json`
- [ ] `npm run typecheck`, `npm test`, `npm run smoke:electron`, `npm run journey` all pass
- [ ] `npm run check:feeds` passes, or each failure is understood
- [ ] `npm audit --omit=dev` reports 0 vulnerabilities
- [ ] `CURRENT_SCHEMA` raised and a migration added, if the store shape changed
- [ ] `productName` and `appId` unchanged
- [ ] Installer and APK built
- [ ] Release published (not draft), tagged `v<version>`, both files attached
- [ ] Notes written for users
- [ ] Verified: install over the previous version and confirm the data is still there
