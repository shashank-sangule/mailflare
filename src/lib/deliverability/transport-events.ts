import { and, asc, eq, isNull, or, type SQL } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { messages, outboundJobs, outboundTransportEvents } from "@/db/schema";
import { newId } from "@/lib/ids";
import { cleanAddress } from "./suppression-utils";

export const RESEND_TRANSPORT_EVENT_TYPES = [
	"email.sent",
	"email.delivered",
	"email.bounced",
	"email.delivery_delayed",
	"email.failed",
	"email.complained",
	"email.suppressed",
] as const;

const TRACKED_TYPES = new Set<string>(RESEND_TRANSPORT_EVENT_TYPES);
const MAX_DETAIL_CHARS = 500;
const MAX_DELIVERY_EVENTS = 50;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

async function sha256Hex(rawBody: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
	return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseOccurredAt(event: Json, data: Json): Date {
	for (const candidate of [event.created_at, data.created_at]) {
		if (typeof candidate === "string" && candidate.trim()) {
			const parsed = new Date(candidate);
			if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > 0) return parsed;
		}
	}
	return new Date();
}

function extractRecipients(data: Json): string | null {
	if (!Array.isArray(data.to)) return null;
	const clean = [...new Set(data.to.map(cleanAddress).filter((value): value is string => !!value))];
	return clean.length ? clean.join(", ").slice(0, 320) : null;
}

function extractDetail(eventType: string, data: Json): string | null {
	const nested = (key: string) => (isObject(data[key]) ? data[key] : null);
	const parts: string[] = [];
	const bounce = nested("bounce");
	const failed = nested("failed");
	const suppressed = nested("suppressed");
	const delayed = nested("delivery_delayed") ?? nested("delayed");
	for (const obj of [bounce, failed, suppressed, delayed]) {
		if (!obj) continue;
		for (const field of ["type", "subType", "reason", "message", "status"]) {
			const v = obj[field];
			if (typeof v === "string" && v.trim()) parts.push(`${field}:${v.trim()}`);
		}
	}
	if (!parts.length && typeof data.last_event === "string" && data.last_event.trim()) {
		parts.push(data.last_event.trim());
	}
	if (!parts.length) return eventType;
	return parts.join(" | ").slice(0, MAX_DETAIL_CHARS);
}

export async function recordResendTransportEvent(
	env: CloudflareEnv,
	input: { svixId: string | null; rawBody: string; event: unknown },
): Promise<boolean> {
	if (!isObject(input.event) || typeof input.event.type !== "string" || !TRACKED_TYPES.has(input.event.type)) return false;
	if (!isObject(input.event.data) || typeof input.event.data.email_id !== "string" || !input.event.data.email_id.trim()) return false;

	const resendEmailId = input.event.data.email_id.trim();
	const db = getDb(env);
	const [job] = await db
		.select({ messageId: outboundJobs.messageId, mailboxId: messages.mailboxId })
		.from(outboundJobs)
		.leftJoin(messages, eq(messages.id, outboundJobs.messageId))
		.where(eq(outboundJobs.resendResponseId, resendEmailId))
		.limit(1);

	const payloadSha256 = await sha256Hex(input.rawBody);
	const occurredAt = parseOccurredAt(input.event, input.event.data);
	const recipient = extractRecipients(input.event.data);
	const detail = extractDetail(input.event.type, input.event.data);

	await db.insert(outboundTransportEvents).values({
		id: newId("evt"),
		svixId: input.svixId,
		resendEmailId,
		mailboxId: job?.mailboxId ?? null,
		messageId: job?.messageId ?? null,
		eventType: input.event.type,
		recipient,
		detail,
		payloadSha256,
		occurredAt,
	});
	return true;
}

export type DeliveryEventView = {
	id: string;
	svixId: string | null;
	eventType: string;
	resendEmailId: string;
	recipient: string | null;
	detail: string | null;
	payloadSha256: string;
	occurredAt: string;
};

export async function readOutboundDeliveryEvents(
	db: AppDatabase,
	input: { mailboxId: string; messageId?: string | null; resendResponseId?: string | null },
): Promise<DeliveryEventView[]> {
	const matchers: SQL[] = [];
	if (input.messageId) matchers.push(eq(outboundTransportEvents.messageId, input.messageId));
	if (input.resendResponseId) matchers.push(eq(outboundTransportEvents.resendEmailId, input.resendResponseId));
	if (!matchers.length) return [];

	const mailboxScope = input.resendResponseId
		? or(eq(outboundTransportEvents.mailboxId, input.mailboxId), isNull(outboundTransportEvents.mailboxId))
		: eq(outboundTransportEvents.mailboxId, input.mailboxId);

	const rows = await db
		.select({
			id: outboundTransportEvents.id,
			svixId: outboundTransportEvents.svixId,
			eventType: outboundTransportEvents.eventType,
			resendEmailId: outboundTransportEvents.resendEmailId,
			recipient: outboundTransportEvents.recipient,
			detail: outboundTransportEvents.detail,
			payloadSha256: outboundTransportEvents.payloadSha256,
			occurredAt: outboundTransportEvents.occurredAt,
		})
		.from(outboundTransportEvents)
		.where(and(mailboxScope, or(...matchers)))
		.orderBy(asc(outboundTransportEvents.occurredAt), asc(outboundTransportEvents.createdAt))
		.limit(MAX_DELIVERY_EVENTS);

	return rows.map((row) => ({
		id: row.id,
		svixId: row.svixId,
		eventType: row.eventType,
		resendEmailId: row.resendEmailId,
		recipient: row.recipient,
		detail: row.detail,
		payloadSha256: row.payloadSha256,
		occurredAt: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : String(row.occurredAt),
	}));
}
