import AVFoundation
import Foundation
import CommonCrypto

struct RemoteBook: Decodable, Identifiable {
    struct Metadata: Decodable {
        let title: String
        let fileName: String
        let uploaded: Bool?
    }
    let hash: String
    let meta: Metadata
    var id: String { hash }
}

enum Cloud {
    static let site = URL(string: "https://read.lessonwill.xyz")!
    // Persist the server's expiring cookie, never the password or its derived key.
    private static let accountSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.httpCookieStorage = .shared
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 30
        return URLSession(configuration: config)
    }()
    static let speechSession = URLSession(configuration: .ephemeral)
    static let wifiSession: URLSession = {
        // Enforce the restriction even before the path monitor reports a change.
        let config = URLSessionConfiguration.ephemeral
        config.allowsCellularAccess = false
        config.allowsExpensiveNetworkAccess = false
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    static func savedUser() async throws -> String? {
        guard HTTPCookieStorage.shared.cookies(for: site)?.contains(where: { $0.name == "ab_session" }) == true else {
            return nil
        }
        struct Status: Decodable { let user: String? }
        let data = try await request("api/auth/status")
        let user = try JSONDecoder().decode(Status.self, from: data).user
        if user == nil { clearSession() }
        return user
    }

    private static func clearSession() {
        for cookie in HTTPCookieStorage.shared.cookies(for: site) ?? [] where cookie.name == "ab_session" {
            HTTPCookieStorage.shared.deleteCookie(cookie)
        }
    }

    struct SignedOut: LocalizedError {
        var errorDescription: String? { "Your session has expired. Sign in again." }
    }

    private static func request(_ path: String, body: [String: String]? = nil) async throws -> Data {
        var req = URLRequest(url: site.appendingPathComponent(path))
        if let body {
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await accountSession.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode
        if status == 401 && path != "api/auth/login" {
            clearSession()
            throw SignedOut()
        }
        guard status == 200 else {
            if path.hasPrefix("api/auth/email/") {
                struct Failure: Decodable { let error: String }
                if let failure = try? JSONDecoder().decode(Failure.self, from: data) {
                    throw ReaderIssue(failure.error)
                }
                throw ReaderIssue("Email registration is not available yet.")
            }
            throw ReaderIssue(status == 401 ? "Check your reader account or sign in again." : "The bookshelf is unavailable.")
        }
        return data
    }

    static func registrationAvailable() async throws -> Bool {
        struct Status: Decodable { let emailRegistration: Bool? }
        let data = try await request("api/auth/status")
        return try JSONDecoder().decode(Status.self, from: data).emailRegistration == true
    }

    static func sendCode(to email: String) async throws {
        _ = try await request("api/auth/email/code", body: ["email": email])
    }

    static func login(username: String, password: String, registrationCode: String? = nil) async throws -> String {
        let salt = Array("audiobook-reader:\(username.lowercased())".utf8)
        var key = [UInt8](repeating: 0, count: 32)
        let status = password.withCString { ptr in
            CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), ptr, password.utf8.count, salt, salt.count,
                                 CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256), 600_000, &key, 32)
        }
        guard status == 0 else { throw ReaderIssue("Could not prepare sign-in.") }
        let dk = key.map { String(format: "%02x", $0) }.joined()
        let data: Data
        if let code = registrationCode {
            data = try await request("api/auth/email/register", body: ["email": username, "dk": dk, "code": code])
        } else {
            data = try await request("api/auth/login", body: ["username": username, "dk": dk])
        }
        struct Account: Decodable { let user: String }
        return try JSONDecoder().decode(Account.self, from: data).user
    }

    static func library() async throws -> [RemoteBook] {
        struct Library: Decodable { let books: [RemoteBook] }
        let data = try await request("api/sync", body: [:])
        return try JSONDecoder().decode(Library.self, from: data).books.filter { $0.meta.uploaded == true }
    }

    static func download(_ item: RemoteBook) async throws -> Book {
        guard item.hash.count == 64 && item.hash.allSatisfy({ $0.isHexDigit }) else { throw Importer.invalid }
        let data = try await request("api/books/" + item.hash)
        guard data.fingerprint == item.hash else { throw ReaderIssue("Download was incomplete.") }
        return try Importer.parse(data, name: item.meta.fileName)
    }

    static func logout() {
        // Drop local access immediately even when offline.
        clearSession()
    }
}

enum SpeechAccess: Hashable {
    case onDemand, automatic, wifiOnly, cachedOnly

    var session: URLSession? {
        switch self {
        case .onDemand, .automatic: return Cloud.speechSession
        case .wifiOnly: return Cloud.wifiSession
        case .cachedOnly: return nil
        }
    }
}

actor SpeechFiles {
    static let shared = SpeechFiles()
    nonisolated let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Narration")
    // Cancelling a prefetch must never cancel playback or a manual download.
    private struct Download: Hashable {
        let id: String
        let access: SpeechAccess
    }
    private var pending: [Download: Task<Data, Error>] = [:]

    private var staged: [String: URL] = [:]

    func discardStaging(_ folder: URL) {
        staged = staged.filter { $0.value.deletingLastPathComponent().path != folder.path }
        try? FileManager.default.removeItem(at: folder)
    }

    func clip(_ text: String, voice: String, owner: CacheOwner, staging: URL? = nil,
              access: SpeechAccess = .onDemand) async throws -> URL {
        let id = Data((voice + "\n" + text).utf8).fingerprint
        let name = id + ".mp3"
        let cached = folder.appendingPathComponent(owner.fileName(name))
        let legacy = folder.appendingPathComponent(name)
        if FileManager.default.fileExists(atPath: cached.path) { return cached }
        if FileManager.default.fileExists(atPath: legacy.path) { return legacy }
        let file = staging?.appendingPathComponent(name) ?? cached
        if FileManager.default.fileExists(atPath: file.path) { return file }
        // Share bytes, not temporary paths, with simultaneous playback.
        let data: Data
        if let existing = staged[id], let buffered = try? Data(contentsOf: existing) {
            data = buffered
        } else {
            data = try await audioData(id: id, text: text, voice: voice, access: access)
        }
        try Task.checkCancellation()
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        if staging != nil { staged[id] = file }
        return file
    }

    private func audioData(id: String, text: String, voice: String, access: SpeechAccess) async throws -> Data {
        try Task.checkCancellation()
        guard let session = access.session else { throw URLError(.notConnectedToInternet) }
        let key = Download(id: id, access: access)
        if let task = pending[key], !task.isCancelled { return try await task.value }
        let task = Task<Data, Error> {
            try Task.checkCancellation()
            var components = URLComponents(url: Cloud.site.appendingPathComponent("api/tts"), resolvingAgainstBaseURL: false)!
            components.queryItems = [URLQueryItem(name: "text", value: text), URLQueryItem(name: "zh", value: voice), URLQueryItem(name: "en", value: voice)]
            guard let url = components.url else { throw Importer.invalid }
            let (audio, response) = try await session.data(from: url)
            guard (response as? HTTPURLResponse)?.statusCode == 200, response.mimeType == "audio/mpeg", audio.count > 96 else {
                throw ReaderIssue("Speech unavailable. Retry or use the device voice.")
            }
            return audio
        }
        pending[key] = task
        defer { if pending[key] == task { pending[key] = nil } }
        if access == .onDemand { return try await task.value }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }
}


struct ChapterAudio {
    let file: URL
    let starts: [Double]

    func passage(at time: Double) -> Int {
        var low = 0, high = starts.count
        while low + 1 < high {
            let mid = (low + high) / 2
            if starts[mid] <= time + 0.001 { low = mid } else { high = mid }
        }
        return low
    }
}

extension SpeechFiles {
    private func trackURL(book: String, chapter: Int, voice: String) -> URL {
        folder.appendingPathComponent("\(book)-\(chapter)-\(voice).m4a")
    }

    func prepared(book: String, chapter: Int, voice: String, count: Int) -> ChapterAudio? {
        let current = trackURL(book: book, chapter: chapter, voice: voice)
        let legacy = current.deletingPathExtension().appendingPathExtension("caf")
        for url in [current, legacy] {
            guard FileManager.default.fileExists(atPath: url.path),
                  let data = try? Data(contentsOf: url.appendingPathExtension("json")),
                  let starts = try? JSONDecoder().decode([Double].self, from: data),
                  starts.count == count, !starts.isEmpty else { continue }
            return ChapterAudio(file: url, starts: starts)
        }
        return nil
    }

    func cachedChapters(book: Book, voice: String) -> Set<Int> {
        var result = Set<Int>()
        for i in book.chapters.indices {
            if Task.isCancelled { break }
            if prepared(book: book.id, chapter: i, voice: voice, count: book.chapters[i].passages.count) != nil {
                result.insert(i)
            }
        }
        return result
    }

    private nonisolated static func trimmedAudio(_ file: URL) throws -> AVAudioPCMBuffer {
        let rate = 24000.0
        let input = try AVAudioFile(forReading: file)
        guard input.processingFormat.sampleRate == rate, input.processingFormat.channelCount == 1,
              input.length > 0, input.length < 24000 * 240,
              let buffer = AVAudioPCMBuffer(pcmFormat: input.processingFormat, frameCapacity: AVAudioFrameCount(input.length))
        else { throw ReaderIssue("Unexpected voice format.") }
        try input.read(into: buffer)
        guard let samples = buffer.floatChannelData?[0] else { throw Importer.invalid }
        let total = Int(buffer.frameLength)
        var first = 0, last = total
        while first < last && abs(samples[first]) < 0.001 { first += 1 }
        while last > first && abs(samples[last - 1]) < 0.001 { last -= 1 }
        guard last > first else { throw ReaderIssue("Empty speech response.") }
        first = max(0, first - 1200)
        last = min(total, last + 2400)
        let frames = last - first
        if first > 0 { memmove(samples, samples.advanced(by: first), frames * MemoryLayout<Float>.size) }
        buffer.frameLength = AVAudioFrameCount(frames)
        return buffer
    }

    // A short, trimmed PCM clip is held in memory only for immediate playback.
    private nonisolated static func playbackData(_ file: URL) throws -> Data {
        let buffer = try trimmedAudio(file)
        let frames = Int(buffer.frameLength)
        var result = Data(capacity: 44 + frames * 2)
        func u32(_ value: Int) {
            var word = UInt32(value).littleEndian
            withUnsafeBytes(of: &word) { result.append(contentsOf: $0) }
        }
        result.append(contentsOf: "RIFF".utf8)
        u32(36 + frames * 2)
        result.append(contentsOf: "WAVEfmt ".utf8)
        u32(16)
        u32(0x00010001)
        u32(24000)
        u32(48000)
        u32(0x00100002)
        result.append(contentsOf: "data".utf8)
        u32(frames * 2)
        guard let samples = buffer.floatChannelData?[0] else { throw Importer.invalid }
        var pcm = [Int16](repeating: 0, count: frames)
        for i in 0..<frames {
            pcm[i] = Int16(clamping: Int((samples[i] * 32768).rounded())).littleEndian
        }
        pcm.withUnsafeBytes { result.append(contentsOf: $0) }
        return result
    }

    func playback(book: Book, at cursor: Position, voice: String,
                  access: SpeechAccess = .onDemand) async throws -> PlaybackSource {
        let chapter = book.chapters[cursor.chapter]
        if let track = prepared(book: book.id, chapter: cursor.chapter, voice: voice, count: chapter.passages.count) {
            return .track(track)
        }
        let file = try await clip(chapter.passages[cursor.passage], voice: voice,
                                  owner: CacheOwner(book: book.id, chapter: cursor.chapter), access: access)
        try Task.checkCancellation()
        return .passage(try Self.playbackData(file))
    }

    func assemble(book: String, chapter: Int, voice: String, files: [URL]) async throws {
        let destination = trackURL(book: book, chapter: chapter, voice: voice)
        guard !files.isEmpty else { throw Importer.invalid }
        if prepared(book: book, chapter: chapter, voice: voice, count: files.count) != nil { return }
        let task = Task.detached(priority: .utility) {
            try Self.encode(destination: destination, files: files)
        }
        try await withTaskCancellationHandler(operation: { try await task.value }, onCancel: { task.cancel() })
    }

    private nonisolated static func encode(destination: URL, files: [URL]) throws {
        let folder = destination.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let temporary = folder.appendingPathComponent(UUID().uuidString + ".m4a")
        defer { try? FileManager.default.removeItem(at: temporary) }
        var starts: [Double] = []
        let rate = 24000.0
        var writtenFrames: Int64 = 0
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: rate,
            AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 64_000
        ]
        // Stream one decoded passage at a time, never the entire book in RAM.
        do {
            let output = try AVAudioFile(forWriting: temporary, settings: settings)
            for file in files {
                try Task.checkCancellation()
                let buffer = try trimmedAudio(file)
                starts.append(Double(writtenFrames) / rate)
                try output.write(from: buffer)
                writtenFrames += Int64(buffer.frameLength)
            }
        }
        try Task.checkCancellation()
        // Reopen after the encoder has finalized the M4A container. Encoders
        // can buffer packets, so passage times use the submitted PCM frames.
        let check = try AVAudioFile(forReading: temporary)
        guard check.fileFormat.streamDescription.pointee.mFormatID == kAudioFormatMPEG4AAC,
              check.fileFormat.sampleRate == rate,
              abs(check.length - writtenFrames) <= 4096 else {
            throw ReaderIssue("Could not verify the chapter audio.")
        }
        let manager = FileManager.default
        try manager.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: temporary.path)
        if manager.fileExists(atPath: destination.path) {
            _ = try manager.replaceItemAt(destination, withItemAt: temporary)
        } else {
            try manager.moveItem(at: temporary, to: destination)
        }
        try JSONEncoder().encode(starts).write(to: destination.appendingPathExtension("json"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}


enum PlaybackSource {
    case track(ChapterAudio)
    case passage(Data)
}
