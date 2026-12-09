import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test, { afterEach } from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("resend-bridge-headers", `
	export { extractScopedRawMimeHeaders } from "./src/lib/email/raw-headers.ts";
	export { runEmailTool } from "./src/lib/agent/tools.ts";
	export { getAgentSendRequest } from "./src/lib/agent/approvals/utils.ts";
	export { createMailflareMcpHandler } from "./src/lib/mcp/server.ts";
	export { sendThroughProvider } from "./src/lib/email/outbound-provider.ts";
	export { processResendEvent } from "./src/lib/deliverability/provider-events.ts";
	export { setupResendFeed } from "./src/lib/deliverability/resend-feed.ts";
	export { RESEND_TRANSPORT_EVENT_TYPES } from "./src/lib/deliverability/transport-events.ts";
`, {
	mocks: {
		"@modelcontextprotocol/server": `
			export class McpServer { constructor() { this.tools = new Map(); } registerTool(name, config, handler) { this.tools.set(name, handler); } }
			export const createMcpHandler = (factory) => factory();
		`,
	},
});

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test("sendThroughProvider captures valid UUID resendResponseId without changing Message-ID", async () => {
	const uuid = "D01B3FED-04FB-4C94-9D4C-825E26242DFF";
	globalThis.fetch = async () => Response.json({ id: uuid });
	const res = await app.sendThroughProvider({}, { provider: "resend", apiKey: "re_test" }, {
		from: "sales@example.com",
		to: ["lead@agency.test"],
		subject: "Hello",
		text: "Body",
	});
	assert.equal(res.resendResponseId, uuid.toLowerCase());
	assert.match(res.messageId, /^<[^@]+@example\.com>$/);

	globalThis.fetch = async () => Response.json({ id: "not-a-uuid" });
	const nonUuid = await app.sendThroughProvider({}, { provider: "resend", apiKey: "re_test" }, {
		from: "sales@example.com",
		to: ["lead@agency.test"],
		subject: "Hello",
		text: "Body",
	});
	assert.equal(nonUuid.resendResponseId, undefined);
});

test("extractScopedRawMimeHeaders keeps only structural headers, preserves folding/multiplicity, and enforces 32KB cap", () => {
	const raw = [
		"Return-Path: <bounce@sender.test>",
		"Received: from mx.example by mx.cloudflare.net",
		"Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
		"X-Internal-Secret: do-not-leak",
		"From: Lead <lead@agency.test>",
		"To: sales@example.com",
		"Subject: Re: Proposal",
		"Message-ID: <reply-1@agency.test>",
		"In-Reply-To: <sent-1@example.com>",
		"References: <root@example.com>",
		" <sent-1@example.com>",
		"",
		"Body content that must not appear in rawHeaders.",
	].join("\r\n");
	const extracted = app.extractScopedRawMimeHeaders(new TextEncoder().encode(raw).buffer);
	assert.ok(extracted);
	assert.match(extracted, /Message-ID: <reply-1@agency\.test>/);
	assert.match(extracted, /In-Reply-To: <sent-1@example\.com>/);
	assert.match(extracted, /References: <root@example\.com>\r\n <sent-1@example\.com>/);
	assert.doesNotMatch(extracted, /X-Internal-Secret|Return-Path|Received|Authentication-Results|Body content/);

	const oversized = `From: a@b.test\r\nTo: c@d.test\r\nSubject: ${"x".repeat(33_000)}\r\n\r\nbody`;
	assert.equal(app.extractScopedRawMimeHeaders(new TextEncoder().encode(oversized).buffer), null);
});

test("MCP get_email and get_send_request enforce mailbox boundaries and expose scoped headers and resendResponseId without payload", async (t) => {
	const { env } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 'user', 1),
			('other', 'other@example.com', 'hash', 'Other', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, receiving_provider, status, created_at)
			VALUES ('dom-1', 'owner', 'example.com', 'zone-1', 'cloudflare', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES
			('mb-sales', 'owner', 'dom-1', 'sales', 1),
			('mb-other', 'other', 'dom-1', 'other', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, text_body, raw_r2_key, status, in_reply_to, references_header, thread_id, created_at) VALUES
			('msg-in', 'owner', 'mb-sales', 'inbound', '<reply-1@agency.test>', 'lead@agency.test', 'sales@example.com', 'Re: Hello', 'Yes please.', 'inbound/msg-in.eml', 'received', 'sent-1@example.com', 'root@example.com sent-1@example.com', 'thr-1', 10),
			('msg-out', 'owner', 'mb-sales', 'outbound', '<sent-1@example.com>', 'sales@example.com', 'lead@agency.test', 'Hello', 'Hi there.', NULL, 'sent', NULL, NULL, 'thr-1', 5),
			('msg-foreign', 'other', 'mb-other', 'inbound', '<foreign@agency.test>', 'lead@agency.test', 'other@example.com', 'Secret', 'Private', 'inbound/foreign.eml', 'received', NULL, NULL, 'thr-2', 11);
		INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, resend_response_id, created_at, updated_at)
			VALUES ('job-1', 'owner', 'msg-out', 'sent', '{"secretBody":"must-never-leak"}', 'd01b3fed-04fb-4c94-9d4c-825e26242dff', 5, 5);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at)
			VALUES ('draft-1', 'owner', 'mb-sales', 'outbound', 'sales@example.com', 'lead@agency.test', 'Hello', 'Hi', 'draft', 1);
		INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, scopes, can_approve_own_sends, created_at)
			VALUES ('key-sales', 'mcp', 'owner', 'Sales', 'ep_sales', 'h', '["mcp:read","mcp:request-send"]', 0, 1);
		INSERT INTO agent_send_approvals (id, draft_id, mailbox_id, user_id, request_key_id, revision, payload_hash, status, message_id, expires_at, created_at)
			VALUES ('ap-1', 'draft-1', 'mb-sales', 'owner', 'key-sales', 1, 'hash', 'sent', 'msg-out', 4102444800, 1);
	`);
	const rawInbound = [
		"Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=agency.test; dkim=pass header.d=agency.test; dmarc=pass header.from=agency.test",
		"Received: from mail.agency.test",
		"From: lead@agency.test",
		"To: sales@example.com",
		"Message-ID: <reply-1@agency.test>",
		"In-Reply-To: <sent-1@example.com>",
		"References: <root@example.com> <sent-1@example.com>",
		"",
		"Yes please.",
	].join("\r\n");
	env.BUCKET = {
		get: async (key) => key === "inbound/msg-in.eml" ? { arrayBuffer: async () => new TextEncoder().encode(rawInbound).buffer } : null,
	};
	const ownerUser = { id: "owner", email: "owner@example.com", role: "user" };
	const principal = { keyId: "key-sales", user: ownerUser, scopes: ["mcp:read", "mcp:request-send"], mailboxIds: ["mb-sales"], canApproveOwnSends: false };
	const server = app.createMailflareMcpHandler(env, principal, "https://mailflare.test", "");

	const inboundRes = JSON.parse((await server.tools.get("get_email")({ mailboxId: "mb-sales", emailId: "msg-in" })).content[0].text);
	assert.equal(inboundRes.rfcMessageId, "<reply-1@agency.test>");
	assert.equal(inboundRes.inReplyTo, "sent-1@example.com");
	assert.deepEqual(inboundRes.references, ["root@example.com", "sent-1@example.com"]);
	assert.match(inboundRes.rawHeaders, /In-Reply-To: <sent-1@example\.com>/);
	assert.doesNotMatch(inboundRes.rawHeaders, /Authentication-Results|Received:/);
	assert.equal(inboundRes.authentication?.available, true);
	assert.equal(inboundRes.authentication?.dmarc?.status, "PASS");
	assert.equal("rawR2Key" in inboundRes, false);

	const outboundRes = JSON.parse((await server.tools.get("get_email")({ mailboxId: "mb-sales", emailId: "msg-out" })).content[0].text);
	assert.equal(outboundRes.resendResponseId, "d01b3fed-04fb-4c94-9d4c-825e26242dff");
	assert.equal("payload" in outboundRes, false);

	const foreignRes = await server.tools.get("get_email")({ mailboxId: "mb-other", emailId: "msg-foreign" });
	assert.equal(foreignRes.isError, true);
	assert.equal(JSON.parse(foreignRes.content[0].text).error, "Permission denied");

	const sendReqRes = JSON.parse((await server.tools.get("get_send_request")({ approvalId: "ap-1" })).content[0].text);
	assert.equal(sendReqRes.resendResponseId, "d01b3fed-04fb-4c94-9d4c-825e26242dff");
	assert.equal(sendReqRes.rfcMessageId, "<sent-1@example.com>");
	assert.equal(sendReqRes.mailboxId, "mb-sales");
	assert.equal("payload" in sendReqRes, false);

	// Mailbox-scoped key lost mailbox access -> get_send_request denies
	const revokedServer = app.createMailflareMcpHandler(env, { ...principal, mailboxIds: [] }, "https://mailflare.test", "");
	const deniedReq = await revokedServer.tools.get("get_send_request")({ approvalId: "ap-1" });
	assert.equal(deniedReq.isError, true);
});

test("processResendEvent journals Svix-verified transport events and exposes mailbox-scoped deliveryEvents on MCP", async (t) => {
	const secretBytes = Buffer.from("webhook-signing-secret-test-key!");
	const secret = `whsec_${secretBytes.toString("base64")}`;
	const { env } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 'user', 1),
			('other', 'other@example.com', 'hash', 'Other', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, receiving_provider, status, created_at)
			VALUES ('dom-1', 'owner', 'example.com', 'zone-1', 'cloudflare', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES
			('mb-sales', 'owner', 'dom-1', 'sales', 1),
			('mb-other', 'other', 'dom-1', 'other', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, text_body, status, thread_id, created_at) VALUES
			('msg-out', 'owner', 'mb-sales', 'outbound', '<sent-1@example.com>', 'sales@example.com', 'lead@agency.test', 'Hello', 'Hi there.', 'sent', 'thr-1', 5),
			('draft-1', 'owner', 'mb-sales', 'outbound', NULL, 'sales@example.com', 'lead@agency.test', 'Hello', 'Hi there.', 'draft', 'thr-1', 1);
		INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, resend_response_id, created_at, updated_at)
			VALUES ('job-1', 'owner', 'msg-out', 'sent', '{"secretBody":"must-never-leak"}', 'd01b3fed-04fb-4c94-9d4c-825e26242dff', 5, 5);
		INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, scopes, can_approve_own_sends, created_at)
			VALUES ('key-sales', 'mcp', 'owner', 'Sales', 'ep_sales', 'h', '["mcp:read","mcp:request-send"]', 0, 1);
		INSERT INTO agent_send_approvals (id, draft_id, mailbox_id, user_id, request_key_id, revision, payload_hash, status, message_id, expires_at, created_at)
			VALUES ('ap-1', 'draft-1', 'mb-sales', 'owner', 'key-sales', 1, 'hash', 'sent', 'msg-out', 4102444800, 1);
		INSERT INTO outbound_transport_events (id, svix_id, resend_email_id, mailbox_id, message_id, event_type, recipient, detail, payload_sha256, occurred_at, created_at)
			VALUES ('evt-foreign', 'svix-foreign', 'd01b3fed-04fb-4c94-9d4c-825e26242dff', 'mb-other', 'msg-other', 'email.delivered', 'other@agency.test', 'foreign', 'deadbeef', 1796810000, 1796810000);
		UPDATE app_settings SET suppression_mode = 'enforce', resend_events_webhook_secret = '${secret}' WHERE id = 'default';
	`);
	const stored = new Set();
	env.BUCKET = {
		head: async (key) => stored.has(key) ? {} : null,
		put: async (key) => { stored.add(key); },
	};

	const sign = (id, payload) => {
		const ts = String(Math.floor(Date.now() / 1000));
		const body = JSON.stringify(payload);
		const sig = `v1,${createHmac("sha256", secretBytes).update(`${id}.${ts}.${body}`).digest("base64")}`;
		return { body, headers: { id, timestamp: ts, signature: sig } };
	};

	const delivered = await app.processResendEvent(env, sign("svix_1", {
		type: "email.delivered",
		created_at: "2026-12-09T09:00:00.000Z",
		data: { email_id: "d01b3fed-04fb-4c94-9d4c-825e26242dff", from: "sales@example.com", to: ["lead@agency.test"] },
	}));
	assert.equal(delivered.status, 200);
	assert.equal(delivered.body.recorded, 0);
	assert.equal(delivered.body.transportRecorded, true);

	const bounced = await app.processResendEvent(env, sign("svix_2", {
		type: "email.bounced",
		created_at: "2026-12-09T09:01:00.000Z",
		data: { email_id: "d01b3fed-04fb-4c94-9d4c-825e26242dff", from: "sales@example.com", to: ["lead@agency.test"], bounce: { type: "Permanent", message: "550 5.1.1 user unknown" } },
	}));
	assert.equal(bounced.status, 200);
	assert.equal(bounced.body.recorded, 1);
	assert.equal(bounced.body.transportRecorded, true);

	const ownerUser = { id: "owner", email: "owner@example.com", role: "user" };
	const principal = { keyId: "key-sales", user: ownerUser, scopes: ["mcp:read", "mcp:request-send"], mailboxIds: ["mb-sales"], canApproveOwnSends: false };
	const server = app.createMailflareMcpHandler(env, principal, "https://mailflare.test", "");

	const emailRes = JSON.parse((await server.tools.get("get_email")({ mailboxId: "mb-sales", emailId: "msg-out" })).content[0].text);
	assert.deepEqual(emailRes.deliveryEvents.map((e) => e.eventType), ["email.delivered", "email.bounced"]);
	assert.equal(emailRes.deliveryEvents.every((e) => e.id !== "evt-foreign"), true);

	const reqRes = JSON.parse((await server.tools.get("get_send_request")({ approvalId: "ap-1" })).content[0].text);
	assert.deepEqual(reqRes.deliveryEvents.map((e) => e.svixId), ["svix_1", "svix_2"]);
	assert.match(reqRes.deliveryEvents[1].detail, /550 5\.1\.1/);
	assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM outbound_transport_events WHERE mailbox_id = 'mb-sales'").get().n, 2);
});

test("setupResendFeed patches existing webhook events in place when signing secret is already stored", async (t) => {
	const { env } = await newDatabase(t, `
		UPDATE app_settings SET resend_events_webhook_id = 'wh_existing', resend_events_webhook_secret = 'whsec_test' WHERE id = 'default';
	`);
	env.RESEND_API_KEY = "re_test_key";
	const calls = [];
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : null });
		if (String(url).endsWith("/webhooks") && (!init.method || init.method === "GET")) {
			return Response.json({ data: [{ id: "wh_existing", endpoint: "https://mailflare.example/api/provider-events/resend", events: ["email.bounced", "email.complained"] }] });
		}
		if (String(url).endsWith("/webhooks/wh_existing") && init.method === "PATCH") {
			return Response.json({ id: "wh_existing" });
		}
		throw new Error(`Unexpected fetch ${init.method ?? "GET"} ${url}`);
	};
	await app.setupResendFeed(env, "https://mailflare.example");
	assert.equal(calls.length, 2);
	assert.equal(calls[1].method, "PATCH");
	assert.deepEqual(calls[1].body.events, [...app.RESEND_TRANSPORT_EVENT_TYPES]);
});
