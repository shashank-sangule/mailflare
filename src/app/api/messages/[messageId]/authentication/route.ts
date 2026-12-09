import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { isOthersDraft } from "@/lib/email/draft-access";
import { readTrustedMessageAuthentication } from "@/lib/email/raw-headers";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import type { MessageAuthenticationRouteParams } from "./types";

export async function GET(request: Request, { params }: MessageAuthenticationRouteParams) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

	const { messageId } = await params;
	const db = getDb(env);
	const [message] = await db
		.select({
			mailboxId: messages.mailboxId,
			userId: messages.userId,
			status: messages.status,
			direction: messages.direction,
			privateDraft: messages.privateDraft,
			fromAddr: messages.fromAddr,
			rawR2Key: messages.rawR2Key,
		})
		.from(messages)
		.where(eq(messages.id, messageId))
		.limit(1);
	if (!message?.mailboxId || isOthersDraft(message, user.id)) return NextResponse.json({ error: "Not found" }, { status: 404 });

	const access = await getMailboxAccessLevel(db, user, message.mailboxId);
	if (!access?.canRead) return NextResponse.json({ error: "Not found" }, { status: 404 });

	const response = await readTrustedMessageAuthentication(env, db, {
		mailboxId: message.mailboxId,
		direction: message.direction,
		fromAddr: message.fromAddr,
		rawR2Key: message.rawR2Key,
	});
	return NextResponse.json(response, { headers: { "Cache-Control": "private, no-store" } });
}
