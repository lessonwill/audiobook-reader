import AVFoundation
import MediaPlayer
import Network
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
    let cache = AudioCache()
    @Published var message: String?
    @Published var rate = 1.0
    @Published var voice = "Device"
    @Published var sleep = 0
    @Published var autoNext = true {
        didSet {
            defaults.set(autoNext, forKey: "autoNext")
            if oldValue != autoNext { refreshPlan() }
        }
    }
    @Published var prefetchEnabled = UserDefaults.standard.object(forKey: "cache.prefetchEnabled") as? Bool ?? true {
        didSet {
            defaults.set(prefetchEnabled, forKey: "cache.prefetchEnabled")
            if oldValue != prefetchEnabled { refreshPlan() }
        }
    }
    @Published var aheadCount = UserDefaults.standard.object(forKey: "cache.aheadCount") as? Int ?? 1 {
        didSet {
            defaults.set(aheadCount, forKey: "cache.aheadCount")
            if oldValue != aheadCount { refreshPlan() }
        }
    }
    @Published var wifiOnly = UserDefaults.standard.object(forKey: "cache.wifiOnly") as? Bool ?? true {
        didSet {
            defaults.set(wifiOnly, forKey: "cache.wifiOnly")
            if oldValue != wifiOnly { refreshNetwork() }
        }
    }
    @Published private(set) var wifiAvailable = false
    @Published private(set) var aheadStatus: String?
    @Published var importing = false

    static let voices = ["Device", "zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural", "zh-CN-YunjianNeural"]
    static let labels = ["On device", "Xiaoxiao", "Yunxi", "Yunjian"]
    private let defaults = UserDefaults.standard
    private let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    private let speech = AVSpeechSynthesizer()
    private var spoken: AVSpeechUtterance?
    private var player: AVAudioPlayer?
    private var track: ChapterAudio?
    private var trackTick: Timer?
    private var request: Task<Void, Never>?
    private let network = NWPathMonitor()
    private var warmup: Task<Void, Never>?
    private var preload: Task<Void, Never>?
    private var readAhead: Task<Void, Never>?
    private var renderingIndex: Int?
    private var planID = 0
    private struct NextAudio {
        let cursor: Position
        let player: AVAudioPlayer
        let track: ChapterAudio?
        var scheduled = false
    }
    private var pending: NextAudio?
    private var tick: Timer?
    private var interrupted = false
    private var deadline: Date?
    private var generation = 0
    private var playedFromStart = true
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    var chapter: Chapter? { book?.chapters[position.chapter] }
    var cloud: Bool { voice != "Device" }

    override init() {
        super.init()
        if let data = defaults.data(forKey: "shelf"), let entries = try? JSONDecoder().decode([ShelfEntry].self, from: data) {
            shelf = entries
        }
        cache.cleanIfNeeded(self)
        if let saved = defaults.string(forKey: "voice"), Self.voices.contains(saved) { voice = saved }
        if defaults.double(forKey: "rate") > 0 { rate = defaults.double(forKey: "rate") }
        if let saved = defaults.object(forKey: "autoNext") as? Bool { autoNext = saved }
        network.pathUpdateHandler = { [weak self] path in
            let available = path.status == .satisfied && path.usesInterfaceType(.wifi)
                && !path.usesInterfaceType(.cellular) && !path.isExpensive
            Task { @MainActor [weak self] in
                guard let self, self.wifiAvailable != available else { return }
                self.wifiAvailable = available
                if self.wifiOnly { self.refreshNetwork() }
            }
        }
        network.start(queue: .main)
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

    deinit { network.cancel() }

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
        book = nil
        position = Position()
        book = next
        if let data = defaults.data(forKey: next.id), let p = try? JSONDecoder().decode(Position.self, from: data),
           next.chapters.indices.contains(p.chapter), next.chapters[p.chapter].passages.indices.contains(p.passage) {
            position = p
        }
        playedFromStart = position.playedFromStart ?? (position.passage == 0 && position.seconds == 0)
        updateMetadata()
        warmConnection()
    }

    private var prefetchAccess: SpeechAccess {
        guard wifiOnly else { return .automatic }
        return wifiAvailable ? .wifiOnly : .cachedOnly
    }

    private func refreshNetwork() {
        warmup?.cancel()
        cancelWindow()
        guard playing, cloud, player != nil else { return }
        // Keep an already staged handoff, including one scheduled on the device clock.
        if pending == nil { planNext() }
        prepareWindow()
    }

    private func warmConnection() {
        warmup?.cancel()
        guard cloud, let book, let session = prefetchAccess.session else { return }
        let cursor = position, voice = self.voice
        warmup = Task {
            // Open the TLS connection without uploading text before the user taps Play.
            let ready = await SpeechFiles.shared.prepared(book: book.id, chapter: cursor.chapter,
                                                        voice: voice, count: book.chapters[cursor.chapter].passages.count)
            if ready == nil && !Task.isCancelled {
                var request = URLRequest(url: Cloud.site.appendingPathComponent("api/voices"))
                request.httpMethod = "HEAD"
                request.timeoutInterval = 4
                _ = try? await session.data(for: request)
            }
        }
    }

    var localBooks: [String: URL] {
        Dictionary(uniqueKeysWithValues: shelf.map { ($0.id, path($0.id)) })
    }

    // Release queued players and wait for cancelled writers before deleting files.
    func releaseCache(for id: String) async {
        guard cloud, book?.id == id else { return }
        let writers = [request, preload, readAhead]
        if let player {
            followTrack()
            position.seconds = max(0, player.currentTime - (track?.starts[position.passage] ?? 0))
        }
        if playing || player != nil { save() }
        reset()
        updateMetadata()
        for writer in writers { await writer?.value }
    }

    func bookForCache(_ item: ShelfEntry) async throws -> Book {
        if let book, book.id == item.id { return book }
        let file = path(item.id)
        return try await Task.detached {
            try JSONDecoder().decode(Book.self, from: Data(contentsOf: file))
        }.value
    }

    private var window: ClosedRange<Int> {
        let current = position.chapter
        let last = max(current, (book?.chapters.count ?? 0) - 1)
        let ahead = cloud && prefetchEnabled && autoNext && sleep != -1 ? min(20, max(1, aheadCount)) : 0
        return current...min(current + ahead, last)
    }

    func protectedChapters(for id: String) -> Set<Int> {
        guard book?.id == id, playing || player != nil || spoken != nil || buffering else { return [] }
        return Set(window)
    }

    func delete(_ item: ShelfEntry) {
        cache.forget(item.id)
        if cache.running && cache.bookID == item.id { cache.stop() }
        if book?.id == item.id {
            reset()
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
        saved.playedFromStart = playedFromStart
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
        let previous = sleep
        sleep = minutes
        if (previous == -1) != (minutes == -1) { refreshPlan() }
        deadline = minutes > 0 ? Date().addingTimeInterval(Double(minutes * 60)) : nil
    }

    func toggle() { playing ? pause() : play() }

    func play() {
        guard !playing, let chapter, !cache.clearingAll, cache.deleting != book?.id else { return }
        do {
            try activate()
            if player == nil && spoken == nil && position.passage == 0 && position.seconds == 0 {
                playedFromStart = true
            }
            if let book { cache.replay(position.chapter, book: book.id) }
            playing = true
            startTimer()
            if let player {
                guard player.play() else { throw ReaderIssue("Could not resume audio.") }
                planNext()
                prepareWindow()
            } else if spoken != nil && speech.isPaused {
                if !speech.continueSpeaking() { restart() }
            } else if cloud {
                loadAudio()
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

    private func makeAudio(_ source: PlaybackSource, at cursor: Position) throws -> NextAudio {
        let audio: AVAudioPlayer
        let ready: ChapterAudio?
        switch source {
        case .track(let chapter):
            ready = chapter
            audio = try AVAudioPlayer(contentsOf: chapter.file)
        case .passage(let data):
            ready = nil
            audio = try AVAudioPlayer(data: data)
        }
        audio.delegate = self
        audio.enableRate = true
        audio.rate = Float(rate)
        let start = (ready?.starts[cursor.passage] ?? 0) + cursor.seconds
        if start > 0 && start < audio.duration { audio.currentTime = start }
        guard audio.prepareToPlay() else { throw ReaderIssue("Cannot prepare audio.") }
        return NextAudio(cursor: cursor, player: audio, track: ready)
    }

    private func loadAudio() {
        guard let book else { return }
        let cursor = position, voice = self.voice
        let current = generation
        buffering = true
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Prepare narration") { [weak self] in
            Task { @MainActor in
                if self?.generation == current { self?.pause() }
            }
        }
        request = Task { [weak self] in
            do {
                let source = try await SpeechFiles.shared.playback(book: book, at: cursor, voice: voice)
                guard let self, current == self.generation, !Task.isCancelled else { return }
                try self.begin(self.makeAudio(source, at: cursor))
            } catch {
                guard let self, current == self.generation, !Task.isCancelled else { return }
                self.fail(error)
            }
        }
    }

    private func begin(_ next: NextAudio) throws {
        let crossed = position.chapter != next.cursor.chapter
        if crossed {
            playedFromStart = true
            // Let an in-flight future chapter finish as the window moves.
            if (renderingIndex ?? -1) < next.cursor.chapter { cancelWindow() }
        }
        position = next.cursor
        track = next.track
        player = next.player
        if !next.scheduled && !next.player.play() { throw ReaderIssue("Cannot play this file.") }
        buffering = false
        endBackgroundTask()
        startTrackUpdates()
        updateMetadata()
        planNext()
        prepareWindow()
    }

    private func endBackgroundTask() {
        if backgroundTask != .invalid {
            UIApplication.shared.endBackgroundTask(backgroundTask)
            backgroundTask = .invalid
        }
    }

    private func startTrackUpdates() {
        trackTick?.invalidate()
        trackTick = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.followTrack()
                self?.scheduleHandoff()
            }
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

    private var following: Position? {
        guard let book, let chapter else { return nil }
        if track == nil && position.passage + 1 < chapter.passages.count {
            return Position(chapter: position.chapter, passage: position.passage + 1)
        }
        if autoNext && sleep != -1 && position.chapter + 1 < book.chapters.count {
            return Position(chapter: position.chapter + 1)
        }
        return nil
    }

    private func dropNext() {
        planID += 1
        preload?.cancel()
        pending?.player.stop()
        pending = nil
    }

    @discardableResult
    func cancelWindow() -> Task<Void, Never>? {
        let old = readAhead
        old?.cancel()
        readAhead = nil
        renderingIndex = nil
        aheadStatus = nil
        return old
    }

    private func refreshPlan() {
        cancelWindow()
        dropNext()
        if playing && player != nil {
            planNext()
            prepareWindow()
        }
    }

    // Stage the immediate successor even when the current track is fully cached.
    private func planNext() {
        dropNext()
        guard playing, let book, let cursor = following, window.contains(cursor.chapter) else { return }
        let voice = self.voice, ticket = planID, access = prefetchAccess
        preload = Task { [weak self] in
            do {
                let source = try await SpeechFiles.shared.playback(book: book, at: cursor, voice: voice, access: access)
                guard let self, self.planID == ticket, self.playing, !Task.isCancelled else { return }
                self.pending = try self.makeAudio(source, at: cursor)
                self.scheduleHandoff()
            } catch {
                // A missed preload is retried by ordinary foreground playback.
            }
        }
    }

    private func scheduleHandoff() {
        guard playing, let player, player.isPlaying, let next = pending, !next.scheduled else { return }
        let remaining = (player.duration - player.currentTime) / Double(player.rate)
        guard remaining > 0.06, remaining < 2 else { return }
        pending?.scheduled = next.player.play(atTime: player.deviceCurrentTime + remaining)
    }

    // Render sequentially in the background. Only the next player is staged
    // for immediate handoff; additional chapters remain on disk.
    func prepareWindow() {
        let access = prefetchAccess
        guard access != .cachedOnly, readAhead == nil, let book, playing, cloud, player != nil,
              !cache.running, !cache.clearingAll, cache.deleting != book.id else { return }
        let voice = self.voice
        let start = position.chapter
        readAhead = Task(priority: .utility) { [weak self] in
            guard let self, !Task.isCancelled else { return }
            defer {
                if !Task.isCancelled {
                    self.renderingIndex = nil
                    self.aheadStatus = nil
                }
            }
            var index = start
            while !Task.isCancelled && self.window.contains(index) {
                self.renderingIndex = index
                let part = book.chapters[index]
                let ready = await SpeechFiles.shared.prepared(book: book.id, chapter: index,
                                                              voice: voice, count: part.passages.count)
                if Task.isCancelled { return }
                if ready == nil && !(index == self.position.chapter && self.track != nil) {
                    for attempt in 0..<2 {
                        do {
                            try Task.checkCancellation()
                            let first = index == self.position.chapter ? self.position.passage : 0
                            try await AudioCache.render(book, index: index, voice: voice, offset: first, access: access) { step in
                                if !Task.isCancelled { self.aheadStatus = book.title + " · " + step }
                            }
                            try Task.checkCancellation()
                            self.cache.didPrepare()
                            // Promote completed audio only at the next natural boundary.
                            if self.playing && self.following?.chapter == index && self.pending?.scheduled != true &&
                                (self.player?.duration ?? 0) - (self.player?.currentTime ?? 0) > 2 {
                                self.planNext()
                            }
                            break
                        } catch {
                            if Task.isCancelled || attempt == 1 { return }
                            try? await Task.sleep(nanoseconds: 1_500_000_000)
                        }
                    }
                }
                index += 1
            }
        }
    }

    func pause() {
        guard playing else { return }
        playing = false
        refreshPlan()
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
        dropNext()
        cancelWindow()
        endBackgroundTask()
        trackTick?.invalidate()
        trackTick = nil
        track = nil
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

    func jump(chapter: Int, passage: Int = 0, start: Bool? = nil, automatic: Bool = false) {
        guard let book, book.chapters.indices.contains(chapter),
              book.chapters[chapter].passages.indices.contains(passage) else { return }
        if !automatic {
            if chapter != position.chapter || passage == 0 { playedFromStart = passage == 0 }
            else if passage > position.passage { playedFromStart = false }
        }
        let resume = start ?? playing
        if chapter == position.chapter, let track, let player {
            position = Position(chapter: chapter, passage: passage)
            player.currentTime = track.starts[passage]
            planNext()
            if resume && !playing { play() }
            save()
            updateMetadata()
            return
        }
        reset()
        position = Position(chapter: chapter, passage: passage)
        save()
        if resume { play() } else { updateMetadata() }
    }

    func changeChapter(_ delta: Int) { jump(chapter: position.chapter + delta) }

    private func seek(to time: Double) {
        guard let player else { return }
        if time <= 0 && (track != nil || position.passage == 0) { playedFromStart = true }
        else if time > player.currentTime + 0.25 { playedFromStart = false }
        player.currentTime = max(0, min(time, player.duration))
        planNext()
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

    private func recordEnding() {
        guard playing, let book, let chapter,
              track != nil || position.passage == chapter.passages.count - 1 else { return }
        if autoNext && sleep != -1 && position.chapter + 1 < book.chapters.count {
            cache.replay(position.chapter + 1, book: book.id)
        }
        guard playedFromStart else { return }
        let writer = renderingIndex == position.chapter ? readAhead : nil
        cache.finished(position.chapter, book: book.id, audio: self, after: writer)
        playedFromStart = false
    }

    private func advance() {
        guard playing, let chapter, let book else { return }
        if track != nil { position.passage = chapter.passages.count - 1 }
        if position.passage + 1 < chapter.passages.count {
            jump(chapter: position.chapter, passage: position.passage + 1, automatic: true)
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
            guard success else { self.fail(ReaderIssue("Playback was interrupted.")); return }
            self.recordEnding()
            if self.playing, let queued = self.pending, queued.cursor == self.following {
                self.pending = nil
                do {
                    try self.begin(queued)
                    self.save()
                } catch { self.fail(error) }
            } else {
                self.advance()
            }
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
            self.recordEnding()
            self.advance()
        }
    }

    func chooseVoice(_ name: String) {
        guard voice != name else { return }
        let active = playing
        reset()
        voice = name
        position.seconds = 0
        defaults.set(name, forKey: "voice")
        if active { play() } else { warmConnection() }
    }

    func speed(_ value: Double) {
        rate = value
        defaults.set(rate, forKey: "rate")
        player?.rate = Float(value)
        if player != nil { planNext() }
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
