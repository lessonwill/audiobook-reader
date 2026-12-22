# Leaf Reader for iOS

Open LeafReader.xcodeproj in Xcode and select the LeafReader scheme. This SwiftUI app uses Apple frameworks only. No JavaScript, local server, package manager or API key is needed. The deployment target supports iPhone and iPad starting with iOS 16.

## Run

For Simulator, choose an installed iPhone and press Run. For a physical device, select your development team under Signing & Capabilities and use a unique bundle identifier if necessary. Keep Background Modes > Audio enabled. Select the device and press Run. Deployed App Store or TestFlight builds require the appropriate Apple signing and distribution setup.

## Reading

Import an unencrypted TXT, EPUB, MOBI or AZW3 file from Files, or download an uploaded book using your existing read.lessonwill.xyz account. Book data and reading positions are stored locally. Signing in downloads the library index only. This app does not upload books, progress or bookmarks. The app restores the server-issued session cookie when the cloud library opens. Passwords are not stored. Sign out to clear the session on this device.

The default device voice uses installed speech resources. Microsoft voices send current and upcoming passages to read.lessonwill.xyz for speech synthesis. New imports use shorter opening passages. Playback starts with the first available clip and stages a second player against the audio device clock. The app prepares the current chapter in the background and can cache subsequent chapters when Play next chapter is enabled. End of chapter sleep prevents cross-chapter playback. Voice changes, jumps, pauses and interruptions invalidate pending playback. Automatic preparation is best effort; keep the app open when explicitly saving a full book.

Open Library > Audio cache, pick a book and voice, then select chapters or confirm Cache entire book. Select that voice in reading settings for offline playback. The cache job continues when navigating within the app. Keep the app active while caching. Stop preserves completed chapters; restarting skips those already available for that voice. New chapter tracks use mono AAC at 64 kbps in M4A, roughly 29 MB per hour plus container and index overhead. Existing CAF tracks remain readable. Temporary MP3s for each chapter are removed after assembly or cancellation. Audio in the system caches directory can be purged by iOS. Background audio, remote transport commands, playback speed, chapter navigation and sleep controls are available in the reader.

Audio cache shows the overall total and file sizes for all voices, including chapter indexes and saved MP3 passages. Choose Select chapters to delete for one or more chapters, or Clear book cache to remove all voices for the book. Stop active manual caching of that book first. Confirming pauses cloud playback of the affected book and keeps text, progress and the other books intact. Playback can generate new audio later. Shared legacy clips count once per book and are preserved for remaining owners. The overall total counts shared files only once, including retained audio from removed books. Clear all audio caches stops caching and cloud playback, removes all local narration files after confirmation, and preserves books, preferences, login and reading positions.

This edition is text focused. EPUB reads spine content. Kindle import supports unencrypted PalmDOC or uncompressed text, including the main KF8 flow. Image-only pages, DRM and HuffDic are not supported.

Cloud library supports individual books, multiple selection, and serial bulk download. Existing local books are skipped. The original site account retains its existing library.

Email registration is off until the Worker has a private REGISTRATION_MAILER service binding. The service receives POST /registration with email, code and expiresInMinutes, and must return a successful HTTP status only after accepting delivery. Do not log codes or mail payloads. The registration service enforces a ten-minute lifetime, a one-minute resend interval and five verification attempts. Each verified account receives a separate R2 library. No live email service is configured by this change.

## Automatic cleanup

In Library > Audio cache, enable Remove finished chapters and choose Keep per book. It is off by default. The initial retention is three distinct finished chapters per book, ordered by completion time. None removes a chapter after it finishes. Reducing retention can remove older audio immediately. Only completions observed while enabled count. Turning the switch off clears the local cleanup history without removing audio.

A successful finish at the end of a full track or its last passage records a chapter. Jumping forward or starting partway through an untracked chapter does not qualify until playback restarts from the beginning. Replaying or explicitly caching an old chapter removes it from the cleanup list. Cleanup covers all cached voices and leaves the book, progress and other books' shared audio intact. It defers while a manual cache job is running.

## Automatic prefetch

In Library > Audio cache, turn Cache upcoming chapters on or off and choose Chapters ahead (1–20, default 1). The setting is stored on this device. The current chapter is separate from this number. While a Microsoft voice is playing, the app prepares missing chapters in reading order and extends the window as playback advances. Repeated audio uses the existing cache for that voice. Manual downloads take priority.

Wi-Fi only is on by default and saved on this device. It applies to automatic preparation of both the current and upcoming chapters, including the next passage. When Wi-Fi is unavailable or iOS marks the connection as expensive, automatic downloads stop. They resume during playback when eligible Wi-Fi returns. Cached audio can still be staged offline. Playback of missing passages and manual downloads can use cellular data. Turn Wi-Fi only off to allow automatic downloads over cellular.

Disabling prefetch, switching off Play next chapter or setting End of chapter sleep limits preparation to the current chapter. Reducing the count cancels obsolete work without deleting audio already saved. Pausing, changing voice and jumping chapters also invalidate pending work. The window is protected from automatic cleanup. Explicit manual deletion is still available. iOS may suspend work when playback stops.
