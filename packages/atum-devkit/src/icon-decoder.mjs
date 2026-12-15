import { readFileSync } from "node:fs";
import sharp from "sharp";

const { kind, density, limits } = JSON.parse(process.argv[2]);
const source = readFileSync(0);
const options = { failOn: "warning", limitInputPixels: limits.maxRasterPixels, density };

async function checkIcon() {
  const { format, pages, width, height } = await sharp(source, { ...options, animated: true }).metadata();
  if (format !== kind || width < 1 || height < 1) return "is invalid (icon_invalid)";
  if (pages > 1) return "is animated (icon_animated)";
  if (width > limits.maxRasterSide || height > limits.maxRasterSide) {
    return `exceeds the ${limits.maxRasterSide}px dimension limit`;
  }
  if (width !== height) return `is ${width}x${height}px and must be square`;
  const min = limits.minimumSourceSide;
  if (kind !== "svg" && width < min) {
    return `is ${width}x${height}px, below Atum's ${min}x${min}px minimum (512x512px square PNG recommended)`;
  }

  // Metadata alone can succeed on truncated pixel data. The byte budget
  // applies to the rendered PNG, including the two smaller palette attempts.
  for (const side of [limits.recommendedSide, 384, 256]) {
    const palette = side !== limits.recommendedSide;
    const png = await sharp(source, options).rotate().resize(side, side, { fit: "fill" }).toColourspace("srgb")
      .png({ compressionLevel: 9, ...(palette ? { palette, colours: 256, effort: 10 } : {}) }).toBuffer();
    if (png.byteLength <= limits.maxEncodedBytes) return "ok";
  }
  return `cannot be rendered within the ${limits.maxEncodedBytes}-byte icon limit`;
}

try {
  process.stdout.write(await checkIcon());
} catch (error) {
  process.stdout.write(error instanceof Error && error.message.includes("exceeds pixel limit")
    ? `exceeds the ${limits.maxRasterPixels}-pixel limit`
    : "is invalid (icon_invalid)");
}
