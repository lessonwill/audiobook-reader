import Foundation
import CryptoKit
import Compression
import NaturalLanguage

struct ReaderIssue: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

struct Chapter: Codable {
    let title: String
    let passages: [String]
}

struct Book: Codable, Identifiable {
    let id: String
    let title: String
    let chapters: [Chapter]
}

struct Position: Codable, Equatable {
    var chapter = 0
    var passage = 0
    var seconds = 0.0
    var playedFromStart: Bool?
}

extension Data {
    var fingerprint: String { SHA256.hash(data: self).map { String(format: "%02x", $0) }.joined() }
}

enum Importer {
    static let limit = 50 * 1024 * 1024
    static let invalid = ReaderIssue("This book is damaged, protected, or uses an unsupported encoding.")
    static func decode(_ bytes: Data) throws -> String {
        if bytes.starts(with: [255,254]) || bytes.starts(with: [254,255]) {
            if let text = String(data: bytes, encoding: .utf16) { return text }
        }
        for encoding in [String.Encoding.utf8, String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))), .windowsCP1252] {
            if let text = String(data: bytes, encoding: encoding) { return text }
        }
        throw invalid
    }

    static func parse(_ data: Data, name: String) throws -> Book {
        guard !data.isEmpty, data.count <= limit else { throw ReaderIssue("Choose a nonempty file up to 50 MB.") }
        let file = name as NSString
        var title = (file.lastPathComponent as NSString).deletingPathExtension
        var chapters: [Chapter] = []
        switch file.pathExtension.lowercased() {
        case "txt": chapters = divide(try decode(data))
        case "mobi", "azw", "azw3", "amz3":
            let result = try PalmBook.read(data)
            if !result.0.isEmpty { title = result.0 }
            chapters = divide(cleanHTML(result.1))
        case "epub":
            var archive = try EBookZip(data)
            let container = try archive.xml("META-INF/container.xml")
            guard let opf = container.package else { throw invalid }
            let package = try archive.xml(opf)
            if !package.title.isEmpty { title = package.title }
            let folder = (opf as NSString).deletingLastPathComponent
            for id in package.spine {
                guard let href = package.items[id] else { throw invalid }
                let raw = href.components(separatedBy: "#")[0]
                let path = (folder as NSString).appendingPathComponent(raw.removingPercentEncoding ?? raw)
                let normalized = (("/" + path) as NSString).standardizingPath
                let html = try decode(archive.get(String(normalized.dropFirst())))
                let text = cleanHTML(html)
                let parts = passages(text)
                if !parts.isEmpty {
                    chapters.append(Chapter(title: String(parts[0].prefix(48)), passages: parts))
                }
            }
        default: throw ReaderIssue("Choose TXT, EPUB, MOBI or AZW3.")
        }
        guard !chapters.isEmpty else { throw invalid }
        return Book(id: data.fingerprint, title: title, chapters: chapters)
    }

    static func cleanHTML(_ source: String) -> String {
        var value = source
        for (pattern, replacement) in [
            (#"(?is)<(head|script|style|svg)\b[^>]*>.*?</\1\s*>"#, ""),
            (#"(?i)</?(p|div|section|br|h[1-6]|li|blockquote)\b[^>]*>"#, "\n"),
            (#"<[^>]+>"#, "")
        ] {
            value = value.replacingOccurrences(of: pattern, with: replacement, options: .regularExpression)
        }
        for (token, char) in [("&nbsp;", " "), ("&quot;", "\""), ("&apos;", "'"), ("&lt;", "<"), ("&gt;", ">"), ("&amp;", "&")] {
            value = value.replacingOccurrences(of: token, with: char)
        }
        return value
    }

    static func divide(_ text: String) -> [Chapter] {
        var result: [Chapter] = []
        var lines: [String] = []
        var heading = ""
        var count = 0
        func flush() {
            let chunks = passages(lines.joined(separator: "\n"))
            if !chunks.isEmpty {
                result.append(Chapter(title: heading.isEmpty ? "Part \(result.count + 1)" : heading, passages: chunks))
            }
            heading = ""
            lines = []
            count = 0
        }
        for row in text.split(whereSeparator: { $0.isNewline }) {
            let line = row.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            let isHeading = line.utf16.count < 100 && line.range(of: #"(?i)^(chapter\s+[\divxlc]+\b|\x{7B2C}.{1,16}[\x{7AE0}\x{8282}\x{56DE}\x{5377}\x{90E8}])"#, options: .regularExpression) != nil
            if isHeading || (heading.isEmpty && count >= 6000) { flush() }
            if isHeading { heading = line }
            lines.append(line)
            count += line.utf16.count
        }
        flush()
        return result
    }

    static func passages(_ text: String) -> [String] {
        let tokenizer = NLTokenizer(unit: .sentence)
        var result: [String] = []
        for paragraph in text.split(whereSeparator: { $0.isNewline }) {
            let line = paragraph.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !line.isEmpty else { continue }
            tokenizer.string = line
            var piece = ""
            tokenizer.enumerateTokens(in: line.startIndex..<line.endIndex) { range, _ in
                let sentence = line[range]
                // A short opening request lets new books start before long passages render.
                let target = result.count < 2 ? 40 : 180
                if !piece.isEmpty && piece.utf16.count + sentence.utf16.count > target {
                    result.append(piece)
                    piece = ""
                }
                for char in sentence {
                    let opening = result.count < 2
                    let atBreak = piece.last.map { $0.isPunctuation || $0.isWhitespace } ?? false
                    if (opening && piece.utf16.count >= 28 && atBreak) ||
                        piece.utf16.count + String(char).utf16.count > (opening ? 64 : 240) {
                        result.append(piece)
                        piece = ""
                    }
                    piece.append(char)
                }
                return true
            }
            if !piece.isEmpty { result.append(piece) }
        }
        return result.filter { $0.rangeOfCharacter(from: .alphanumerics) != nil }
    }
}

private class PackageXML: NSObject, XMLParserDelegate {
    var package: String?
    var items = [String:String]()
    var spine = [String]()
    var title = ""
    private var inTitle = false
    func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName: String?, attributes attrs: [String:String] = [:]) {
        switch elementName.split(separator: ":").last {
        case "rootfile": if package == nil { package = attrs["full-path"] }
        case "item": if let id = attrs["id"] { items[id] = attrs["href"] }
        case "itemref": if let id = attrs["idref"] { spine.append(id) }
        case "title": inTitle = title.isEmpty
        default: break
        }
    }
    func parser(_ parser: XMLParser, foundCharacters string: String) {
        if inTitle { title += string }
    }
    func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName: String?) {
        if elementName.split(separator: ":").last == "title" { inTitle = false }
    }
}

private extension Data {
    func number(_ start: Int, _ count: Int = 2, little: Bool = false) throws -> Int {
        guard start >= 0, start + count <= self.count else { throw Importer.invalid }
        var value = 0
        for i in 0..<count { value = value * 256 + Int(self[start + (little ? count - i - 1 : i)]) }
        return value
    }
    func section(_ start: Int, _ length: Int) throws -> Data {
        guard start >= 0, length >= 0, start + length <= count else { throw Importer.invalid }
        return subdata(in: start..<(start + length))
    }
}

// Read only spine resources. Never extract untrusted paths to the file system.
private struct EBookZip {
    let data: Data
    var files = [String:Int]()
    var remaining = 96 * 1024 * 1024
    init(_ bytes: Data) throws {
        data = bytes
        guard let e = bytes.range(of: Data([80,75,5,6]), options: .backwards)?.lowerBound else { throw Importer.invalid }
        var offset = try bytes.number(e + 16, 4, little: true)
        let count = try bytes.number(e + 10, little: true)
        for _ in 0..<count {
            guard try bytes.number(offset, 4, little: true) == 0x02014b50 else { throw Importer.invalid }
            let n = try bytes.number(offset + 28, little: true)
            let key = try bytes.section(offset + 46, n)
            files[String(decoding: key, as: UTF8.self)] = offset
            offset += try 46 + n + bytes.number(offset + 30, little: true) + bytes.number(offset + 32, little: true)
        }
    }
    mutating func get(_ key: String) throws -> Data {
        guard let p = files[key] else { throw Importer.invalid }
        let method = try data.number(p + 10, little: true)
        let size = try data.number(p + 24, 4, little: true)
        let packed = try data.number(p + 20, 4, little: true)
        let h = try data.number(p + 42, 4, little: true)
        guard size <= remaining, packed > 0, size > 0, try data.number(p + 8, little: true) & 1 == 0 else { throw Importer.invalid }
        remaining -= size
        let start = try h + 30 + data.number(h + 26, little: true) + data.number(h + 28, little: true)
        let raw = try data.section(start, packed)
        if method == 0 && size == packed { return raw }
        guard method == 8 else { throw Importer.invalid }
        var output = Data(count: size + 1)
        let written = output.withUnsafeMutableBytes { (dst: UnsafeMutableRawBufferPointer) in
            raw.withUnsafeBytes { (src: UnsafeRawBufferPointer) in
                compression_decode_buffer(dst.bindMemory(to: UInt8.self).baseAddress!, size + 1, src.bindMemory(to: UInt8.self).baseAddress!, packed, nil, COMPRESSION_ZLIB)
            }
        }
        guard written == size else { throw Importer.invalid }
        output.removeLast()
        return output
    }
    mutating func xml(_ path: String) throws -> PackageXML {
        let parser = XMLParser(data: try get(path))
        let delegate = PackageXML()
        parser.shouldResolveExternalEntities = false
        parser.delegate = delegate
        guard parser.parse() else { throw Importer.invalid }
        return delegate
    }
}

private enum PalmBook {
    static func read(_ bytes: Data) throws -> (String, String) {
        let count = try bytes.number(76)
        guard count >= 2 else { throw Importer.invalid }
        var entries = try (0..<count).map { try bytes.number(78 + 8 * $0, 4) }
        entries.append(bytes.count)
        func record(_ index: Int) throws -> Data {
            guard index < count else { throw Importer.invalid }
            return try bytes.section(entries[index], entries[index + 1] - entries[index])
        }
        let header = try record(0)
        let compression = try header.number(0)
        let size = try header.number(4, 4)
        let records = try header.number(8)
        guard try header.number(12) == 0, (1...2).contains(compression),
              try header.section(16,4) == Data("MOBI".utf8),
              records < count, size > 0, size <= 96 * 1024 * 1024 else { throw Importer.invalid }
        let headerSize = try header.number(20, 4)
        let flags = headerSize >= 228 ? try header.number(242) : 0
        let name = try? header.section(header.number(84,4), header.number(88,4))
        var output = [UInt8]()
        for n in 0..<records {
            let raw = try record(n + 1)
            var end = raw.count
            var active = flags >> 1
            while active != 0 {
                if active & 1 != 0 {
                    var trailing = 0
                    for i in 0..<min(4, end) {
                        let b = Int(raw[end - i - 1])
                        trailing |= (b & 127) << (i * 7)
                        if b >= 128 { break }
                    }
                    guard trailing > 0, trailing <= end else { throw Importer.invalid }
                    end -= trailing
                }
                active >>= 1
            }
            if flags & 1 != 0 {
                guard end > 0 else { throw Importer.invalid }
                end -= Int(raw[end - 1] & 3) + 1
            }
            guard end >= 0 else { throw Importer.invalid }
            var i = 0
            while i < end && output.count < size {
                let b = Int(raw[i])
                i += 1
                if compression == 1 || b == 0 || (9...127).contains(b) {
                    output.append(UInt8(b))
                } else if b < 9 {
                    guard i + b <= end else { throw Importer.invalid }
                    output += raw[i..<(i + b)]
                    i += b
                } else if b < 192 {
                    guard i < end else { throw Importer.invalid }
                    let pair = ((b & 63) << 8) + Int(raw[i])
                    i += 1
                    let distance = pair >> 3
                    guard distance > 0, distance <= output.count else { throw Importer.invalid }
                    for _ in 0..<((pair & 7) + 3) { output.append(output[output.count - distance]) }
                } else {
                    output += [32, UInt8(b ^ 128)]
                }
            }
        }
        guard output.count >= size else { throw Importer.invalid }
        var text = Data(output.prefix(size))
        if try header.number(36, 4) == 8, headerSize >= 184, try header.number(196, 4) > 1 {
            let flow = try record(header.number(192, 4))
            guard try flow.section(0, 4) == Data("FDST".utf8) else { throw Importer.invalid }
            let first = try flow.number(12, 4)
            text = try text.section(first, flow.number(16, 4) - first)
        }
        return (name.flatMap { try? Importer.decode($0) } ?? "", try Importer.decode(text))
    }
}
