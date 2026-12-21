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
    static let session = URLSession(configuration: .ephemeral)

    private static func request(_ path: String, body: [String: String]? = nil) async throws -> Data {
        var req = URLRequest(url: site.appendingPathComponent(path))
        if let body {
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode
        guard status == 200 else {
            throw ReaderIssue(status == 401 ? "Check your reader account or sign in again." : "The bookshelf is unavailable.")
        }
        return data
    }

    static func login(username: String, password: String) async throws -> [RemoteBook] {
        let salt = Array("audiobook-reader:\(username.lowercased())".utf8)
        var key = [UInt8](repeating: 0, count: 32)
        let status = password.withCString { ptr in
            CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), ptr, password.utf8.count, salt, salt.count,
                                 CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256), 600_000, &key, 32)
        }
        guard status == 0 else { throw ReaderIssue("Could not prepare sign-in.") }
        _ = try await request("api/auth/login", body: ["username": username, "dk": key.map { String(format: "%02x", $0) }.joined()])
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

    static func logout() async {
        _ = try? await request("api/auth/logout", body: [:])
        session.configuration.httpCookieStorage?.removeCookies(since: .distantPast)
    }
}

actor SpeechFiles {
    static let shared = SpeechFiles()
    private let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Narration")
    private var pending: [String: Task<URL, Error>] = [:]

    func clip(_ text: String, voice: String) async throws -> URL {
        let id = Data((voice + "\n" + text).utf8).fingerprint
        let file = folder.appendingPathComponent(id + ".mp3")
        if FileManager.default.fileExists(atPath: file.path) { return file }
        if let task = pending[id] { return try await task.value }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let task = Task<URL, Error> {
            var components = URLComponents(url: Cloud.site.appendingPathComponent("api/tts"), resolvingAgainstBaseURL: false)!
            components.queryItems = [URLQueryItem(name: "text", value: text), URLQueryItem(name: "zh", value: voice), URLQueryItem(name: "en", value: voice)]
            guard let url = components.url else { throw Importer.invalid }
            let (audio, response) = try await Cloud.session.data(from: url)
            guard (response as? HTTPURLResponse)?.statusCode == 200, response.mimeType == "audio/mpeg", audio.count > 96 else {
                throw ReaderIssue("Speech unavailable. Retry or use the device voice.")
            }
            try audio.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return file
        }
        pending[id] = task
        defer { pending[id] = nil }
        return try await task.value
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
        folder.appendingPathComponent("\(book)-\(chapter)-\(voice).caf")
    }

    func prepared(book: String, chapter: Int, voice: String, count: Int) -> ChapterAudio? {
        let url = trackURL(book: book, chapter: chapter, voice: voice)
        guard FileManager.default.fileExists(atPath: url.path),
              let data = try? Data(contentsOf: url.appendingPathExtension("json")),
              let starts = try? JSONDecoder().decode([Double].self, from: data),
              starts.count == count, !starts.isEmpty else { return nil }
        return ChapterAudio(file: url, starts: starts)
    }

    func assemble(book: String, chapter: Int, voice: String, files: [URL]) throws {
        let destination = trackURL(book: book, chapter: chapter, voice: voice)
        guard !files.isEmpty else { throw Importer.invalid }
        let temporary = folder.appendingPathComponent(UUID().uuidString + ".caf")
        defer { try? FileManager.default.removeItem(at: temporary) }
        var starts: [Double] = []
        let rate = 24000.0
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate,
            AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false
        ]
        // Stream one decoded passage at a time, never the entire book in RAM.
        do {
            let output = try AVAudioFile(forWriting: temporary, settings: settings)
            for file in files {
                try Task.checkCancellation()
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
                starts.append(Double(output.framePosition) / rate)
                let frames = last - first
                if first > 0 { memmove(samples, samples.advanced(by: first), frames * MemoryLayout<Float>.size) }
                buffer.frameLength = AVAudioFrameCount(frames)
                try output.write(from: buffer)
            }
        }
        try Task.checkCancellation()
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
