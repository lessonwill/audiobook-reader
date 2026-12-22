import AVFoundation
import MediaPlayer
import SwiftUI

struct ShelfEntry: Codable, Identifiable {
    let id: String
    let title: String
    let chapters: Int
}

@MainActor
final class Playback: NSObject, ObservableObject, AVAudioPlayerDelegate, AVSpeechSynthesizerDelegate {
    @Published private(set) var shelf: [ShelfEntry] = []
    @Published private(set) var book: Book?
    @Published private(set) var position = Position()
    @Published private(set) var playing = false
    @Published private(set) var buffering = false
    @Published private(set) var preparing: String?
    @Published var message: String?
    @Published var rate = 1.0
    @Published var voice = "Device"
    @Published var sleep = 0
    @Published var autoNext = true
    @Published var importing = false

    static let voices = ["Device", "zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural", "zh-CN-YunjianNeural"]
    static let labels = ["On device", "Xiaoxiao", "Yunxi", "Yunjian"]
    private let defaults = UserDefaults.standard
    private let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    private let speech = AVSpeechSynthesizer()
    private var spoken: AVSpeechUtterance?
    private var player: AVAudioPlayer?
    @Published private(set) var continuous = false
    private var track: ChapterAudio?
    private var trackTick: Timer?
    private var request: Task<Void, Never>?
    private var preload: Task<Void, Never>?
    private var prepare: Task<Void, Never>?
    private var tick: Timer?
    private var interrupted = false
    private var deadline: Date?
    private var generation = 0
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    var chapter: Chapter? { book?.chapters[position.chapter] }
    var cloud: Bool { voice != "Device" }

    override init() {
        super.init()
        if let data = defaults.data(forKey: "shelf"), let entries = try? JSONDecoder().decode([ShelfEntry].self, from: data) {
            shelf = entries
        }
        if let saved = defaults.string(forKey: "voice"), Self.voices.contains(saved) { voice = saved }
        if defaults.double(forKey: "rate") > 0 { rate = defaults.double(forKey: "rate") }
        speech.delegate = self
        speech.usesApplicationAudioSession = true
        let notifications = NotificationCenter.default
        notifications.addObserver(self, selector: #selector(interruption), name: AVAudioSession.interruptionNotification, object: nil)
        notifications.addObserver(self, selector: #selector(routeChanged), name: AVAudioSession.routeChangeNotification, object: nil)
        notifications.addObserver(self, selector: #selector(save), name: UIApplication.didEnterBackgroundNotification, object: nil)
        let controls = MPRemoteCommandCenter.shared()
        controls.playCommand.addTarget { [weak self] _ in Task { @MainActor in self?.play() }; return .success }
        controls.pauseCommand.addTarget { [weak self] _ in Task { @MainActor in self?.pause() }; return .success }
        controls.togglePlayPauseCommand.addTarget { [weak self] _ in Task { @MainActor in self?.toggle() }; return .success }
        controls.nextTrackCommand.addTarget { [weak self] _ in Task { @MainActor in self?.changeChapter(1) }; return .success }
        controls.previousTrackCommand.addTarget { [weak self] _ in Task { @MainActor in self?.changeChapter(-1) }; return .success }
        controls.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            let target = event.positionTime
            Task { @MainActor in self?.seek(to: target) }
            return .success
        }
        for (command, amount) in [(controls.skipBackwardCommand, -1), (controls.skipForwardCommand, 1)] {
            command.preferredIntervals = [15]
            command.addTarget { [weak self] _ in Task { @MainActor in self?.skip(amount) }; return .success }
        }
    }

    private func path(_ id: String) -> URL { root.appendingPathComponent(id + ".json") }

    func install(_ newBook: Book, openAfterImport: Bool = true) throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try JSONEncoder().encode(newBook).write(to: path(newBook.id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        shelf.removeAll { $0.id == newBook.id }
        shelf.insert(ShelfEntry(id: newBook.id, title: newBook.title, chapters: newBook.chapters.count), at: 0)
        defaults.set(try JSONEncoder().encode(shelf), forKey: "shelf")
        if openAfterImport { select(newBook) }
    }

    func importFile(_ url: URL) async {
        importing = true
        defer { importing = false }
        do {
            let newBook = try await Task.detached(priority: .userInitiated) {
                let access = url.startAccessingSecurityScopedResource()
                defer { if access { url.stopAccessingSecurityScopedResource() } }
                let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard size <= Importer.limit else { throw Importer.invalid }
                return try Importer.parse(Data(contentsOf: url), name: url.lastPathComponent)
            }.value
            try install(newBook)
        } catch { message = error.localizedDescription }
    }

    func open(_ item: ShelfEntry) {
        if book?.id == item.id { return }
        do { select(try JSONDecoder().decode(Book.self, from: Data(contentsOf: path(item.id)))) }
        catch { message = error.localizedDescription }
    }

    private func select(_ next: Book) {
        save()
        reset()
        cancelDownload()
        book = nil
        position = Position()
        book = next
        if let data = defaults.data(forKey: next.id), let p = try? JSONDecoder().decode(Position.self, from: data),
           next.chapters.indices.contains(p.chapter), next.chapters[p.chapter].passages.indices.contains(p.passage) {
            position = p
        }
        updateMetadata()
    }

    func delete(_ item: ShelfEntry) {
        if book?.id == item.id {
            reset()
            cancelDownload()
            book = nil
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        }
        try? FileManager.default.removeItem(at: path(item.id))
        shelf.removeAll { $0.id == item.id }
        defaults.set(try? JSONEncoder().encode(shelf), forKey: "shelf")
        defaults.removeObject(forKey: item.id)
    }

    @objc func save() {
        guard let book else { return }
        var saved = position
        if let player {
            if let track {
                saved.passage = track.passage(at: player.currentTime)
                saved.seconds = max(0, player.currentTime - track.starts[saved.passage])
            } else {
                saved.seconds = player.currentTime
            }
        }
        defaults.set(try? JSONEncoder().encode(saved), forKey: book.id)
    }

    private func activate() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio)
        try session.setActive(true)
    }

    private func startTimer() {
        tick?.invalidate()
        tick = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.save()
                if let deadline = self.deadline, deadline <= Date() {
                    self.setTimer(0)
                    self.pause()
                }
            }
        }
    }

    func setTimer(_ minutes: Int) {
        sleep = minutes
        deadline = minutes > 0 ? Date().addingTimeInterval(Double(minutes * 60)) : nil
    }

    func toggle() { playing ? pause() : play() }

    func play() {
        guard !playing, let chapter else { return }
        do {
            try activate()
            playing = true
            startTimer()
            if let player {
                guard player.play() else { throw ReaderIssue("Could not resume audio.") }
            } else if spoken != nil && speech.isPaused {
                if !speech.continueSpeaking() { restart() }
            } else if cloud {
                loadAudio(chapter.passages[position.passage])
            } else {
                let text = chapter.passages[position.passage]
                let utterance = AVSpeechUtterance(string: text)
                let chinese = text.range(of: #"\p{Han}"#, options: .regularExpression) != nil
                utterance.voice = AVSpeechSynthesisVoice(language: chinese ? "zh-CN" : "en-US")
                utterance.rate = min(AVSpeechUtteranceMaximumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * Float(rate))
                spoken = utterance
                speech.speak(utterance)
            }
            updateMetadata()
        } catch { fail(error) }
    }

    private func loadAudio(_ text: String) {
        let voice = self.voice
        guard let book, let chapter else { return }
        let index = position.chapter
        let current = generation
        buffering = true
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Prepare narration") { [weak self] in
            Task { @MainActor in
                if self?.generation == current { self?.pause() }
            }
        }
        request = Task { [weak self] in
            do {
                let ready = await SpeechFiles.shared.prepared(book: book.id, chapter: index, voice: voice, count: chapter.passages.count)
                let url: URL
                if let ready { url = ready.file }
                else { url = try await SpeechFiles.shared.clip(text, voice: voice) }
                guard let self, current == self.generation, !Task.isCancelled else { return }
                let audio = try AVAudioPlayer(contentsOf: url)
                audio.delegate = self
                audio.enableRate = true
                audio.rate = Float(self.rate)
                let start = (ready?.starts[self.position.passage] ?? 0) + self.position.seconds
                if start > 0 && start < audio.duration { audio.currentTime = start }
                self.track = ready
                self.continuous = ready != nil
                if ready != nil {
                    self.startTrackUpdates()
                }
                self.player = audio
                guard audio.play() else { throw ReaderIssue("Cannot play this file.") }
                self.buffering = false
                self.endBackgroundTask()
                self.updateMetadata()
                if ready == nil { self.prefetch() }
            } catch {
                guard let self, current == self.generation, !Task.isCancelled else { return }
                self.fail(error)
            }
        }
    }

    private func endBackgroundTask() {
        if backgroundTask != .invalid {
            UIApplication.shared.endBackgroundTask(backgroundTask)
            backgroundTask = .invalid
        }
    }

    private func startTrackUpdates() {
        trackTick = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.followTrack() }
        }
    }

    private func followTrack() {
        guard let player, let track else { return }
        let index = track.passage(at: player.currentTime)
        if position.passage != index {
            position.passage = index
            position.seconds = 0
        }
    }

    private func prefetch() {
        guard let book else { return }
        let voice = self.voice
        var upcoming = Array(book.chapters[position.chapter].passages.dropFirst(position.passage + 1).prefix(2))
        if autoNext && sleep != -1 && upcoming.count < 2 && position.chapter + 1 < book.chapters.count {
            upcoming += book.chapters[position.chapter + 1].passages.prefix(2 - upcoming.count)
        }
        preload = Task {
            for text in upcoming {
                if Task.isCancelled { return }
                _ = try? await SpeechFiles.shared.clip(text, voice: voice)
            }
        }
    }

    func downloadChapter() {
        guard let chapter, let book, cloud, prepare == nil else { return }
        let index = position.chapter
        let voice = self.voice
        preparing = "Preparing..."
        prepare = Task { [weak self] in
            defer { if !Task.isCancelled { self?.cancelDownload() } }
            var files: [URL] = []
            for (i, text) in chapter.passages.enumerated() {
                guard !Task.isCancelled else { return }
                do {
                    files.append(try await SpeechFiles.shared.clip(text, voice: voice))
                    guard !Task.isCancelled else { return }
                    self?.preparing = "\(i + 1) / \(chapter.passages.count)"
                } catch {
                    if !Task.isCancelled { self?.message = error.localizedDescription }
                    return
                }
            }
            do {
                self?.preparing = "Assembling..."
                try await SpeechFiles.shared.assemble(book: book.id, chapter: index, voice: voice, files: files)
                guard !Task.isCancelled, let self else { return }
                if self.player != nil && !self.continuous {
                    let active = self.playing
                    self.position.seconds = self.player?.currentTime ?? 0
                    self.reset()
                    if active { self.play() }
                }
                self.message = "Full chapter ready. You can lock the screen during playback."
            } catch {
                if !Task.isCancelled { self?.message = error.localizedDescription }
            }
        }
    }

    func cancelDownload() {
        prepare?.cancel()
        prepare = nil
        preparing = nil
    }

    func pause() {
        guard playing else { return }
        playing = false
        tick?.invalidate()
        if let player { player.pause() }
        followTrack()
        if spoken != nil { speech.pauseSpeaking(at: .immediate) }
        if buffering {
            generation += 1
            request?.cancel()
            endBackgroundTask()
            buffering = false
        }
        save()
        updateMetadata()
    }

    private func reset() {
        generation += 1
        tick?.invalidate()
        request?.cancel()
        preload?.cancel()
        endBackgroundTask()
        trackTick?.invalidate()
        trackTick = nil
        track = nil
        continuous = false
        player?.stop()
        player = nil
        spoken = nil
        speech.stopSpeaking(at: .immediate)
        playing = false
        buffering = false
    }

    private func fail(_ error: Error) {
        reset()
        updateMetadata()
        message = error.localizedDescription
    }

    private func restart() {
        reset()
        play()
    }

    func jump(chapter: Int, passage: Int = 0, start: Bool? = nil) {
        guard let book, book.chapters.indices.contains(chapter),
              book.chapters[chapter].passages.indices.contains(passage) else { return }
        let resume = start ?? playing
        if chapter == position.chapter, let track, let player {
            position = Position(chapter: chapter, passage: passage)
            player.currentTime = track.starts[passage]
            if resume && !playing { play() }
            save()
            updateMetadata()
            return
        }
        if chapter != position.chapter { cancelDownload() }
        reset()
        position = Position(chapter: chapter, passage: passage)
        save()
        if resume { play() } else { updateMetadata() }
    }

    func changeChapter(_ delta: Int) { jump(chapter: position.chapter + delta) }

    private func seek(to time: Double) {
        guard let player else { return }
        player.currentTime = max(0, min(time, player.duration))
        followTrack()
        save()
        updateMetadata()
    }

    func skip(_ direction: Int) {
        if let player {
            let newTime = player.currentTime + Double(direction * 15)
            if newTime >= 0 && newTime < player.duration {
                seek(to: newTime)
                return
            }
        }
        move(direction)
    }

    func move(_ delta: Int) {
        guard let book, let chapter else { return }
        let target = position.passage + delta
        if chapter.passages.indices.contains(target) { jump(chapter: position.chapter, passage: target) }
        else if target >= chapter.passages.count { changeChapter(1) }
        else if position.chapter > 0 {
            jump(chapter: position.chapter - 1, passage: book.chapters[position.chapter - 1].passages.count - 1)
        } else { jump(chapter: 0) }
    }

    private func advance() {
        guard playing, let chapter, let book else { return }
        if track != nil { position.passage = chapter.passages.count - 1 }
        if position.passage + 1 < chapter.passages.count {
            move(1)
        } else if autoNext && sleep != -1 && position.chapter + 1 < book.chapters.count {
            changeChapter(1)
        } else {
            reset()
            if sleep == -1 { setTimer(0) }
            position.seconds = 0
            save()
            updateMetadata()
        }
    }

    // Delegate calls can arrive off the main queue or after the reader has
    // switched chapters. Only the current source may advance playback.
    nonisolated func audioPlayerDidFinishPlaying(_ audio: AVAudioPlayer, successfully success: Bool) {
        Task { @MainActor [weak self, weak audio] in
            guard let self, let audio, self.player === audio else { return }
            if success { self.advance() } else { self.fail(ReaderIssue("Playback was interrupted.")) }
        }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ audio: AVAudioPlayer, error: Error?) {
        Task { @MainActor [weak self, weak audio] in
            guard let self, let audio, self.player === audio else { return }
            self.fail(error ?? ReaderIssue("Invalid audio."))
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self, weak utterance] in
            guard let self, let utterance, self.spoken === utterance else { return }
            self.advance()
        }
    }

    func chooseVoice(_ name: String) {
        guard voice != name else { return }
        let active = playing
        cancelDownload()
        reset()
        voice = name
        position.seconds = 0
        defaults.set(name, forKey: "voice")
        if active { play() }
    }

    func speed(_ value: Double) {
        rate = value
        defaults.set(rate, forKey: "rate")
        player?.rate = Float(value)
        if playing && !cloud { restart() }
        updateMetadata()
    }

    private func updateMetadata() {
        guard let book, let chapter else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: chapter.title,
            MPMediaItemPropertyArtist: book.title,
            MPNowPlayingInfoPropertyPlaybackRate: playing && !buffering ? rate : 0.0,
            MPNowPlayingInfoPropertyPlaybackQueueIndex: position.chapter,
            MPNowPlayingInfoPropertyPlaybackQueueCount: book.chapters.count
        ]
        if let player {
            info[MPMediaItemPropertyPlaybackDuration] = player.duration
            info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = player.currentTime
        }
        MPRemoteCommandCenter.shared().changePlaybackPositionCommand.isEnabled = player != nil
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    @objc nonisolated private func interruption(_ note: Notification) {
        guard let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt else { return }
        let raw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        Task { @MainActor [weak self] in self?.handleInterruption(type: type, options: raw) }
    }

    private func handleInterruption(type: UInt, options: UInt) {
        if type == AVAudioSession.InterruptionType.began.rawValue {
            interrupted = playing
            pause()
        } else if interrupted {
            interrupted = false
            if AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume) { play() }
        }
    }

    @objc nonisolated private func routeChanged(_ note: Notification) {
        if note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
            Task { @MainActor [weak self] in self?.pause() }
        }
    }
}
