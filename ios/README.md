# Leaf Reader for iOS

Open LeafReader.xcodeproj in Xcode and select the LeafReader scheme. This SwiftUI app uses Apple frameworks only. No JavaScript, local server, package manager or API key is needed. The deployment target supports iPhone and iPad starting with iOS 16.

## Run

For Simulator, choose an installed iPhone and press Run. For a physical device, select your development team under Signing & Capabilities and use a unique bundle identifier if necessary. Keep Background Modes > Audio enabled. Select the device and press Run. Deployed App Store or TestFlight builds require the appropriate Apple signing and distribution setup.

## Reading

Import an unencrypted TXT, EPUB, MOBI or AZW3 file from Files, or download an uploaded book using your existing read.lessonwill.xyz account. Book data and reading positions are stored locally. Signing in downloads the library index only. This app does not upload books, progress or bookmarks. The app restores the server-issued session cookie when the cloud library opens. Passwords are not stored. Sign out to clear the session on this device.

The default device voice uses installed speech resources. Microsoft voices send the current and upcoming passages to read.lessonwill.xyz for speech synthesis. Choose Cache chapter with a cloud voice to prepare offline audio before locking the screen. Audio in the system caches directory can be purged by iOS. Background audio, remote transport commands, playback speed, chapter navigation and sleep controls are available in the reader.

This edition is text focused. EPUB reads spine content. Kindle import supports unencrypted PalmDOC or uncompressed text, including the main KF8 flow. Image-only pages, DRM and HuffDic are not supported.

Cloud library supports individual books, multiple selection, and serial bulk download. Existing local books are skipped. The original site account retains its existing library.

Email registration is off until the Worker has a private REGISTRATION_MAILER service binding. The service receives POST /registration with email, code and expiresInMinutes, and must return a successful HTTP status only after accepting delivery. Do not log codes or mail payloads. The registration service enforces a ten-minute lifetime, a one-minute resend interval and five verification attempts. Each verified account receives a separate R2 library. No live email service is configured by this change.
