// Client-side image downscaling.
//
// Workers cannot run a real image pipeline (the free plan gives ~10ms CPU per
// request), so the browser resizes before upload: a 5MB phone photo becomes a
// ~200-400KB WebP and the feed stays light.

const MAX_DIMENSION = 2000;
const QUALITY = 0.82;
const SKIP_BELOW_BYTES = 300 * 1024;

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
	return new Promise((resolve) => {
		try {
			canvas.toBlob((blob) => resolve(blob), type, quality);
		} catch {
			resolve(null);
		}
	});
}

export async function compressImageForUpload(file: File): Promise<File> {
	if (!file.type.startsWith('image/')) return file;
	// Re-encoding destroys GIF animation and SVG vectors.
	if (file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
	if (file.size <= SKIP_BELOW_BYTES) return file;

	try {
		const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
		const longest = Math.max(bitmap.width, bitmap.height);
		const scale = longest > MAX_DIMENSION ? MAX_DIMENSION / longest : 1;
		const width = Math.max(1, Math.round(bitmap.width * scale));
		const height = Math.max(1, Math.round(bitmap.height * scale));

		const canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext('2d');
		if (!ctx) {
			if (typeof (bitmap as any).close === 'function') (bitmap as any).close();
			return file;
		}
		ctx.drawImage(bitmap, 0, 0, width, height);
		if (typeof (bitmap as any).close === 'function') (bitmap as any).close();

		let blob = await canvasToBlob(canvas, 'image/webp', QUALITY);
		let ext = '.webp';
		let mime = 'image/webp';
		if (!blob) {
			// Older Safari without WebP encoding: JPEG is better than a 5MB upload.
			blob = await canvasToBlob(canvas, 'image/jpeg', 0.85);
			ext = '.jpg';
			mime = 'image/jpeg';
		}
		// Never make a file bigger than it already was.
		if (!blob || blob.size >= file.size) return file;

		const base = file.name.replace(/\.[^./\\]+$/, '') || 'image';
		return new File([blob], `${base}${ext}`, { type: mime, lastModified: Date.now() });
	} catch {
		return file;
	}
}
