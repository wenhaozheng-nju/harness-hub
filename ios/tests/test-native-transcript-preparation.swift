import Foundation

struct TranscriptRevisionKey: Equatable, Sendable {
    let sessionId: String
    let revision: UInt64
    let isBusy = false
}

struct HubMessageItem: Equatable, Sendable {
    let id: String
    let role: String
    let text: String
}

enum TranscriptDisplayUnit: Equatable, Sendable {
    case message(HubMessageItem)
    case stepGroup(String, String, [HubMessageItem])
}

enum PlanChecklistExtractor {
    final class HeldPlan: Sendable {
        private let gate = DispatchSemaphore(value: 0)
        private let started: AsyncStream<Void>
        private let startedContinuation: AsyncStream<Void>.Continuation

        init() {
            (started, startedContinuation) = AsyncStream.makeStream()
        }

        func waitUntilStarted() async { for await _ in started { return } }

        func finish() { gate.signal() }

        func extract(_ text: String) -> String? {
            startedContinuation.yield(())
            precondition(gate.wait(timeout: .now() + .seconds(5)) == .success, "Plan extraction never released")
            return text
        }
    }

    static let prior = HeldPlan()
    static let current = HeldPlan()

    static func extract(fromTexts texts: [String]) -> String? {
        guard let text = texts.last else { return nil }
        return (text == "old plan" ? prior : current).extract(text)
    }
}

@MainActor
final class TranscriptPreparationFixture {
    var transcriptKey = TranscriptRevisionKey(sessionId: "old", revision: 1)
    var visibleTranscriptMessages: [HubMessageItem] = []
    var cachedUnits: [TranscriptDisplayUnit] = []
    var cachedUserMessages: [HubMessageItem] = []
    var cachedPlan: String?
    var lastTranscriptKey: TranscriptRevisionKey?
    var lastPlanKey: TranscriptRevisionKey?
    var pendingSteeringRevealId: String?
    var expandedSingleStepIds: Set<String> = []
    var expandedStepGroupIds: Set<String> = []

    nonisolated static func buildTranscriptUnits(from messages: [HubMessageItem], isRunning: Bool) -> [TranscriptDisplayUnit] {
        messages.map(TranscriptDisplayUnit.message)
    }
}

@main
struct NativeTranscriptPreparationQA {
    @MainActor
    static func main() async {
        let watchdog = Task.detached {
            try? await Task.sleep(for: .seconds(10))
            precondition(Task.isCancelled, "Transcript preparation did not reach a plan or rows checkpoint")
        }
        defer { watchdog.cancel() }

        let view = TranscriptPreparationFixture()
        let oldRows = [
            HubMessageItem(id: "old-prompt", role: "user", text: "Old request"),
            HubMessageItem(id: "old-answer", role: "assistant", text: "old plan")
        ]
        view.visibleTranscriptMessages = oldRows
        let oldKey = view.transcriptKey
        let old = Task { await view.prepareTranscript(for: oldKey) }
        await PlanChecklistExtractor.prior.waitUntilStarted()
        check(view.cachedUnits == oldRows.map(TranscriptDisplayUnit.message), "Rows publish while optional plan extraction is still blocked")
        check(view.cachedUserMessages == [oldRows[0]], "Prompt-jump rows publish with the transcript")
        check(view.cachedPlan == nil, "The held plan has not been published")

        let newRows = [HubMessageItem(id: "new-answer", role: "assistant", text: "new plan")]
        view.transcriptKey = TranscriptRevisionKey(sessionId: "new", revision: 2)
        view.visibleTranscriptMessages = newRows
        let newKey = view.transcriptKey
        old.cancel()
        let current = Task { await view.prepareTranscript(for: newKey) }
        await PlanChecklistExtractor.current.waitUntilStarted()
        check(view.cachedUnits == newRows.map(TranscriptDisplayUnit.message), "Switching sessions publishes new rows while both plan jobs are blocked")

        PlanChecklistExtractor.current.finish()
        await current.value
        check(view.cachedPlan == "new plan", "The current session plan publishes when ready")
        PlanChecklistExtractor.prior.finish()
        await old.value
        check(view.cachedPlan == "new plan", "A canceled old-session plan cannot overwrite the current plan")
    }

    private static func check(_ condition: @autoclosure () -> Bool, _ message: String) {
        precondition(condition(), message)
        print("[PASS] \(message)")
    }
}
