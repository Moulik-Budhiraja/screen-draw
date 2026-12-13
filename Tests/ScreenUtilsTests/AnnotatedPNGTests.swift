import XCTest
import CoreGraphics
import ImageIO
@testable import ScreenUtils

final class AnnotatedPNGTests: XCTestCase {
    private func bitmap(_ width: Int, _ height: Int) throws -> CGContext {
        try XCTUnwrap(CGContext(data: nil, width: width, height: height,
                                bitsPerComponent: 8, bytesPerRow: width * 4,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    }

    func testPixelAlignmentAndTransparency() throws {
        let still = try bitmap(8, 6)
        still.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
        still.fill(CGRect(x: 0, y: 0, width: 8, height: 6))
        // One green pixel in the second row from the top, at the right edge.
        still.setFillColor(red: 0, green: 1, blue: 0, alpha: 1)
        still.fill(CGRect(x: 7, y: 4, width: 1, height: 1))
        let ink = try bitmap(2, 2)
        ink.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        ink.fill(CGRect(x: 0, y: 0, width: 1, height: 1))
        let data = NSMutableData()
        let output = try XCTUnwrap(CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(output, try XCTUnwrap(ink.makeImage()), nil)
        XCTAssertTrue(CGImageDestinationFinalize(output))

        let screen = try XCTUnwrap(still.makeImage())
        let layer = (data as Data).base64EncodedString()
        let png = try XCTUnwrap(annotatedPNG(still: screen, x: 6, y: 1, ink: layer))
        let source = try XCTUnwrap(CGImageSourceCreateWithData(png as CFData, nil))
        XCTAssertEqual(CGImageSourceGetType(source) as String?, "public.png")
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        XCTAssertEqual(image.width, 2)
        XCTAssertEqual(image.height, 2)
        let result = try bitmap(2, 2)
        result.draw(image, in: CGRect(x: 0, y: 0, width: 2, height: 2))
        XCTAssertEqual(Data(bytes: try XCTUnwrap(result.data), count: 16), Data([
            0, 0, 255, 255,   0, 255, 0, 255,
            255, 0, 0, 255,   0, 0, 255, 255,
        ]))

        XCTAssertNil(annotatedPNG(still: screen, x: 7, y: 1, ink: layer))
        XCTAssertNil(annotatedPNG(still: screen, x: 0, y: -1, ink: layer))
        XCTAssertNil(annotatedPNG(still: screen, x: 0, y: 0, ink: "invalid"))
    }
}
