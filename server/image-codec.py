"""Linux helper. Read one bounded image, return length-prefixed frames on stdout."""
import io
import struct
import sys

from PIL import Image, ImageOps


def encode(image, bound, jpeg=False):
    frame = image.copy()
    frame.thumbnail((bound, bound), Image.Resampling.LANCZOS)
    frame.info.clear()
    out = io.BytesIO()
    if jpeg:
        frame.save(out, 'JPEG', quality=96)
    else:
        frame.save(out, 'PNG')
    data = out.getbuffer()
    sys.stdout.buffer.write(struct.pack('<I', len(data)))
    sys.stdout.buffer.write(data)


def main():
    with Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=['PNG', 'JPEG', 'WEBP']) as src:
        w, h = src.size
        if not (0 < w <= 8192 and 0 < h <= 8192 and w * h <= 36_000_000):
            raise ValueError('Invalid dimensions')
        if getattr(src, 'n_frames', 1) != 1:
            raise ValueError('Expected a still image')
        jpeg = src.format == 'JPEG'
        pixels = ImageOps.exif_transpose(src).convert('RGB' if jpeg else 'RGBA')
        if sys.argv[1] == 'result':
            encode(pixels, 8192)
        else:
            encode(pixels, 4096, jpeg)
            encode(pixels, 256)


if __name__ == '__main__':
    main()
