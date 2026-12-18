/**
 * Background Web Worker for off-main-thread cover thumbnail decoding & WebP compression.
 * Keeps bookshelf scrolling at 60fps even with thousands of high-resolution comics.
 */
self.onmessage = async function (event) {
  var data = event.data || {};
  var id = data.id;
  var blob = data.blob;
  var maxWidth = data.maxWidth || 320;
  var quality = data.quality || 0.78;
  if (!id || !blob) {
    self.postMessage({ id: id, error: 'Missing id or blob' });
    return;
  }

  var bitmap = null;
  try {
    bitmap = await createImageBitmap(blob);
    var scale = bitmap.width > maxWidth ? maxWidth / bitmap.width : 1;
    var width = Math.max(1, Math.round(bitmap.width * scale));
    var height = Math.max(1, Math.round(bitmap.height * scale));

    if (typeof OffscreenCanvas !== 'undefined') {
      var canvas = new OffscreenCanvas(width, height);
      var ctx = canvas.getContext('2d', { alpha: false });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'medium';
      ctx.drawImage(bitmap, 0, 0, width, height);
      var outBlob;
      try {
        outBlob = await canvas.convertToBlob({ type: 'image/webp', quality: quality });
        if (!outBlob || outBlob.type !== 'image/webp') {
          outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality });
        }
      } catch (e) {
        outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality });
      }
      self.postMessage({ id: id, blob: outBlob, width: width, height: height });
    } else {
      self.postMessage({ id: id, blob: blob, width: bitmap.width, height: bitmap.height });
    }
  } catch (err) {
    self.postMessage({ id: id, error: String(err && err.message ? err.message : err) });
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      bitmap.close();
    }
  }
};
