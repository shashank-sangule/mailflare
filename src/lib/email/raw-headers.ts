import { eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { domains, mailboxes } from "@/db/schema";
import { getEmailAddress } from "@/lib/email/address";
import type { MessageAuthenticationResponse } from "@/lib/email/authentication-types";
import { readCloudflareAuthentication, readSesAuthentication } from "@/lib/email/provider-trace";
import { isOffWorkers } from "@/lib/runtime";

/** Leading bytes read from R2 for structural headers and provider authentication traces. */
export const HEADER_SCAN_BYTES = 64 * 1024;
/** Maximum byte length of scoped raw MIME headers returned to mailbox-scoped readers. */
export const MAX_SCOPED_RAW_HEADERS_BYTES = 32 * 1024;

const SCOPED_MIME_HEADERS = new Set([
	"from",
	"to",
	"cc",
	"reply-to",
	"subject",
	"date",
	"message-id",
	"in-reply-to",
	"references",
]);

const decoder = new TextDecoder("utf-8", { fatal: false });
const encoder = new TextEncoder();

/**
 * Extract only scoped structural MIME headers from a raw RFC 5322 message slice.
 * Preserves header folding and multiplicity while omitting transport/internal headers
 * and message body content. Returns null if headers are absent, oversized, or empty.
 */
export function extractScopedRawMimeHeaders(raw: ArrayBuffer): string | null {
	if (!raw.byteLength) return null;
	const slice = raw.slice(0, Math.min(raw.byteLength, HEADER_SCAN_BYTES));
	const text = decoder.decode(slice);
	const boundary = text.search(/\r?\n\r?\n/);
	if (boundary === -1 && raw.byteLength >= HEADER_SCAN_BYTES) return null;
	const block = boundary === -1 ? text : text.slice(0, boundary);
	if (!block.trim()) return null;

	const kept: string[] = [];
	let currentName: string | null = null;
	let currentLines: string[] = [];

	const flush = () => {
		if (currentName && SCOPED_MIME_HEADERS.has(currentName) && currentLines.length) {
			kept.push(...currentLines);
		}
		currentName = null;
		currentLines = [];
	};

	for (const line of block.split(/\r?\n/)) {
		if (/^[\t ]/.test(line) && currentName) {
			currentLines.push(line);
			continue;
		}
		flush();
		const separator = line.indexOf(":");
		if (separator <= 0) continue;
		currentName = line.slice(0, separator).trim().toLowerCase();
		currentLines = [line];
	}
	flush();

	if (!kept.length) return null;
	const formatted = `${kept.join("\r\n")}\r\n`;
	if (encoder.encode(formatted).byteLength > MAX_SCOPED_RAW_HEADERS_BYTES) return null;
	return formatted;
}

export async function readTrustedMessageAuthentication(
	env: CloudflareEnv,
	db: AppDatabase,
	message: { mailboxId: string; direction: string; fromAddr: string; rawR2Key: string | null },
	prefetchedRaw?: ArrayBuffer | null,
): Promise<MessageAuthenticationResponse> {
	const unavailable = (reason: Extract<MessageAuthenticationResponse, { available: false }>["reason"]): MessageAuthenticationResponse => ({
		available: false,
		reason,
	});
	if (message.direction !== "inbound") return unavailable("outbound");
	if (!message.rawR2Key) return unavailable("not-retained");

	let raw = prefetchedRaw ?? null;
	if (!raw) {
		if (!env.BUCKET || typeof env.BUCKET.get !== "function") return unavailable("unavailable");
		const object = await env.BUCKET.get(message.rawR2Key, { range: { offset: 0, length: HEADER_SCAN_BYTES } });
		if (!object) return unavailable("unavailable");
		raw = await object.arrayBuffer();
	}

	const fromAddress = getEmailAddress(message.fromAddr);
	const receivedByWorker = !isOffWorkers(env) && message.rawR2Key.startsWith("inbound/");
	const [domain] = await db.select({ receivingProvider: domains.receivingProvider }).from(mailboxes)
		.innerJoin(domains, eq(domains.id, mailboxes.domainId)).where(eq(mailboxes.id, message.mailboxId)).limit(1);
	const receivedBySes = message.rawR2Key.startsWith("inbound/") && (domain?.receivingProvider === "ses" || domain?.receivingProvider === "resend");
	const authentication = (receivedBySes ? readSesAuthentication(raw, fromAddress) : null)
		?? (receivedByWorker ? readCloudflareAuthentication(raw, fromAddress) : null);
	if (!authentication) return unavailable("untrusted");
	return { available: true, ...authentication };
}

export async function readScopedMessageHeadersForMcp(
	env: CloudflareEnv,
	db: AppDatabase,
	message: { mailboxId: string; direction: string; fromAddr: string; rawR2Key: string | null },
): Promise<{ rawHeaders: string | null; authentication: MessageAuthenticationResponse | null }> {
	let raw: ArrayBuffer | null = null;
	if (message.rawR2Key && env.BUCKET && typeof env.BUCKET.get === "function") {
		const object = await env.BUCKET.get(message.rawR2Key, { range: { offset: 0, length: HEADER_SCAN_BYTES } }).catch(() => null);
		if (object) raw = await object.arrayBuffer();
	}
	const rawHeaders = raw ? extractScopedRawMimeHeaders(raw) : null;
	const authentication = message.direction === "inbound"
		? await readTrustedMessageAuthentication(env, db, message, raw)
		: null;
	return { rawHeaders, authentication };
}
