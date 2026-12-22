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
    }

    private func inventory(_ library: [String: URL]) throws -> [Entry] {
        let fm = FileManager.default
        guard fm.fileExists(atPath: directory.path) else { return [] }
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]
        let files = try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys))
        var entries: [Entry] = []
        var legacy: [String: Int64] = [:]
        for url in files {
            try Task.checkCancellation()
            guard let meta = try? url.resourceValues(forKeys: keys),
                  meta.isRegularFile == true, meta.isSymbolicLink != true, let length = meta.fileSize else { continue }
            let name = url.lastPathComponent
            if name.hasSuffix(".mp3") && name.count == 68 {
                legacy[name] = Int64(length)
                continue
            }
            let fields = name.split(separator: "-", maxSplits: 2, omittingEmptySubsequences: false)
            guard fields.count == 3, let index = Int(fields[1]), index >= 0 else { continue }
            let id = String(fields[0])
            guard library[id] != nil,
                  [".m4a", ".caf", ".m4a.json", ".caf.json", ".mp3"].contains(where: name.hasSuffix) else { continue }
            entries.append(Entry(url: url, size: Int64(length), owners: [CacheOwner(book: id, chapter: index)]))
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
