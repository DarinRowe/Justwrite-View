/**
 * WeChat Adapter external network seam (Ports & Adapters).
 * Production wires Node https / iLink through createNodeWechatTransport();
 * tests inject an in-memory mock adapter with zero network calls.
 */

import { httpGetBuffer, httpGetText, isNodeTransportAvailable } from "./http";
import { getUpdates, notifyStop, sendTextMessage, type ILinkClientOptions } from "./ilink";
import type { GetUpdatesResp } from "./types";

export interface WechatTransport {
	isAvailable(): boolean;
	getUpdates(options: Parameters<typeof getUpdates>[0]): Promise<GetUpdatesResp>;
	sendTextMessage(options: Parameters<typeof sendTextMessage>[0]): Promise<void>;
	notifyStop(options: ILinkClientOptions): Promise<void>;
	getText(url: string, options?: Parameters<typeof httpGetText>[1]): Promise<{ status: number; text: string }>;
	getBuffer(url: string, options?: Parameters<typeof httpGetBuffer>[1]): Promise<Buffer>;
}

export function createNodeWechatTransport(): WechatTransport {
	return {
		isAvailable: isNodeTransportAvailable,
		getUpdates,
		sendTextMessage,
		notifyStop,
		getText: httpGetText,
		getBuffer: httpGetBuffer,
	};
}

export type DetectedImageFormat = "png" | "jpg" | "gif" | "webp" | "bmp" | "avif";

/**
 * Single authoritative magic-byte detector shared by WeChat media downloads and article image localisation.
 * Returns null when the payload is not a recognized image (e.g. an HTML error page returned with HTTP 200).
 */
export function detectImageFormat(buf: Buffer): DetectedImageFormat | null {
	if (buf.length < 3) {
		return null;
	}
	if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return "png";
	}
	if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return "jpg";
	}
	if (buf.length >= 6 && buf.subarray(0, 4).toString("latin1") === "GIF8") {
		return "gif";
	}
	if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
		return "webp";
	}
	if (buf.length >= 12 && buf.subarray(0, 2).toString("latin1") === "BM") {
		return "bmp";
	}
	if (buf.length >= 12 && buf.subarray(4, 8).toString("latin1") === "ftyp") {
		return "avif";
	}
	return null;
}

/** Shared abort-aware sleep used by both long-poll and QR login loops. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(finish, ms);
		function finish() {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		}
		signal.addEventListener("abort", finish, { once: true });
	});
}
