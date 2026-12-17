// JavaScript for Automation, run by macOS osascript. No application automation.
ObjC.import('Foundation');
ObjC.import('ImageIO');
ObjC.import('CoreGraphics');

function run(argv) {
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const src = $.CGImageSourceCreateWithData(input, null);
  if (!src || Number($.CGImageSourceGetCount(src)) !== 1 || $.CGImageSourceGetStatus(src) !== 0) {
    throw Error('Expected one complete image');
  }
  const meta = ObjC.castRefToObject($.CGImageSourceCopyPropertiesAtIndex(src, 0, null));
  const width = ObjC.unwrap(meta.objectForKey($('PixelWidth')));
  const height = ObjC.unwrap(meta.objectForKey($('PixelHeight')));
  if (!(width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 36000000)) {
    throw Error('Invalid dimensions');
  }
  const type = ObjC.unwrap(ObjC.castRefToObject($.CGImageSourceGetType(src)));
  function encode(bound, jpeg) {
    const opts = $.NSMutableDictionary.alloc.init;
    opts.setObjectForKey($(true), $('kCGImageSourceCreateThumbnailFromImageAlways'));
    opts.setObjectForKey($(true), $('kCGImageSourceCreateThumbnailWithTransform'));
    opts.setObjectForKey($(Math.min(Math.max(width, height), bound)), $('kCGImageSourceThumbnailMaxPixelSize'));
    const pixels = $.CGImageSourceCreateThumbnailAtIndex(src, 0, opts);
    if (!pixels || $.CGImageSourceGetStatusAtIndex(src, 0) !== 0) throw Error('Invalid pixels');
    const bytes = $.NSMutableData.alloc.init;
    const dst = $.CGImageDestinationCreateWithData(bytes, $(jpeg ? 'public.jpeg' : 'public.png'), 1, null);
    // Encode from pixels only, never copy the input's EXIF, GPS or comments.
    const settings = $.NSMutableDictionary.alloc.init;
    if (jpeg) settings.setObjectForKey($(0.96), $('kCGImageDestinationLossyCompressionQuality'));
    $.CGImageDestinationAddImage(dst, pixels, settings);
    if (!$.CGImageDestinationFinalize(dst)) throw Error('Encode failed');
    const n = bytes.length;
    const prefix = String.fromCharCode(n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24);
    const stdout = $.NSFileHandle.fileHandleWithStandardOutput;
    stdout.writeData($(prefix).dataUsingEncoding($.NSISOLatin1StringEncoding));
    stdout.writeData(bytes);
  }
  if (argv[0] === 'result') encode(8192, false);
  else {
    encode(4096, type === 'public.jpeg');
    encode(256, false);
  }
}
