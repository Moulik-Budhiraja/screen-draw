import CoreGraphics
import Foundation
import ImageIO

// Both the canvas and CGImage.cropping use a top-left pixel origin. Draw the
// two equal-sized images into the same rect without resampling either one.
func annotatedPNG(still: CGImage, x: Int, y: Int, ink: String) -> Data? {
    guard x >= 0, y >= 0,
          let bytes = Data(base64Encoded: ink),
          let source = CGImageSourceCreateWithData(bytes as CFData, nil),
          let layer = CGImageSourceCreateImageAtIndex(source, 0, nil),
          x <= still.width - layer.width, y <= still.height - layer.height,
          let background = still.cropping(to: CGRect(x: x, y: y, width: layer.width, height: layer.height)),
          let space = CGColorSpace(name: CGColorSpace.sRGB),
          let context = CGContext(data: nil, width: layer.width, height: layer.height,
                                  bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                  bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }

    let rect = CGRect(x: 0, y: 0, width: layer.width, height: layer.height)
    context.draw(background, in: rect)
    context.draw(layer, in: rect)
    let data = NSMutableData()
    guard let image = context.makeImage(),
          let output = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(output, image, nil)
    guard CGImageDestinationFinalize(output) else { return nil }
    return data as Data
}
