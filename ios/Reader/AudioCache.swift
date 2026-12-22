import SwiftUI

// The job belongs to the library, not to the active reader or a sheet.
@MainActor
final class AudioCache: ObservableObject {
    @Published private(set) var bookID = ""
    @Published private(set) var title = ""
    @Published private(set) var voice = ""
    @Published private(set) var step = ""
    @Published private(set) var total = 0
    @Published private(set) var completed = Set<Int>()
    @Published private(set) var failures: [Int: String] = [:]
    @Published private(set) var running = false
    private var job: Task<Void, Never>?
    private let storage = CacheStorage(directory: SpeechFiles.shared.folder, voices: Array(Playback.voices.dropFirst()))
    @Published private(set) var usage: [String: CacheUsage] = [:]
    @Published private(set) var deleting: String?
    @Published private(set) var clearingAll = false
    @Published private(set) var totalBytes: Int64?
    @Published var storageError: String?
    private var scan = 0

    private static let historyKey = "cache.finishedChapters"
    private var history = UserDefaults.standard.data(forKey: AudioCache.historyKey)
        .flatMap { try? JSONDecoder().decode(FinishedChapters.self, from: $0) } ?? FinishedChapters()
    private var cleanup: Task<Void, Never>?
    @Published private(set) var cacheRevision = 0
    func didPrepare() { cacheRevision += 1 }

    @Published var automatic = UserDefaults.standard.bool(forKey: "cache.automatic") {
        didSet {
            UserDefaults.standard.set(automatic, forKey: "cache.automatic")
            if !automatic {
                cleanup?.cancel()
                history = FinishedChapters()
                saveHistory()
            }
        }
    }
    @Published var keep = UserDefaults.standard.object(forKey: "cache.keep") as? Int ?? 3 {
        didSet { UserDefaults.standard.set(keep, forKey: "cache.keep") }
    }

    private func saveHistory() {
        UserDefaults.standard.set(try? JSONEncoder().encode(history), forKey: Self.historyKey)
    }

    func forget(_ book: String, chapters: Set<Int>? = nil) {
        cleanup?.cancel()
        history.forget(book, chapters: chapters)
        saveHistory()
    }

    func replay(_ chapter: Int, book: String) {
        guard history.contains(chapter, in: book) else { return }
        forget(book, chapters: [chapter])
    }

    func finished(_ chapter: Int, book: String, audio: Playback, after writer: Task<Void, Never>?) {
        guard automatic else { return }
        history.finish(chapter, in: book)
        saveHistory()
        cleanIfNeeded(audio, after: writer)
    }

    func cleanIfNeeded(_ audio: Playback, after writer: Task<Void, Never>? = nil) {
        cleanup?.cancel()
        guard automatic, !clearingAll, deleting == nil, !running else { return }
        cleanup = Task { [weak self, weak audio] in
            // Let the player finish its handoff and drain cancelled prefetch writes.
            await writer?.value
            guard let self, let audio, !Task.isCancelled else { return }
            let candidates = self.history.candidates(keeping: self.keep)
            var changed = false
            do {
                for (id, chapters) in candidates {
                    try Task.checkCancellation()
                    let targets = chapters.subtracting(audio.protectedChapters(for: id))
                    if targets.isEmpty { continue }
                    try await self.storage.remove(audio.localBooks, book: id, chapters: targets)
                    try Task.checkCancellation()
                    self.history.forget(id, chapters: targets)
                    self.saveHistory()
                    if self.bookID == id { self.completed.subtract(targets) }
                    changed = true
                }
                if changed {
                    self.cacheRevision += 1
                    await self.refresh(audio.localBooks)
                }
            } catch {
                if !Task.isCancelled { self.storageError = error.localizedDescription }
            }
        }
    }

    func refresh(_ library: [String: URL]) async {
        scan += 1
        let current = scan
        do {
            let bytes = try await storage.totalBytes()
            guard scan == current && !Task.isCancelled else { return }
            totalBytes = bytes
            let result = try await storage.usage(library)
            if scan == current && !Task.isCancelled {
                usage = result
                storageError = nil
            }
        } catch {
            if !Task.isCancelled && scan == current { storageError = error.localizedDescription }
        }
    }

    func clearAll(_ audio: Playback) async {
        guard !clearingAll, deleting == nil else { return }
        cleanup?.cancel()
        clearingAll = true
        defer { clearingAll = false }
        let active = job
        active?.cancel()
        if let id = audio.book?.id { await audio.releaseCache(for: id) }
        await active?.value
        do {
            try await storage.removeAll()
            history = FinishedChapters()
            saveHistory()
            completed.removeAll()
            failures.removeAll()
            bookID = ""
            await refresh(audio.localBooks)
        } catch {
            await refresh(audio.localBooks)
            storageError = error.localizedDescription
        }
    }

    func remove(_ audio: Playback, book: String, chapters: Set<Int>?) async {
        guard !clearingAll, deleting == nil, !(running && bookID == book) else { return }
        cleanup?.cancel()
        deleting = book
        defer { deleting = nil }
        await audio.releaseCache(for: book)
        do {
            try await storage.remove(audio.localBooks, book: book, chapters: chapters)
            forget(book, chapters: chapters)
            if bookID == book {
                completed.removeAll()
                failures.removeAll()
                bookID = ""
            }
            await refresh(audio.localBooks)
        } catch {
            await refresh(audio.localBooks)
            storageError = error.localizedDescription
        }
    }

    static func render(_ book: Book, index: Int, voice: String, offset: Int = 0,
                       access: SpeechAccess = .onDemand, progress: (String) -> Void) async throws {
        let speech = SpeechFiles.shared
        let passages = book.chapters[index].passages
        let staging = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { Task { await speech.discardStaging(staging) } }
        var files = [URL?](repeating: nil, count: passages.count)
        var done = 0
        // Prioritize unread passages when resuming halfway through a chapter.
        for i in Array(offset..<passages.count) + Array(0..<offset) {
            try Task.checkCancellation()
            progress("Chapter \(index + 1) · Passage \(done + 1) of \(passages.count)")
            files[i] = try await speech.clip(passages[i], voice: voice, owner: CacheOwner(book: book.id, chapter: index),
                                             staging: staging, access: access)
            done += 1
        }
        try Task.checkCancellation()
        progress("Assembling chapter \(index + 1)...")
        try await speech.assemble(book: book.id, chapter: index, voice: voice,
                                  files: files.compactMap { $0 })
    }

    func stop() {
        job?.cancel()
        step = "Stopping..."
    }

    func start(_ book: Book, voice: String, chapters: Set<Int>, audio: Playback) {
        let queue = book.chapters.indices.filter { chapters.contains($0) }
        guard !clearingAll, !running, deleting == nil, !queue.isEmpty else { return }
        forget(book.id, chapters: Set(queue))
        bookID = book.id
        title = book.title
        self.voice = voice
        total = queue.count
        completed = []
        failures = [:]
        running = true
        step = "Preparing..."
        let background = audio.cancelWindow()
        job = Task { [weak audio] in
            defer {
                running = false
                job = nil
                if let audio {
                    cleanIfNeeded(audio)
                    audio.prepareWindow()
                }
            }
            await background?.value
            let speech = SpeechFiles.shared
            for index in queue {
                if Task.isCancelled { break }
                let chapter = book.chapters[index]
                do {
                    if await speech.prepared(book: book.id, chapter: index, voice: voice, count: chapter.passages.count) == nil {
                        try await Self.render(book, index: index, voice: voice) { self.step = $0 }
                    }
                    completed.insert(index)
                } catch {
                    if Task.isCancelled { break }
                    failures[index] = error.localizedDescription
                    if (error as NSError).code == NSFileWriteOutOfSpaceError ||
                        (error as? URLError)?.code == .notConnectedToInternet { break }
                }
            }
            step = Task.isCancelled ? "Stopped" : failures.isEmpty ? "Complete" : "Incomplete"
        }
    }
}

struct AudioCacheLink: View {
    @State private var confirmClear = false
    @ObservedObject var cache: AudioCache
    @EnvironmentObject var audio: Playback

    var body: some View {
        NavigationLink {
            List {
                Section {
                    HStack {
                        Text("Total audio cache")
                        Spacer()
                        if let bytes = cache.totalBytes {
                            Text(CacheUsage.label(bytes)).font(.headline).monospacedDigit()
                        } else if cache.storageError == nil { ProgressView() }
                    }
                    Button(role: .destructive) {
                        confirmClear = true
                    } label: {
                        Label("Clear all audio caches", systemImage: "trash")
                    }
                    .disabled((cache.totalBytes ?? 0) == 0 || cache.deleting != nil)
                } footer: {
                    Text("Includes all voices and saved audio fragments. Shared files count once.")
                }
                Section {
                    Toggle("Cache upcoming chapters", isOn: $audio.prefetchEnabled)
                    if audio.prefetchEnabled {
                        Picker("Chapters ahead", selection: $audio.aheadCount) {
                            ForEach(1...20, id: \.self) { number in
                                Text(String(number)).tag(number)
                            }
                        }
                    }
                    Toggle("Wi-Fi only", isOn: $audio.wifiOnly)
                    if audio.wifiOnly && !audio.wifiAvailable && audio.cloud {
                        Label("Waiting for Wi-Fi", systemImage: "wifi.slash")
                            .font(.footnote).foregroundStyle(.secondary)
                    } else if let status = audio.aheadStatus {
                        Text(status).font(.footnote).foregroundStyle(.secondary)
                    }
                } header: {
                    Text("Automatic prefetch")
                } footer: {
                    Text("Wi-Fi only covers automatic downloads for the current and upcoming chapters. Playing uncached audio and manual downloads can use cellular data. Upcoming chapters require Play next chapter and no chapter-end sleep timer.")
                }

                Section {
                    Toggle("Remove finished chapters", isOn: $cache.automatic)
                    if cache.automatic {
                        Picker("Keep per book", selection: $cache.keep) {
                            Text("None").tag(0)
                            ForEach(Array(1...10) + [15, 20, 30, 50, 100], id: \.self) { count in
                                Text("\(count) recent").tag(count)
                            }
                        }
                    }
                } header: {
                    Text("Automatic cleanup")
                } footer: {
                    Text("Only chapters played through while enabled count. Older finished chapters lose all cached voices. Books and progress are kept.")
                }
                .onChange(of: cache.automatic) { _ in cache.cleanIfNeeded(audio) }
                .onChange(of: cache.keep) { _ in cache.cleanIfNeeded(audio) }

                if cache.running {
                    Section {
                        Text(cache.title).font(.headline)
                        Text(cache.step).font(.subheadline)
                        ProgressView(value: Double(cache.completed.count + cache.failures.count), total: Double(cache.total))
                        Button("Stop caching", role: .cancel) { cache.stop() }
                    }
                }
                if let error = cache.storageError {
                    Text(error).foregroundStyle(.red)
                }
                Section("Choose a book") {
                    if audio.shelf.isEmpty { Text("Import or download a book first.").foregroundStyle(.secondary) }
                    ForEach(audio.shelf) { entry in
                        NavigationLink {
                            BookCacheView(entry: entry, cache: cache)
                        } label: {
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(entry.title).font(.headline).lineLimit(2)
                                    Text("\(entry.chapters) chapters").font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if let usage = cache.usage[entry.id] {
                                    Text(CacheUsage.label(usage.bytes)).monospacedDigit().font(.subheadline)
                                } else if cache.storageError == nil { ProgressView() }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Audio cache")
            .disabled(cache.clearingAll)
            .overlay {
                if cache.clearingAll {
                    ProgressView("Clearing audio...").padding().background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))
                }
            }
            .confirmationDialog("Clear \(CacheUsage.label(cache.totalBytes ?? 0)) of audio for all books?", isPresented: $confirmClear, titleVisibility: .visible) {
                Button("Clear all audio caches", role: .destructive) {
                    Task { await cache.clearAll(audio) }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Stops caching and cloud playback. Removes all voices and offline audio. Books, reading positions and your account stay on this device.")
            }
            .task(id: cache.running) { if !cache.clearingAll { await cache.refresh(audio.localBooks) } }
            .onChange(of: cache.cacheRevision) { _ in
                Task { await cache.refresh(audio.localBooks) }
            }
            .refreshable { await cache.refresh(audio.localBooks) }
        } label: {
            Label("Audio cache", systemImage: "arrow.down.circle.fill")
            if cache.running {
                Spacer()
                Text("\(cache.completed.count) / \(cache.total)").font(.caption).monospacedDigit()
            }
        }
    }
}

private struct BookCacheView: View {
    let entry: ShelfEntry
    @ObservedObject var cache: AudioCache
    @EnvironmentObject var audio: Playback
    @State private var book: Book?
    @State private var voice = ""
    @State private var ready = Set<Int>()
    @State private var selected = Set<Int>()
    @State private var loading = true
    @State private var problem = ""
    @State private var confirmAll = false
    @State private var removing = false
    @State private var confirmDelete = false
    @State private var deleteAll = false
    private var usage: CacheUsage { cache.usage[entry.id] ?? CacheUsage() }
    private var hasFiles: Bool { !usage.chapters.isEmpty }
    private var canRemove: Bool { cache.deleting == nil && !(cache.running && cache.bookID == entry.id) }

    private var matching: Bool { cache.bookID == entry.id && cache.voice == voice }
    private var missing: Set<Int> { Set(0..<entry.chapters).subtracting(ready) }

    var body: some View {
        List {
            if let book {
                Section {
                    Picker("Voice", selection: $voice) {
                        ForEach(Playback.voices.indices.dropFirst(), id: \.self) { i in
                            Text(Playback.labels[i]).tag(Playback.voices[i])
                        }
                    }.disabled(cache.running || removing)
                    if voice != audio.voice {
                        Text("Select the same voice in reading settings for offline playback.").font(.footnote)
                    }
                    if loading {
                        ProgressView("Checking audio...")
                    } else {
                        Text("\(ready.count) of \(book.chapters.count) chapters on device")
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                } header: { Text(entry.title) }
                footer: { Text("Caching sends the chosen text to the cloud voice service. New chapters use about 29 MB per hour. Keep the app open while caching.") }

                if matching && !loading {
                    Section {
                        Text("\(cache.step) · \(cache.completed.count) of \(cache.total) saved")
                        if cache.running {
                            ProgressView(value: Double(cache.completed.count + cache.failures.count), total: Double(cache.total))
                            Button("Stop caching", role: .cancel) { cache.stop() }
                        } else if !cache.failures.isEmpty && !removing {
                            Button("Retry failed (\(cache.failures.count))") {
                                begin(book, indexes: Set(cache.failures.keys))
                            }
                        }
                    }
                }
                if !loading && !cache.running && !removing && !missing.isEmpty {
                    Section {
                        Button("Cache selected (\(selected.count))") { begin(book, indexes: selected) }
                            .disabled(selected.isEmpty)
                        Button("Cache entire book") { confirmAll = true }
                    }
                }
                if let error = cache.storageError { Text(error).foregroundStyle(.red) }
                if hasFiles {
                    Section {
                        LabeledContent("All voices", value: CacheUsage.label(usage.bytes))
                        if removing {
                            Button("Delete selected (\(selected.count))", role: .destructive) {
                                deleteAll = false
                                confirmDelete = true
                            }.disabled(selected.isEmpty)
                            Button("Cancel") { changeMode(false) }
                        } else {
                            Button("Select chapters to delete") { changeMode(true) }
                            Button("Clear book cache", role: .destructive) {
                                deleteAll = true
                                confirmDelete = true
                            }
                        }
                    } header: { Text("Storage") }
                    footer: {
                        if !canRemove { Text("Stop caching this book before deleting its audio.") }
                    }
                    .disabled(!canRemove || loading)
                }
                Section(removing ? "Select chapters to delete" : "Chapters") {
                    ForEach(book.chapters.indices, id: \.self) { i in
                        Button {
                            if !selected.insert(i).inserted { selected.remove(i) }
                        } label: {
                            HStack {
                                Image(systemName: !removing && ready.contains(i) ? "checkmark.circle.fill" :
                                        selected.contains(i) ? "checkmark.square.fill" : "square")
                                VStack(alignment: .leading) {
                                    Text(book.chapters[i].title).lineLimit(2)
                                    if ready.contains(i) {
                                        Text("Cached").font(.caption)
                                    } else if matching, let reason = cache.failures[i] {
                                        Text(reason).font(.caption).foregroundStyle(.red)
                                    }
                                }
                                Spacer()
                                if let bytes = usage.chapters[i] {
                                    Text(CacheUsage.label(bytes)).font(.caption).monospacedDigit()
                                }
                            }
                        }.disabled(loading || (removing ? usage.chapters[i] == nil : ready.contains(i) || cache.running))
                    }
                }
            } else if !problem.isEmpty {
                Text(problem).foregroundStyle(.red)
            } else {
                ProgressView("Loading book...")
            }
        }
        .navigationTitle("Audio cache")
        .navigationBarTitleDisplayMode(.inline)
        .disabled(cache.clearingAll || cache.deleting != nil)
        .overlay {
            if cache.deleting == entry.id {
                ProgressView("Deleting audio...").padding().background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))
            }
        }
        .task(id: cache.running) { await cache.refresh(audio.localBooks) }
        .confirmationDialog(deleteAll ? "Clear all audio for this book?" : "Delete audio for \(selected.count) chapters?",
                            isPresented: $confirmDelete, titleVisibility: .visible) {
            Button(deleteAll ? "Clear book cache" : "Delete selected audio", role: .destructive) {
                let targets = deleteAll ? nil : selected
                Task {
                    await cache.remove(audio, book: entry.id, chapters: targets)
                    changeMode(false)
                    if let book { ready = await SpeechFiles.shared.cachedChapters(book: book, voice: voice) }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Removes all voices for the selected content and pauses cloud playback of this book. Your book and reading position stay on this device.")
        }
        .task {
            do {
                let loaded = try await audio.bookForCache(entry)
                book = loaded
                voice = cache.bookID == entry.id ? cache.voice : audio.cloud ? audio.voice : Playback.voices[1]
            } catch { problem = error.localizedDescription }
        }
        .task(id: voice) {
            guard let book, !voice.isEmpty else { return }
            loading = true
            ready = []
            selected = []
            let cached = await SpeechFiles.shared.cachedChapters(book: book, voice: voice)
            guard !Task.isCancelled else { return }
            ready = cached
            loading = false
        }
        .task(id: cache.cacheRevision) {
            guard cache.cacheRevision > 0, let book, !voice.isEmpty else { return }
            let current = voice
            let result = await SpeechFiles.shared.cachedChapters(book: book, voice: current)
            if current == voice && !Task.isCancelled { ready = result }
        }
        .onChange(of: cache.completed) { chapters in
            if matching { ready.formUnion(chapters) }
        }
        .confirmationDialog("Cache \(missing.count) remaining chapters?", isPresented: $confirmAll, titleVisibility: .visible) {
            Button("Cache entire book") { if let book { begin(book, indexes: missing) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This can use significant data and storage. Already cached chapters will be skipped.")
        }
    }

    private func changeMode(_ enabled: Bool) {
        selected.removeAll()
        removing = enabled
    }

    private func begin(_ book: Book, indexes: Set<Int>) {
        selected = []
        cache.start(book, voice: voice, chapters: indexes.intersection(missing), audio: audio)
    }
}
