import Foundation

struct CacheOwner: Hashable {
    let book: String
    let chapter: Int

    func fileName(_ clip: String) -> String {
        "\(book)-\(chapter)-\(clip)"
    }
}

struct CacheUsage {
    var bytes: Int64 = 0
    var chapters: [Int: Int64] = [:]

    static func label(_ bytes: Int64) -> String {
        bytes == 0 ? "0 KB" : ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}

// Order is most recently completed first, independently for each book.
struct FinishedChapters: Codable {
    private var history: [String: [Int]] = [:]

    func contains(_ chapter: Int, in book: String) -> Bool {
        history[book]?.contains(chapter) == true
    }

    mutating func finish(_ chapter: Int, in book: String) {
        history[book, default: []].removeAll { $0 == chapter }
        history[book, default: []].insert(chapter, at: 0)
    }

    mutating func forget(_ book: String, chapters: Set<Int>? = nil) {
        guard let chapters else { history[book] = nil; return }
        history[book]?.removeAll { chapters.contains($0) }
        if history[book]?.isEmpty == true { history[book] = nil }
    }

    func candidates(keeping count: Int) -> [String: Set<Int>] {
        history.compactMapValues { order in
            let older = Set(order.dropFirst(max(0, count)))
            return older.isEmpty ? nil : older
        }
    }
}

// Only regular files inside the narration cache are eligible for removal.
// Keep the book library, positions and temporary work directories separate.
actor CacheStorage {
    private let directory: URL
    private let voices: [String]

    init(directory: URL, voices: [String]) {
        self.directory = directory
        self.voices = voices
    }

    private struct Entry {
        let url: URL
        let size: Int64
        let owners: Set<CacheOwner>
        var node: UInt64? = nil
    }

    private func isHash(_ value: Substring) -> Bool {
        value.count == 64 && value.allSatisfy { $0.isHexDigit }
    }

    // Include orphaned narration after a book was removed. Never recurse into
    // directories or remove unrecognized files, even inside the cache folder.
    private func cacheFiles() throws -> [Entry] {
        let fm = FileManager.default
        guard fm.fileExists(atPath: directory.path) else { return [] }
        let urls = try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        var entries: [Entry] = []
        for url in urls {
            try Task.checkCancellation()
            let name = url.lastPathComponent
            var owners = Set<CacheOwner>()
            if !(name.hasSuffix(".mp3") && isHash(name.dropLast(4))) {
                let fields = name.split(separator: "-", maxSplits: 2, omittingEmptySubsequences: false)
                guard fields.count == 3, isHash(fields[0]), let index = Int(fields[1]), index >= 0 else { continue }
                let suffix = fields[2]
                let track = [".m4a", ".caf", ".m4a.json", ".caf.json"].contains(where: suffix.hasSuffix)
                guard track || (suffix.hasSuffix(".mp3") && isHash(suffix.dropLast(4))) else { continue }
                owners.insert(CacheOwner(book: String(fields[0]), chapter: index))
            }
            guard let attr = try? fm.attributesOfItem(atPath: url.path),
                  attr[.type] as? FileAttributeType == .typeRegular,
                  let size = attr[.size] as? NSNumber else { continue }
            entries.append(Entry(url: url, size: size.int64Value, owners: owners,
                                 node: (attr[.systemFileNumber] as? NSNumber)?.uint64Value))
        }
        return entries
    }

    // Count shared MP3s and hard links just once, even across different books.
    func totalBytes() throws -> Int64 {
        var seen = Set<UInt64>()
        var bytes: Int64 = 0
        for file in try cacheFiles() {
            if let node = file.node, !seen.insert(node).inserted { continue }
            bytes += file.size
        }
        return bytes
    }

    func removeAll() throws {
        for file in try cacheFiles() {
            try FileManager.default.removeItem(at: file.url)
        }
    }

    private func inventory(_ library: [String: URL]) throws -> [Entry] {
        var entries: [Entry] = []
        var legacy: [String: Int64] = [:]
        for file in try cacheFiles() {
            if let owner = file.owners.first {
                if library[owner.book] != nil { entries.append(file) }
            } else {
                legacy[file.url.lastPathComponent] = file.size
            }
        }

        // Build 3 used a shared voice + text hash for MP3s. Reconstruct ownership
        // only when such files exist, without putting book text in filenames.
        if !legacy.isEmpty {
            var owners: [String: Set<CacheOwner>] = [:]
            for (id, path) in library {
                let book = try JSONDecoder().decode(Book.self, from: Data(contentsOf: path))
                for (index, chapter) in book.chapters.enumerated() {
                    try Task.checkCancellation()
                    for text in chapter.passages {
                        for voice in voices {
                            let name = Data((voice + "\n" + text).utf8).fingerprint + ".mp3"
                            if legacy[name] != nil {
                                owners[name, default: []].insert(CacheOwner(book: id, chapter: index))
                            }
                        }
                    }
                }
            }
            for (name, refs) in owners {
                entries.append(Entry(url: directory.appendingPathComponent(name), size: legacy[name]!, owners: refs))
            }
        }
        return entries
    }

    func usage(_ library: [String: URL]) throws -> [String: CacheUsage] {
        var result = Dictionary(uniqueKeysWithValues: library.keys.map { ($0, CacheUsage()) })
        for file in try inventory(library) {
            var counted = Set<String>()
            for ref in file.owners {
                if counted.insert(ref.book).inserted { result[ref.book]?.bytes += file.size }
                result[ref.book]?.chapters[ref.chapter, default: 0] += file.size
            }
        }
        return result
    }

    func remove(_ library: [String: URL], book: String, chapters: Set<Int>?) throws {
        let fm = FileManager.default
        for file in try inventory(library) {
            try Task.checkCancellation()
            let targets = file.owners.filter { $0.book == book && (chapters?.contains($0.chapter) ?? true) }
            guard !targets.isEmpty else { continue }
            // Retain other owners of shared legacy audio before unlinking the old name.
            for owner in file.owners.subtracting(targets) {
                let other = directory.appendingPathComponent(owner.fileName(file.url.lastPathComponent))
                if !fm.fileExists(atPath: other.path) { try fm.linkItem(at: file.url, to: other) }
            }
            try fm.removeItem(at: file.url)
        }
    }
}
