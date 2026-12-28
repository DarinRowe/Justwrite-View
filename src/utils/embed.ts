import type { TFile } from "obsidian";

export const IMAGE_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
	"png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico", "avif",
]);
export const AUDIO_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
	"mp3", "wav", "ogg", "m4a", "flac", "aac", "opus",
]);
export const VIDEO_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
	"mp4", "webm", "mov", "mkv", "avi", "m4v",
]);

export type AttachmentMediaKind = "image" | "audio" | "video" | "file";

export function classifyAttachmentExtension(ext: string): AttachmentMediaKind {
	const lower = ext.toLowerCase();
	if (IMAGE_ATTACHMENT_EXTENSIONS.has(lower)) return "image";
	if (AUDIO_ATTACHMENT_EXTENSIONS.has(lower)) return "audio";
	if (VIDEO_ATTACHMENT_EXTENSIONS.has(lower)) return "video";
	return "file";
}

export function extractAttachmentTargetExtension(target: string): string {
	const clean = target.split(/[?#]/, 1)[0] ?? "";
	const dot = clean.lastIndexOf(".");
	return dot >= 0 ? clean.slice(dot + 1) : "";
}

export function* attachmentEmbedTargets(content: string): Generator<string> {
	if (!content.includes("![")) return;
	const embeds = /!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]|!\[[^\]]*\]\((?:<([^>]+)>|([^)\s]+))(?:\s[^)]*)?\)/g;
	let match: RegExpExecArray | null;
	while ((match = embeds.exec(content)) !== null) {
		const target = (match[1] ?? match[2] ?? match[3] ?? "").trim();
		if (target) yield target;
	}
}

export function collectAttachmentEmbedTargets(content: string): string[] {
	return [...new Set(attachmentEmbedTargets(content))];
}

/**
 * 构建附件嵌入链接（wikilink 或 markdown 格式）。
 * 自动计算源文件目录到目标文件的相对路径。
 */
export function buildAttachmentEmbedLink(
	file: TFile,
	sourcePath: string,
	embedStyle: "wikilink" | "markdown",
): string {
	const normalizedPath = sourcePath.replace(/\\/g, "/");
	const sourceDir = normalizedPath.includes("/")
		? normalizedPath.slice(0, normalizedPath.lastIndexOf("/"))
		: "";
	const targetPath = file.path.replace(/\\/g, "/");
	const relativePath =
		sourceDir && targetPath.startsWith(`${sourceDir}/`)
			? targetPath.slice(sourceDir.length + 1)
			: targetPath;
	if (embedStyle === "markdown") {
		const fileName = (file.basename || file.name).replace(/([[\]\\])/g, "\\$1");
		const encodedPath = relativePath
			.split("/")
			.map((segment) => encodeURIComponent(segment).replace(/[()]/g, (ch) => (ch === "(" ? "%28" : "%29")))
			.join("/");
		return `\n![${fileName}](${encodedPath})\n`;
	}
	return `\n![[${relativePath}]]\n`;
}
