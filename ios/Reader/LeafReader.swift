import SwiftUI
import UniformTypeIdentifiers

@main
struct LeafReaderApp: App {
    @StateObject private var playback = Playback()

    var body: some Scene {
        WindowGroup {
            LibraryView()
                .environmentObject(playback)
                .tint(Color.accentColor)
        }
    }
}

private struct Cover: View {
    let title: String
    var large = false
    var body: some View {
        ZStack {
            LinearGradient(colors: [Color(red: 0.12, green: 0.38, blue: 0.35), Color(red: 0.05, green: 0.17, blue: 0.21)], startPoint: .topLeading, endPoint: .bottomTrailing)
            VStack(alignment: .leading) {
                Text(title).font(.system(large ? .title2 : .caption, design: .serif).bold()).lineLimit(3)
                Spacer()
                Image(systemName: "waveform").font(large ? .title2 : .caption)
            }.padding(large ? 20 : 8).foregroundStyle(.white).frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(width: large ? 148 : 62, height: large ? 193 : 83)
        .clipShape(RoundedRectangle(cornerRadius: large ? 14 : 7))
        .shadow(color: .black.opacity(0.14), radius: 4, y: 3)
    }
}

private struct LibraryView: View {
    @EnvironmentObject var audio: Playback
    @State private var files = false
    @State private var cloud = false
    @State private var reading = false
    @State private var deleting: ShelfEntry?

    var body: some View {
        NavigationStack {
            List {
                if audio.shelf.isEmpty {
                    Section {
                        VStack(spacing: 20) {
                            Cover(title: "Leaf\nReader", large: true)
                            Text("Your next listen").font(.title2.bold())
                            Text("Import a book from Files or download one from your existing reader account.")
                                .multilineTextAlignment(.center).foregroundStyle(.secondary)
                            Button("Choose a book") { files = true }
                                .buttonStyle(.borderedProminent)
                            Button("Cloud library") { cloud = true }.buttonStyle(.bordered)
                            Text("TXT · EPUB · MOBI · AZW3").font(.caption).foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 30).frame(maxWidth: .infinity)
                    }.listRowBackground(Color.clear)
                }
                ForEach(audio.shelf) { entry in
                    Button {
                        audio.open(entry)
                        reading = audio.book?.id == entry.id
                    } label: {
                        HStack(spacing: 15) {
                            Cover(title: entry.title)
                            VStack(alignment: .leading, spacing: 6) {
                                Text(entry.title).font(.headline).foregroundStyle(.primary).lineLimit(2)
                                Text("\(entry.chapters) chapters").font(.subheadline).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Image(systemName: audio.book?.id == entry.id && audio.playing ? "waveform" : "chevron.right")
                        }.padding(.vertical, 6)
                    }
                    .swipeActions {
                        Button("Remove", role: .destructive) { deleting = entry }
                    }
                }
            }
            .navigationTitle("Library")
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button { cloud = true } label: { Label("Cloud library", systemImage: "icloud.and.arrow.down") }
                    Button { files = true } label: { Label("Import", systemImage: "plus") }
                }
            }
            .overlay { if audio.importing { ProgressView("Importing").padding().background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14)) } }
            .safeAreaInset(edge: .bottom) {
                if let book = audio.book {
                    HStack {
                        Button { reading = true } label: {
                            VStack(alignment: .leading) {
                                Text(book.title).bold().lineLimit(1)
                                Text(audio.chapter?.title ?? "").font(.caption).lineLimit(1)
                            }.frame(maxWidth: .infinity, alignment: .leading)
                        }
                        PlayButton()
                    }.padding().background(.regularMaterial)
                }
            }
            .navigationDestination(isPresented: $reading) { ReadingView() }
            .fileImporter(isPresented: $files, allowedContentTypes: [.data]) { result in
                switch result {
                case .success(let url):
                    Task {
                        await audio.importFile(url)
                        reading = audio.message == nil && audio.book != nil
                    }
                case .failure(let error): audio.message = error.localizedDescription
                }
            }
            .confirmationDialog("Remove the local book and its position?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), presenting: deleting) { item in
                Button("Remove from device", role: .destructive) { audio.delete(item) }
            }
            .sheet(isPresented: $cloud) { CloudView { reading = true } }
        }
        .alert("Leaf Reader", isPresented: Binding(get: { audio.message != nil }, set: { if !$0 { audio.message = nil } })) {
            Button("OK") { audio.message = nil }
        } message: { Text(audio.message ?? "") }
    }
}

private struct CloudView: View {
    @EnvironmentObject var audio: Playback
    @Environment(\.dismiss) var dismiss
    let didOpen: () -> Void
    @State private var username = ""
    @State private var password = ""
    @State private var account: String?
    @State private var entries: [RemoteBook] = []
    @State private var problem = ""
    @State private var busy = false
    @State private var checking = true
    @State private var registering = false
    @State private var registrationEnabled = false
    @State private var code = ""
    @State private var sentTo = ""
    @State private var sending = false
    @State private var resendAt = Date.distantPast
    @State private var selecting = false
    @State private var selected = Set<String>()
    @State private var transfer: Task<Void, Never>?
    @State private var progress = 0
    @State private var total = 0
    @State private var downloading = ""
    @State private var summary = ""
    @State private var failed = [String: String]()

    private var trimmedName: String { username.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var email: String { trimmedName.lowercased() }
    private var validEmail: Bool {
        email.utf8.count <= 64 && email.range(of: #"^[a-z0-9._+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$"#, options: .regularExpression) != nil
    }
    private var canSubmit: Bool {
        if !registering { return !trimmedName.isEmpty && !password.isEmpty }
        return registrationEnabled && validEmail && sentTo == email && code.count == 6 && password.count >= 8
    }

    private func handle(_ error: Error) {
        if error is Cloud.SignedOut { signOut() }
        problem = error.localizedDescription
    }

    private func signOut() {
        Cloud.logout()
        account = nil
        entries = []
        username = ""
        password = ""
        problem = ""
        checking = false
        selecting = false
        selected.removeAll()
        failed.removeAll()
        summary = ""
        registering = false
        code = ""
        sentTo = ""
    }

    private func restore() async {
        checking = true
        problem = ""
        defer { checking = false }
        do {
            account = try await Cloud.savedUser()
            if account != nil { entries = try await Cloud.library() }
        } catch { handle(error) }
    }

    private func sendCode() {
        guard registrationEnabled, validEmail, !busy, !sending, resendAt <= Date() else { return }
        sending = true
        problem = ""
        code = ""
        sentTo = ""
        Task {
            defer { sending = false }
            do {
                try await Cloud.sendCode(to: email)
                sentTo = email
                resendAt = Date().addingTimeInterval(60)
            } catch { handle(error) }
        }
    }

    private func signIn() {
        guard !busy, !checking, !sending, canSubmit else { return }
        busy = true
        problem = ""
        Task {
            defer { busy = false; password = ""; code = "" }
            do {
                account = try await Cloud.login(username: registering ? email : trimmedName, password: password,
                                                registrationCode: registering ? code : nil)
                registering = false
                sentTo = ""
                entries = try await Cloud.library()
            } catch { handle(error) }
        }
    }

    private func download(_ books: [RemoteBook], open: Bool = false) {
        guard transfer == nil, !books.isEmpty else { return }
        problem = ""
        summary = ""
        failed.removeAll()
        selecting = false
        selected.removeAll()
        total = books.count
        progress = 0
        downloading = books[0].meta.title
        transfer = Task { @MainActor in
            defer { transfer = nil }
            for item in books {
                if Task.isCancelled { break }
                downloading = item.meta.title
                do {
                    let book = try await Cloud.download(item)
                    try Task.checkCancellation()
                    try audio.install(book, openAfterImport: open)
                    if open {
                        dismiss()
                        didOpen()
                        return
                    }
                } catch {
                    if Task.isCancelled { break }
                    if error is Cloud.SignedOut { handle(error); return }
                    failed[item.id] = error.localizedDescription
                }
                progress += 1
            }
            let prefix = Task.isCancelled ? "Stopped. " : ""
            summary = "\(prefix)Saved \(progress - failed.count) of \(total) books."
        }
    }

    @ViewBuilder private var signInForm: some View {
        Section {
            TextField(registering ? "Email" : "Username or email", text: $username)
                .textContentType(registering ? .emailAddress : .username)
                .keyboardType(registering ? .emailAddress : .default)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            if registering {
                if !registrationEnabled {
                    Text("Email registration is not enabled yet. Existing accounts can still sign in.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                HStack {
                    TextField("6-digit code", text: $code)
                        .keyboardType(.numberPad).textContentType(.oneTimeCode)
                        .onChange(of: code) { value in
                            code = String(value.filter { $0.isASCII && $0.isNumber }.prefix(6))
                        }
                    TimelineView(.periodic(from: .now, by: 1)) { time in
                        let wait = max(0, Int(ceil(resendAt.timeIntervalSince(time.date))))
                        Button(sending ? "Sending..." : wait > 0 ? "Resend in \(wait)s" : "Send code", action: sendCode)
                            .buttonStyle(.bordered)
                            .disabled(!registrationEnabled || !validEmail || wait > 0)
                    }
                }
                if sentTo == email && !email.isEmpty {
                    Text("Check your email. The code expires in 10 minutes.").font(.footnote)
                }
            }
            SecureField(registering ? "Password (8 or more characters)" : "Password", text: $password)
                .textContentType(registering ? .newPassword : .password)
                .submitLabel(.go).onSubmit(signIn)
        } footer: {
            Text(registering ? "Verify your email and set a password for future sign-ins." :
                "Use your read.lessonwill.xyz account. You stay signed in until the session expires or you sign out.")
        }
        Section {
            Button(action: signIn) {
                HStack {
                    if busy { ProgressView().tint(.white) }
                    Text(registering ? (busy ? "Creating account..." : "Create account") :
                         (busy ? "Signing in..." : "Sign in")).fontWeight(.semibold)
                }
                .frame(maxWidth: .infinity, minHeight: 32)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(!canSubmit)
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
        }
        Section {
            Button(registering ? "Already registered? Sign in" : "Create an account") {
                registering.toggle()
                if registering {
                    registrationEnabled = false
                    Task {
                        do { registrationEnabled = try await Cloud.registrationAvailable() }
                        catch { if registering { handle(error) } }
                    }
                }
                password = ""
                code = ""
                problem = ""
            }
        }
    }

    @ViewBuilder private func library(_ user: String) -> some View {
        let local = Set(audio.shelf.map(\.id))
        let available = entries.filter { !local.contains($0.id) }
        Section {
            Label(user, systemImage: "person.crop.circle.fill")
            Button("Sign out", role: .destructive, action: signOut)
        }.disabled(transfer != nil)
        if transfer != nil {
            Section {
                ProgressView(value: Double(progress), total: Double(total))
                Text("\(progress) / \(total) · \(downloading)").font(.footnote).lineLimit(2)
                Button("Stop download") { transfer?.cancel() }
            }
        } else if !available.isEmpty {
            Section {
                HStack {
                    Button(selecting ? "Download selected (\(selected.count))" : "Download all (\(available.count))") {
                        download(selecting ? available.filter { selected.contains($0.id) } : available)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(selecting && selected.isEmpty)
                    Spacer()
                    Button(selecting ? "Cancel" : "Select") {
                        selecting.toggle()
                        selected.removeAll()
                    }.buttonStyle(.borderless)
                }
                if !failed.isEmpty {
                    Button("Retry failed (\(failed.count))") { download(available.filter { failed[$0.id] != nil }) }
                }
            } footer: { Text("Only books missing from this device will be downloaded. Keep this screen open.") }
        }
        if !summary.isEmpty { Text(summary).foregroundStyle(.secondary) }
        Section("Books (\(entries.count))") {
            if entries.isEmpty && problem.isEmpty { Text("No uploaded books.") }
            ForEach(entries) { item in
                let saved = local.contains(item.id)
                Button {
                    if selecting {
                        if !selected.insert(item.id).inserted { selected.remove(item.id) }
                    } else if let entry = audio.shelf.first(where: { $0.id == item.id }) {
                        audio.open(entry)
                        if audio.book?.id == item.id { dismiss(); didOpen() }
                    } else {
                        download([item], open: true)
                    }
                } label: {
                    HStack {
                        Image(systemName: saved ? "checkmark.icloud" : selecting ?
                              (selected.contains(item.id) ? "checkmark.circle.fill" : "circle") : "arrow.down.circle")
                        VStack(alignment: .leading) {
                            Text(item.meta.title)
                            if let error = failed[item.id] { Text(error).font(.caption).foregroundStyle(.red) }
                        }
                        Spacer()
                        if saved { Text("On device").font(.caption).foregroundStyle(.secondary) }
                    }
                }.disabled(transfer != nil || (selecting && saved))
            }
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if checking { ProgressView("Checking your session...") }
                else if let account { library(account) }
                else { signInForm }
                if !problem.isEmpty {
                    Section {
                        Text(problem).foregroundStyle(.red)
                        if !registering { Button("Retry connection") { Task { await restore() } } }
                    }
                }
            }
            .disabled(busy || checking || sending)
            .navigationTitle(registering ? "Create account" : "Cloud library")
            .toolbar { Button("Done") { dismiss() }.disabled(busy || sending || transfer != nil) }
            .interactiveDismissDisabled(busy || sending || transfer != nil)
            .task { await restore() }
            .onDisappear { transfer?.cancel() }
        }
    }
}

private struct PlayButton: View {
    @EnvironmentObject var audio: Playback
    var body: some View {
        Button { audio.toggle() } label: {
            Image(systemName: audio.playing ? "pause.fill" : "play.fill")
                .font(.title2).foregroundStyle(.white)
                .frame(width: 54, height: 54).background(Color.accentColor, in: Circle())
        }.accessibilityLabel(audio.playing ? "Pause" : "Play")
    }
}

private struct ReadingView: View {
    @EnvironmentObject var audio: Playback
    @State private var contents = false
    @State private var preferences = false
    @AppStorage("fontSize") var fontSize = 21.0

    var body: some View {
        if let book = audio.book, let chapter = audio.chapter {
            ScrollViewReader { scroll in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        Text(chapter.title).font(.system(.title, design: .serif).bold()).padding(.vertical)
                        ForEach(chapter.passages.indices, id: \.self) { i in
                            Text(chapter.passages[i])
                                .font(.system(size: fontSize, design: .serif))
                                .lineSpacing(8).padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(i == audio.position.passage ? Color.accentColor.opacity(0.15) : Color.clear, in: RoundedRectangle(cornerRadius: 10))
                                .contentShape(Rectangle())
                                .onTapGesture { audio.jump(chapter: audio.position.chapter, passage: i) }
                                .id(i)
                        }
                    }.padding(.horizontal).padding(.bottom, 50)
                }
                .onAppear { scroll.scrollTo(audio.position.passage, anchor: .center) }
                .onChange(of: audio.position) { position in
                    withAnimation { scroll.scrollTo(position.passage, anchor: .center) }
                }
            }
            .navigationTitle(book.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button { contents = true } label: { Label("Chapters", systemImage: "list.bullet") }
                    Button { preferences = true } label: { Label("Reading settings", systemImage: "slider.horizontal.3") }
                }
            }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 10) {
                    HStack {
                        Text(audio.buffering ? "Preparing audio..." : chapter.title).lineLimit(1)
                        Spacer()
                        Text("\(audio.position.passage + 1) / \(chapter.passages.count)").monospacedDigit()
                    }.font(.caption).foregroundStyle(.secondary)
                    ProgressView(value: Double(audio.position.passage + 1), total: Double(chapter.passages.count))
                    HStack {
                        Button { audio.changeChapter(-1) } label: { Image(systemName: "backward.end.fill") }.accessibilityLabel("Previous chapter")
                        Spacer()
                        Button { audio.move(-1) } label: { Image(systemName: "backward.fill") }.accessibilityLabel("Previous passage")
                        Spacer()
                        PlayButton()
                        Spacer()
                        Button { audio.move(1) } label: { Image(systemName: "forward.fill") }.accessibilityLabel("Next passage")
                        Spacer()
                        Button { audio.changeChapter(1) } label: { Image(systemName: "forward.end.fill") }.accessibilityLabel("Next chapter")
                    }.font(.title2)
                    HStack {
                        Menu("\(audio.rate.formatted())×") {
                            ForEach([0.75, 1, 1.25, 1.5, 1.75, 2.0], id: \.self) { rate in
                                Button("\(rate.formatted())×") { audio.speed(rate) }
                            }
                        }
                        Spacer()
                        if audio.cloud {
                            Button(audio.continuous ? "Full chapter" : (audio.preparing ?? "Cache chapter")) {
                                if audio.preparing != nil { audio.cancelDownload() } else { audio.downloadChapter() }
                            }.disabled(audio.continuous)
                            Spacer()
                        }
                        Menu {
                            Button("Off") { audio.setTimer(0) }
                            Button("End of chapter") { audio.setTimer(-1) }
                            ForEach([15, 30, 45, 60], id: \.self) { minutes in
                                Button("\(minutes) min") { audio.setTimer(minutes) }
                            }
                        } label: {
                            Label(audio.sleep == 0 ? "Sleep" : audio.sleep < 0 ? "Chapter" : "\(audio.sleep) min", systemImage: "moon")
                        }
                    }.font(.subheadline)
                }.padding(.horizontal, 23).padding(.vertical, 10).background(.regularMaterial)
            }
            .sheet(isPresented: $contents) {
                NavigationStack {
                    List(book.chapters.indices, id: \.self) { i in
                        Button {
                            audio.jump(chapter: i)
                            contents = false
                        } label: {
                            HStack { Text(book.chapters[i].title); Spacer(); if i == audio.position.chapter { Image(systemName: "waveform") } }
                        }
                    }.navigationTitle("Chapters").toolbar { Button("Done") { contents = false } }
                }
            }
            .sheet(isPresented: $preferences) {
                NavigationStack {
                    Form {
                        Section {
                            Picker("Voice", selection: Binding(get: { audio.voice }, set: audio.chooseVoice)) {
                                ForEach(Playback.voices.indices, id: \.self) { i in
                                    Text(Playback.labels[i]).tag(Playback.voices[i])
                                }
                            }.pickerStyle(.inline)
                        } footer: {
                            Text("Device speech works offline with installed voices. Microsoft voices send passages to read.lessonwill.xyz for speech synthesis and cache the returned audio on this device.")
                        }
                        Section("Reading") {
                            Toggle("Play next chapter", isOn: $audio.autoNext)
                            Slider(value: $fontSize, in: 16...32, step: 1)
                            Text("Reading size").font(.system(size: fontSize, design: .serif))
                        }
                    }.navigationTitle("Settings").toolbar { Button("Done") { preferences = false } }
                }
            }
        }
    }
}
