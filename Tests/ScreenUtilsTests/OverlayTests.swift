import XCTest
import CoreGraphics
@testable import ScreenUtils

final class OverlayTests: XCTestCase {
    @MainActor
    func testColdLaunchWaitsForScriptOnce() async {
        let app = AppDelegate()
        var calls: [String] = []
        app.whenOverlayReady { _ in calls.append("edit") }
        XCTAssertTrue(calls.isEmpty)
        app.overlayDidLoad()
        app.overlayDidLoad()
        app.whenOverlayReady { _ in calls.append("draw") }
        XCTAssertEqual(calls, ["edit", "draw"])
    }

    @MainActor
    func testUpdateSeesSavedPNGAndEditedNote() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let defaults = UserDefaults.standard
        let old = defaults.volatileDomain(forName: UserDefaults.argumentDomain)
        defaults.setVolatileDomain(["libraryPath": root.path], forName: UserDefaults.argumentDomain)
        defer {
            defaults.setVolatileDomain(old, forName: UserDefaults.argumentDomain)
            try? FileManager.default.removeItem(at: root)
        }
        let app = AppDelegate()
        app.overlayDidLoad()
        let image = try XCTUnwrap(CGContext(data: nil, width: 640, height: 480, bitsPerComponent: 8,
                                           bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                           bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let library = Library.shared
        guard library.root.path == root.path else { return XCTFail("Expected the test library") }
        let saved = expectation(description: "PNG and note saved before update")
        library.save(image, kind: "screenshot", note: "original", folder: nil, tags: [])
        app.scheduleUpdate {
            let files = try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
            let file = files?.first { $0.pathExtension == "png" }
            XCTAssertEqual(file.flatMap { library.entry(forFile: $0) }?.note, "original")
            saved.fulfill()
        }
        await fulfillment(of: [saved], timeout: 5)
        let files = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
        let file = try XCTUnwrap(files.first { $0.pathExtension == "png" })
        let edited = expectation(description: "edit persisted before update")
        library.update(file.lastPathComponent, note: "edited", folder: "Work", tags: ["review"])
        app.scheduleUpdate {
            let moved = root.appendingPathComponent("Work").appendingPathComponent(file.lastPathComponent)
            XCTAssertEqual(library.entry(forFile: moved)?.note, "edited")
            edited.fulfill()
        }
        await fulfillment(of: [edited], timeout: 5)
    }

    @MainActor
    func testUpdateWaitsForWritesIncludingOneQueuedBeforeNotification() async {
        let app = AppDelegate()
        app.overlayDidLoad()
        let writes = Library.shared.pendingWrites
        let installed = expectation(description: "installed after save")
        var count = 0
        writes.enter()
        app.scheduleUpdate {
            count += 1
            installed.fulfill()
        }
        XCTAssertEqual(count, 0)
        writes.leave()
        writes.enter()
        await withCheckedContinuation { resume in
            DispatchQueue.main.async { resume.resume() }
        }
        XCTAssertEqual(count, 0)
        writes.leave()
        await fulfillment(of: [installed], timeout: 2)
        XCTAssertEqual(count, 1)
    }
}
