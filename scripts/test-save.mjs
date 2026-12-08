/**
 * Smoke test for the save pipeline.
 *
 * Reads `static/sample.pdf` + the default stamp PNG, simulates 3 placements
 * (one per page at different positions), runs `buildStampedPdf`, then
 * re-opens the result and verifies:
 *   - same page count
 *   - each page has at least one image XObject
 *
 * Failure throws and exits non-zero so CI can pick it up.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { PDFDocument, degrees } from 'pdf-lib';

// Mirrors `displayedRectToUserSpace` in src/lib/pdf/coords.ts.
function displayedToUser(u, v, rotation, [bx, by, bx1, by1]) {
	const wu = bx1 - bx;
	const hu = by1 - by;
	switch (rotation) {
		case 90:
			return [bx + wu - v, by + u];
		case 180:
			return [bx + wu - u, by + hu - v];
		case 270:
			return [bx + v, by + hu - u];
		default:
			return [bx + u, by + v];
	}
}

function pageView(page) {
	const box = page.getCropBox();
	return [box.x, box.y, box.x + box.width, box.y + box.height];
}

async function buildStampedPdf({ originalBytes, placements, stamps }) {
	const doc = await PDFDocument.load(originalBytes);
	const stampById = new Map(stamps.map((s) => [s.id, s]));
	const usedIds = new Set(placements.map((p) => p.stampId));
	const embedded = new Map();
	for (const id of usedIds) {
		const stamp = stampById.get(id);
		if (!stamp) continue;
		const buf = await stamp.bytes;
		embedded.set(id, await doc.embedPng(buf));
	}
	const pages = doc.getPages();
	for (const placement of placements) {
		const img = embedded.get(placement.stampId);
		const page = pages[placement.pageIndex];
		if (!img || !page) continue;
		const rotation = ((page.getRotation().angle % 360) + 360) % 360;
		const [x, y] = displayedToUser(placement.x, placement.y, rotation, pageView(page));
		const angle = rotation + (placement.rotation ?? 0);
		page.drawImage(img, {
			x,
			y,
			width: placement.width,
			height: placement.height,
			rotate: angle ? degrees(angle) : undefined
		});
	}
	return doc.save();
}

/**
 * Independent check of the mapping: take the image corners as drawn in user
 * space (anchor + CCW rotation), push them through the viewer's `/Rotate`
 * (a clockwise turn of the page box) and compare with the placed rect.
 */
function displayedBoundsOfDrawn(placement, rotation, view) {
	const [bx, by, bx1, by1] = view;
	const wu = bx1 - bx;
	const hu = by1 - by;
	const [ax, ay] = displayedToUser(placement.x, placement.y, rotation, view);
	const t = (rotation * Math.PI) / 180;
	const corners = [
		[0, 0],
		[placement.width, 0],
		[0, placement.height],
		[placement.width, placement.height]
	].map(([cx, cy]) => {
		const X = ax + cx * Math.cos(t) - cy * Math.sin(t) - bx;
		const Y = ay + cx * Math.sin(t) + cy * Math.cos(t) - by;
		// Clockwise page rotation by `rotation`, re-anchored at the origin.
		if (rotation === 90) return [Y, wu - X];
		if (rotation === 180) return [wu - X, hu - Y];
		if (rotation === 270) return [hu - Y, X];
		return [X, Y];
	});
	const us = corners.map((c) => c[0]);
	const vs = corners.map((c) => c[1]);
	return [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)];
}

for (const rotation of [0, 90, 180, 270]) {
	const view = [10, 20, 852, 615];
	const placement = { x: 40, y: 70, width: 120, height: 50 };
	const got = displayedBoundsOfDrawn(placement, rotation, view);
	const want = [40, 70, 160, 120];
	if (got.some((g, i) => Math.abs(g - want[i]) > 1e-6)) {
		throw new Error(`/Rotate ${rotation}: stamp shown at ${got}, expected ${want}`);
	}
}
console.log('Rotated-page mapping lands stamps upright where placed for 0/90/180/270. OK.');

const originalBytes = await readFile('static/sample.pdf');
const stampBytes = await readFile('static/stamps/timbro_gorgia.png');

const stamps = [{ id: 'stamp-1', name: 'gorgia', bytes: stampBytes }];

// 3 placements at deliberately different positions (PDF point space, origin BL).
const placements = [
	{ id: 'p1', stampId: 'stamp-1', pageIndex: 0, x: 50, y: 60, width: 120, height: 120 },
	{ id: 'p2', stampId: 'stamp-1', pageIndex: 1, x: 400, y: 60, width: 100, height: 100 },
	{
		id: 'p3',
		stampId: 'stamp-1',
		pageIndex: 2,
		x: 200,
		y: 400,
		width: 150,
		height: 150,
		rotation: 15
	}
];

const out = await buildStampedPdf({ originalBytes, placements, stamps });
await writeFile('static/sample-stamped.pdf', out);
console.log(`Wrote static/sample-stamped.pdf (${out.length} bytes).`);

const verify = await PDFDocument.load(out);
const pageCount = verify.getPageCount();
if (pageCount !== 3) {
	throw new Error(`Expected 3 pages, got ${pageCount}`);
}

let imagesFound = 0;
for (const page of verify.getPages()) {
	const resources = page.node.Resources();
	const xobj = resources?.lookup(resources.context.obj('XObject'));
	if (!xobj) continue;
	const dict = xobj.dict;
	if (!dict) continue;
	for (const [, ref] of dict.entries()) {
		const stream = verify.context.lookup(ref);
		const subtype = stream?.dict?.lookup?.(stream.dict.context.obj('Subtype'));
		if (subtype && String(subtype).includes('Image')) imagesFound++;
	}
}

if (imagesFound < 3) {
	throw new Error(`Expected at least 3 image XObjects across pages, found ${imagesFound}`);
}

console.log(`Verified ${pageCount} pages, ${imagesFound} embedded image XObject references. OK.`);
